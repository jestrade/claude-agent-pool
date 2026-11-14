import { isEffort, isModelTier } from './models.ts';
import type { Role } from './roles.ts';
import type { Scheduler } from './scheduler.ts';
import type { DevPart, Step, Task, Verdict } from './types.ts';

/**
 * Grafo de pasos de una tarea:
 *
 *   triage → spec → diseno_tecnico ┐
 *                 → diseno_visual  ┴→ desarrollo → pruebas  ┐ (en paralelo)
 *                                                → revision ┘
 *
 * Si pruebas o revisión rechazan, desarrollo se rehace con sus observaciones
 * y ambas se repiten, hasta `maxRounds` vueltas.
 *
 * Si el Arquitecto reparte el trabajo en partes con archivos distintos, cada
 * parte la hace un Desarrollador en paralelo en su propia copia del repo, y el
 * paso de desarrollo pasa a integrarlas (y, en vueltas siguientes, a corregir).
 */
const PLAN: { key: string; role: string; dependsOn: string[] }[] = [
  { key: 'triage', role: 'priorizador', dependsOn: [] },
  { key: 'spec', role: 'analista', dependsOn: ['triage'] },
  { key: 'diseno_tecnico', role: 'arquitecto', dependsOn: ['spec'] },
  { key: 'diseno_visual', role: 'disenador', dependsOn: ['spec'] },
  { key: 'desarrollo', role: 'desarrollador', dependsOn: ['diseno_tecnico', 'diseno_visual'] },
  { key: 'pruebas', role: 'tester', dependsOn: ['desarrollo'] },
  { key: 'revision', role: 'revisor', dependsOn: ['desarrollo'] },
];

const OPTIONAL = new Set(['diseno_tecnico', 'diseno_visual']);
const CHECKS = ['pruebas', 'revision'];
const MAX_PARTS = 4;

export interface PipelineOptions {
  /** Pasos que esperan aprobación del usuario al terminar (p. ej. ['spec']). */
  gates?: string[];
  /** Máximo de vueltas de retrabajo del desarrollo. */
  maxRounds?: number;
}

export const stepId = (taskId: string, key: string) => `${taskId}:${key}`;

export function buildSteps(task: Task, roles: Map<string, Role>, opts: PipelineOptions = {}): Step[] {
  return PLAN.map(({ key, role: roleName, dependsOn }) => {
    const role = roles.get(roleName);
    if (!role) throw new Error(`Falta el rol ${roleName}`);
    return {
      id: stepId(task.id, key),
      taskId: task.id,
      key,
      role: roleName,
      title: role.title,
      dependsOn: dependsOn.map((d) => stepId(task.id, d)),
      status: 'waiting',
      model: role.model,
      initialModel: role.model,
      effort: role.effort,
      modelReason: `${role.model}: valor por defecto del rol`,
      round: 0,
      attempt: 0,
      gate: opts.gates?.includes(key) ?? false,
      feedback: [],
      output: '',
      verdict: null,
      error: null,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      lastActivity: '',
      startedAt: null,
      finishedAt: null,
    };
  });
}

/** Extrae el JSON de la respuesta del Priorizador (bloque ```json o el primer objeto). */
export function parseTriage(output: string): any | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(output);
  const raw = fenced ? fenced[1]! : output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1);
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Lee la última línea `VEREDICTO: …`. Sin veredicto claro se considera rechazado. */
export function parseVerdict(output: string): Verdict {
  const all = [...output.matchAll(/VEREDICTO:\s*\**\s*(APROBADO|RECHAZADO)/gi)];
  return all.at(-1)?.[1]?.toUpperCase() === 'APROBADO' ? 'approved' : 'rejected';
}

