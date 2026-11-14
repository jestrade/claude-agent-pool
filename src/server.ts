import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatMessage } from './db.ts';
import { askDirector, type DirectorAction } from './director.ts';
import { ClickUpSync, clickUpConfigFromEnv } from './clickup.ts';
import { notify } from './notify.ts';
import { createPool } from './pool.ts';
import type { Step, Task } from './types.ts';
import { assertGitRepo } from './workspace.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 4317);
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

const STATIC: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/office.js': ['office.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

/** Arte de la oficina (public/office): solo estas carpetas y tipos de archivo. */
const OFFICE_DIR = join(ROOT, 'public', 'office');
const OFFICE_FILE = /^\/office\/(?:(characters|floors|walls|furniture)\/)?([a-z0-9][a-z0-9_-]*\.(png|json))$/i;

const pool = createPool({
  root: ROOT,
  maxConcurrency: Number(process.env.AGENTS_POOL_CONCURRENCY ?? 3),
});
const { scheduler, store } = pool;

// ── Eventos en vivo hacia el navegador (Server-Sent Events) ──────────────────

const clients = new Set<ServerResponse>();

function broadcast(event: Record<string, unknown>): void {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(frame);
}

scheduler.on('step', (step: Step) => broadcast({ type: 'step', step }));
scheduler.on('task', (task: Task) => broadcast({ type: 'task', task }));

// ── Avisos del sistema ───────────────────────────────────────────────────────
// Solo en los cambios de estado, no cada vez que se repite un evento.

const lastStepStatus = new Map<string, Step['status']>();
const lastTaskStatus = new Map<string, Task['status']>();
for (const s of scheduler.steps.values()) lastStepStatus.set(s.id, s.status);
for (const t of scheduler.tasks.values()) lastTaskStatus.set(t.id, t.status);

scheduler.on('step', (step: Step) => {
  const before = lastStepStatus.get(step.id);
  lastStepStatus.set(step.id, step.status);
  if (step.status === 'awaiting_approval' && before !== 'awaiting_approval') {
    const name = pool.profiles()[step.role]?.name ?? step.title;
    notify('Pool de agentes', `${name} (${step.title}) espera tu aprobación`);
  }
});
scheduler.on('task', (task: Task) => {
  const before = lastTaskStatus.get(task.id);
  lastTaskStatus.set(task.id, task.status);
  if (before !== 'active') return;
  if (task.status === 'done') notify('Tarea terminada', task.title);
  if (task.status === 'failed') notify('La tarea falló', task.title);
});

// ── ClickUp ──────────────────────────────────────────────────────────────────

const clickUpConfig = clickUpConfigFromEnv();
const clickUp = clickUpConfig ? new ClickUpSync(clickUpConfig, pool) : null;
scheduler.on('activity', (step: Step, text: string) => broadcast({ type: 'activity', stepId: step.id, text }));
pool.events.on('limits', (limits) => broadcast({ type: 'limits', limits }));

// ── Director ─────────────────────────────────────────────────────────────────

let directorBusy = false;
let directorQueue: Promise<void> = Promise.resolve();

function say(from: ChatMessage['from'], text: string): ChatMessage {
  const message = store.addChat(from, text);
  broadcast({ type: 'chat', message });
  return message;
}

function perform(action: DirectorAction, activeProject: string | null): string | null {
  if (action.tipo === 'crear_tarea') {
    if (!activeProject) return 'No creé la tarea: elige primero un proyecto.';
    pool.createTask({
      repo: activeProject,
      prompt: action.descripcion,
      gates: action.aprobar_spec ? ['spec'] : [],
    });
    return null;
  }
  if (action.tipo === 'cancelar') {
    pool.cancelTask(action.tarea);
    return null;
  }
  if (action.tipo === 'reanudar') {
    pool.resumeTask(action.tarea);
    return null;
  }
  if (action.tipo === 'aprobar') scheduler.approve(action.paso);
  else scheduler.reject(action.paso, action.motivo ?? 'El usuario pidió rehacerlo.');
  return null;
}

