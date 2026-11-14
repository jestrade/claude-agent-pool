import type { Pool } from './pool.ts';
import type { Step, Task } from './types.ts';

/**
 * Integración con ClickUp:
 * - Importa las tareas de una lista que tengan una etiqueta (por defecto "agentes")
 *   y las crea en el pool, sobre el repositorio configurado.
 * - Comenta en ClickUp cuando la tarea espera aprobación, termina o falla, y
 *   opcionalmente cambia su estado al terminar.
 *
 * Configuración por variables de entorno:
 *   CLICKUP_TOKEN        token personal de ClickUp (Settings → Apps → API Token)
 *   CLICKUP_LIST_ID      id de la lista a vigilar
 *   CLICKUP_REPO         ruta del repositorio local sobre el que trabajan los agentes
 *   CLICKUP_TAG          etiqueta que marca las tareas para el pool (por defecto "agentes")
 *   CLICKUP_DONE_STATUS  estado al que pasar la tarea al terminar (opcional, p. ej. "review")
 *   CLICKUP_INTERVAL     segundos entre revisiones (por defecto 60)
 */

const API = 'https://api.clickup.com/api/v2';

export interface ClickUpConfig {
  token: string;
  listId: string;
  repo: string;
  tag: string;
  doneStatus: string | null;
  intervalMs: number;
}

export interface ClickUpStatus {
  enabled: boolean;
  listId: string | null;
  lastSync: number | null;
  imported: number;
  error: string | null;
}

export function clickUpConfigFromEnv(env = process.env): ClickUpConfig | null {
  const { CLICKUP_TOKEN, CLICKUP_LIST_ID, CLICKUP_REPO } = env;
  if (!CLICKUP_TOKEN || !CLICKUP_LIST_ID || !CLICKUP_REPO) return null;
  return {
    token: CLICKUP_TOKEN,
    listId: CLICKUP_LIST_ID,
    repo: CLICKUP_REPO,
    tag: env.CLICKUP_TAG || 'agentes',
    doneStatus: env.CLICKUP_DONE_STATUS || null,
    intervalMs: Math.max(15, Number(env.CLICKUP_INTERVAL) || 60) * 1000,
  };
}

export class ClickUpSync {
  readonly status: ClickUpStatus;
  private readonly cfg: ClickUpConfig;
  private readonly pool: Pool;
  private readonly fetch: typeof globalThis.fetch;
  private timer: NodeJS.Timeout | null = null;
  private syncing = false;

  constructor(cfg: ClickUpConfig, pool: Pool, fetchFn: typeof globalThis.fetch = globalThis.fetch) {
    this.cfg = cfg;
    this.pool = pool;
    this.fetch = fetchFn;
    this.status = { enabled: true, listId: cfg.listId, lastSync: null, imported: 0, error: null };
  }

  start(): void {
    this.pool.scheduler.on('step', (step: Step) => this.onStep(step));
    this.pool.scheduler.on('task', (task: Task) => this.onTask(task));
    void this.sync();
    this.timer = setInterval(() => void this.sync(), this.cfg.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Revisa la lista y crea en el pool las tareas etiquetadas que aún no se importaron. */
  async sync(): Promise<number> {
    if (this.syncing) return 0;
    this.syncing = true;
    let created = 0;
    try {
      const params = new URLSearchParams({ archived: 'false', include_closed: 'false', subtasks: 'true' });
      params.append('tags[]', this.cfg.tag);
      const data = await this.call('GET', `/list/${encodeURIComponent(this.cfg.listId)}/task?${params}`);
      for (const item of data.tasks ?? []) {
        const id = String(item.id);
        if (this.pool.store.clickUpTask(id)) continue;
        const description = String(item.text_content ?? item.description ?? '').trim();
        const prompt = `${item.name}${description ? `\n\n${description}` : ''}`;
        const task = this.pool.createTask({
          repo: this.cfg.repo,
          prompt,
          source: { kind: 'clickup', id, url: String(item.url ?? `https://app.clickup.com/t/${id}`) },
        });
        this.pool.store.linkClickUp(id, task.id);
        created += 1;
        await this.comment(id, `🤖 Recibida por el pool de agentes (tarea ${task.id}). Avisaré aquí cuando termine.`);
      }
      this.status.imported += created;
      this.status.lastSync = Date.now();
      this.status.error = null;
    } catch (err) {
      this.status.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.syncing = false;
    }
    return created;
  }

  private onStep(step: Step): void {
    if (step.status !== 'awaiting_approval') return;
    const task = this.pool.scheduler.tasks.get(step.taskId);
    if (task?.source?.kind !== 'clickup') return;
    void this.comment(task.source.id, `⏸️ ${step.title} terminó y espera aprobación en el tablero del pool.`);
  }

  private onTask(task: Task): void {
    if (task.source?.kind !== 'clickup') return;
    if (task.status === 'active') return;
    const steps = this.pool.scheduler.stepsOf(task.id);
    const cost = steps.reduce((sum, s) => sum + s.costUsd, 0);
    const verdicts = steps
      .filter((s) => s.verdict)
      .map((s) => `${s.title}: ${s.verdict === 'approved' ? 'aprobado' : 'rechazado'}`)
      .join(' · ');
    const lines: Record<Task['status'], string> = {
      active: '',
      done: `✅ Terminada. ${verdicts}. Cambios sin confirmar en la rama ${task.branch ?? '(sin rama)'}, carpeta ${task.workdir}.`,
      failed: `❌ Falló: ${task.error}`,
      cancelled: '🛑 Cancelada desde el pool.',
      interrupted: '⚠️ Interrumpida: el servidor del pool se cerró. Se puede reanudar desde el tablero.',
    };
    const id = task.source.id;
    void (async () => {
      await this.comment(id, `${lines[task.status]} Costo equivalente: $${cost.toFixed(2)}.`);
      if (task.status === 'done' && this.cfg.doneStatus) {
        await this.safe(() => this.call('PUT', `/task/${encodeURIComponent(id)}`, { status: this.cfg.doneStatus }));
      }
    })();
  }

  private comment(clickupId: string, text: string): Promise<void> {
    return this.safe(() =>
      this.call('POST', `/task/${encodeURIComponent(clickupId)}/comment`, { comment_text: text, notify_all: false }),
    );
  }

  private async safe(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.status.error = err instanceof Error ? err.message : String(err);
    }
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.fetch(`${API}${path}`, {
      method,
      headers: { Authorization: this.cfg.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`ClickUp respondió ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
}