/** Aplica la decisión del Priorizador: prioridad, modelo y esfuerzo por paso, y pasos omitidos. */
export function applyTriage(triage: any, task: Task, scheduler: Scheduler): void {
  const p = Number(triage?.prioridad);
  if (Number.isInteger(p) && p >= 1 && p <= 5) task.priority = p;

  // Primero se asignan todos los modelos y solo después se omiten pasos: omitir
  // desbloquea a los siguientes, que deben arrancar ya con su modelo definitivo.
  const toSkip: Step[] = [];
  for (const [key, cfg] of Object.entries<any>(triage?.pasos ?? {})) {
    const step = scheduler.steps.get(stepId(task.id, key));
    if (!step || step.key === 'triage' || !cfg || typeof cfg !== 'object') continue;
    if (OPTIONAL.has(step.key) && cfg.necesario === false) {
      step.modelReason = `omitido: ${cfg.motivo ?? 'no hace falta'}`;
      toSkip.push(step);
      continue;
    }
    if (isModelTier(cfg.modelo)) {
      step.model = cfg.modelo;
      step.initialModel = cfg.modelo;
      step.modelReason = `${cfg.modelo}: ${cfg.motivo ?? 'elegido por el Priorizador'}`;
    }
    if (isEffort(cfg.esfuerzo)) step.effort = cfg.esfuerzo;
  }
  for (const step of toSkip) scheduler.skip(step.id);
}

/**
 * Lee el reparto en partes del diseño técnico (bloque ```partes). Solo se acepta
 * si hay entre 2 y 4 partes, cada una con archivos, y ningún archivo se repite.
 */
export function parseParts(output: string): DevPart[] | null {
  const m = /```partes\s*([\s\S]*?)```/.exec(output);
  if (!m) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]!);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_PARTS) return null;
  const seen = new Set<string>();
  const parts: DevPart[] = [];
  for (const p of raw) {
    const archivos = Array.isArray(p?.archivos)
      ? p.archivos.filter((f: unknown): f is string => typeof f === 'string' && f.trim() !== '')
      : [];
    if (typeof p?.titulo !== 'string' || archivos.length === 0) return null;
    for (const f of archivos) {
      const norm = f.trim().replace(/^\.\//, '');
      if (seen.has(norm)) return null;
      seen.add(norm);
    }
    parts.push({ titulo: p.titulo.trim(), descripcion: String(p.descripcion ?? '').trim(), archivos });
  }
  return parts;
}

/** Sustituye el desarrollo único por partes en paralelo, que luego integra el paso de desarrollo. */
export function splitDevelopment(task: Task, parts: DevPart[], scheduler: Scheduler): void {
  const dev = scheduler.steps.get(stepId(task.id, 'desarrollo'));
  if (!dev || dev.status !== 'waiting' || dev.parts?.length) return;
  const partSteps: Step[] = parts.map((part, i) => ({
    ...structuredClone(dev),
    id: stepId(task.id, `desarrollo_${i + 1}`),
    key: `desarrollo_${i + 1}`,
    title: `${dev.title} · parte ${i + 1}`,
    part,
    parts: undefined,
    gate: false,
    modelReason: `${dev.modelReason} · parte: ${part.titulo}`,
  }));
  dev.parts = partSteps.map((p) => p.id);
  dev.dependsOn = dev.parts;
  dev.modelReason = `integra ${parts.length} partes en paralelo; si hay que corregir: ${dev.modelReason}`;
  scheduler.addSteps(partSteps);
  scheduler.emit('step', dev);
}

/** Anota el veredicto de pruebas y revisión a partir de su informe. */
export function annotateStep(step: Step): void {
  if (CHECKS.includes(step.key)) step.verdict = parseVerdict(step.output);
}

/** Lógica del flujo que el planificador ejecuta cada vez que un paso termina bien. */
export function makeStepHook(opts: PipelineOptions = {}) {
  const maxRounds = opts.maxRounds ?? 2;

  return (step: Step, scheduler: Scheduler): void => {
    const task = scheduler.tasks.get(step.taskId)!;

    if (step.key === 'triage') {
      const triage = parseTriage(step.output);
      // Si la respuesta no es JSON válido, se mantienen los valores por defecto de cada rol.
      if (triage) applyTriage(triage, task, scheduler);
      return;
    }

    if (step.key === 'diseno_tecnico') {
      const parts = task.branch ? parseParts(step.output) : null;
      if (parts) splitDevelopment(task, parts, scheduler);
      return;
    }

    if (!CHECKS.includes(step.key)) return;

    // Pruebas y revisión corren en paralelo: se decide cuando las dos han terminado.
    const checks = CHECKS.map((k) => scheduler.steps.get(stepId(task.id, k))!);
    if (checks.some((c) => c.status !== 'done')) return;
    const rejected = checks.filter((c) => c.verdict === 'rejected');
    if (rejected.length === 0) return;

    const dev = scheduler.steps.get(stepId(task.id, 'desarrollo'))!;
    const allowed = task.roundsAllowed ?? maxRounds;
    if (dev.round >= allowed) {
      scheduler.failTask(
        task.id,
        `Rechazado tras ${allowed} vueltas de retrabajo por: ${rejected.map((c) => c.title).join(' y ')}`,
      );
      return;
    }
    scheduler.rework(dev.id, checksFeedback(rejected), checks.map((c) => c.id));
  };
}