/** Atiende un mensaje del usuario. Los mensajes se procesan de uno en uno, en orden. */
function handleChat(text: string, activeProject: string | null): void {
  say('user', text);
  directorQueue = directorQueue.then(async () => {
    directorBusy = true;
    broadcast({ type: 'director', busy: true });
    try {
      const reply = await askDirector(pool, store.chat(12), activeProject);
      let note: string | null = null;
      if (reply.action) {
        try {
          note = perform(reply.action, activeProject);
        } catch (err) {
          note = `No pude hacerlo: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      say('director', [reply.text, note].filter(Boolean).join('\n\n') || 'Hecho.');
    } catch (err) {
      say('director', `No pude responder: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      directorBusy = false;
      broadcast({ type: 'director', busy: false });
    }
  });
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

function snapshot() {
  return {
    tasks: [...scheduler.tasks.values()],
    steps: [...scheduler.steps.values()],
    roles: [...pool.roles.values()].map((r) => ({
      name: r.name,
      title: r.title,
      skills: (r.availableSkills ?? []).map((s) => s.split(':').pop()),
      missingSkills: r.skills.filter((s) => !(r.availableSkills ?? []).some((a) => a.endsWith(`:${s.split(':').pop()}`))),
    })),
    profiles: pool.profiles(),
    chat: store.chat(),
    projects: store.projects(),
    limits: pool.limits,
    maxConcurrency: pool.maxConcurrency,
    directorBusy,
    clickUp: clickUp?.status ?? { enabled: false },
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new Error('Se esperaba application/json');
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 200_000) throw new Error('Mensaje demasiado largo');
  }
  return JSON.parse(raw || '{}');
}

/** Solo se aceptan peticiones hechas desde la propia página local, no desde otros sitios web. */
function isLocalRequest(req: IncomingMessage): boolean {
  if (!HOSTS.has(String(req.headers.host))) return false;
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const { pathname } = url;

  if (req.method === 'GET') {
    const asset = STATIC[pathname];
    if (asset) {
      res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store' });
      res.end(await readFile(join(ROOT, 'public', asset[0])));
      return;
    }
    const office = OFFICE_FILE.exec(pathname);
    if (office) {
      const file = await readFile(join(OFFICE_DIR, office[1] ?? '', office[2]!)).catch(() => null);
      if (!file) return json(res, 404, { error: 'No encontrado' });
      const type = office[3]!.toLowerCase() === 'png' ? 'image/png' : 'application/json; charset=utf-8';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=3600' });
      res.end(file);
      return;
    }
    if (pathname === '/api/state') return json(res, 200, snapshot());
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': conectado\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    return json(res, 404, { error: 'No encontrado' });
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'Método no permitido' });
  const body = await readJson(req);

  if (pathname === '/api/chat') {
    const text = String(body.text ?? '').trim();
    if (!text) return json(res, 400, { error: 'Mensaje vacío' });
    const project = typeof body.project === 'string' && store.projects().includes(body.project) ? body.project : null;
    handleChat(text, project);
    return json(res, 202, { ok: true });
  }

  if (pathname === '/api/projects') {
    const path = assertGitRepo(String(body.path ?? '').trim());
    store.addProject(path);
    broadcast({ type: 'projects', projects: store.projects() });
    return json(res, 200, { path });
  }

  const agent = /^\/api\/agents\/([a-z_]+)$/.exec(pathname);
  if (agent) {
    const role = agent[1]!;
    if (!pool.roles.has(role)) return json(res, 404, { error: 'Agente desconocido' });
    const name = String(body.name ?? '').trim().slice(0, 40);
    const avatar = String(body.avatar ?? '').trim().slice(0, 80);
    if (!name || !avatar) return json(res, 400, { error: 'Faltan el nombre o el avatar' });
    store.setProfile(role, { name, avatar, description: String(body.description ?? '').trim().slice(0, 240) });
    broadcast({ type: 'profiles', profiles: pool.profiles() });
    return json(res, 200, { ok: true });
  }

  const taskAction = /^\/api\/tasks\/([^/]+)\/(cancel|resume)$/.exec(pathname);
  if (taskAction) {
    const id = decodeURIComponent(taskAction[1]!);
    if (taskAction[2] === 'cancel') pool.cancelTask(id);
    else pool.resumeTask(id);
    return json(res, 200, { ok: true });
  }

  const stepAction = /^\/api\/steps\/([^/]+)\/(approve|reject)$/.exec(pathname);
  if (stepAction) {
    const id = decodeURIComponent(stepAction[1]!);
    if (stepAction[2] === 'approve') scheduler.approve(id);
    else scheduler.reject(id, String(body.feedback ?? '').trim() || 'El usuario pidió rehacerlo.');
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'No encontrado' });
}

const server = createServer((req, res) => {
  if (!isLocalRequest(req)) return json(res, 403, { error: 'Solo se admite acceso local' });
  route(req, res).catch((err: unknown) => {
    if (!res.headersSent) json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    else res.end();
  });
});

// Mantiene vivas las conexiones de eventos aunque no haya actividad.
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
}, 25_000).unref();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Pool de agentes en http://localhost:${PORT}`);
  if (clickUp) {
    clickUp.start();
    console.log(`ClickUp: vigilando la lista ${clickUpConfig!.listId} (etiqueta "${clickUpConfig!.tag}")`);
  }
});