function checksFeedback(rejected: Step[]): string {
  return rejected.map((c) => `### Observaciones de ${c.title}\n\n${c.output}`).join('\n\n');
}

/**
 * Reanuda una tarea cancelada, fallida o interrumpida. Si falló porque se
 * agotaron las vueltas de retrabajo, concede una vuelta más al desarrollo.
 */
export function resumeTask(taskId: string, scheduler: Scheduler, maxRounds = 2): void {
  const task = scheduler.tasks.get(taskId);
  if (!task) throw new Error(`Tarea desconocida: ${taskId}`);
  const reset = scheduler.reactivate(taskId);
  const checks = CHECKS.map((k) => scheduler.steps.get(stepId(task.id, k))).filter((c): c is Step => !!c);
  const rejected = checks.filter((c) => c.status === 'done' && c.verdict === 'rejected');
  if (reset === 0 && rejected.length > 0) {
    const dev = scheduler.steps.get(stepId(task.id, 'desarrollo'))!;
    task.roundsAllowed = Math.max(task.roundsAllowed ?? maxRounds, dev.round) + 1;
    scheduler.rework(dev.id, checksFeedback(rejected), checks.map((c) => c.id));
    return;
  }
  scheduler.tick();
}

/** Texto de entrada para el agente de un paso: la tarea más lo que produjeron los pasos previos. */
export function buildPrompt(step: Step, task: Task, scheduler: Scheduler, history = ''): string {
  const out = (key: string): string => {
    const s = scheduler.steps.get(stepId(task.id, key));
    return s && s.status !== 'skipped' ? s.output.trim() : '';
  };
  const section = (title: string, body: string) => (body ? `\n\n## ${title}\n\n${body}` : '');

  let prompt = `## Tarea\n\n${task.prompt}\n\nRepositorio: tu directorio actual (${step.workdir ?? task.workdir}).`;
  const spec = section('Especificación', out('spec'));
  const tech = section('Diseño técnico', out('diseno_tecnico'));
  const visual = section('Diseño visual', out('diseno_visual'));
  const devSummary = section('Resumen del Desarrollador', out('desarrollo'));

  if (step.part) {
    const { titulo, descripcion, archivos } = step.part;
    prompt += spec + tech + visual;
    prompt += section(
      `Tu parte: ${titulo}`,
      `${descripcion}\n\nArchivos que te tocan:\n${archivos.map((f) => `- ${f}`).join('\n')}\n\n` +
        'Otros desarrolladores hacen el resto en paralelo, en otras copias del repositorio. ' +
        'Modifica o crea solo estos archivos; no toques los demás aunque veas que les falta algo.',
    );
    return prompt;
  }

  switch (step.key) {
    case 'triage':
      prompt += section('Historial de resultados de tareas anteriores', history);
      break;
    case 'diseno_tecnico':
    case 'diseno_visual':
      prompt += spec;
      break;
    case 'desarrollo':
      prompt += spec + tech + visual;
      break;
    case 'pruebas':
      prompt += spec + devSummary;
      break;
    case 'revision':
      prompt += spec + tech + devSummary;
      break;
  }
  if (step.feedback.length) {
    const previous =
      step.key === 'desarrollo'
        ? 'Tus cambios anteriores siguen en el directorio.'
        : `Tu versión anterior:\n\n${step.output.trim()}`;
    prompt += section(
      `Correcciones pedidas (vuelta ${step.round})`,
      `${previous}\n\nCorrige lo siguiente:\n\n${step.feedback.at(-1)}`,
    );
  }
  return prompt;
}
