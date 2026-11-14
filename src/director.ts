import { tmpdir } from 'node:os';
import type { ChatMessage } from './db.ts';
import type { Pool } from './pool.ts';
import { runClaude } from './runner.ts';
import type { Step } from './types.ts';

export type DirectorAction =
  | { tipo: 'crear_tarea'; descripcion: string; aprobar_spec?: boolean }
  | { tipo: 'aprobar'; paso: string }
  | { tipo: 'rechazar'; paso: string; motivo?: string }
  | { tipo: 'cancelar'; tarea: string }
  | { tipo: 'reanudar'; tarea: string };

export interface DirectorReply {
  text: string;
  action: DirectorAction | null;
  costUsd: number;
}

const STATUS_TEXT: Record<Step['status'], string> = {
  waiting: 'esperando',
  queued: 'en cola (sin cupo)',
  running: 'trabajando',
  awaiting_approval: 'espera aprobación del usuario',
  done: 'hecho',
  failed: 'falló',
  skipped: 'omitido',
};

/** Separa el texto para el usuario del bloque ```accion con la orden para el sistema. */
export function parseDirectorReply(output: string): { text: string; action: DirectorAction | null } {
  const m = /```accion\s*([\s\S]*?)```/.exec(output);
  const text = output.replace(/```accion[\s\S]*?```/g, '').trim();
  if (!m) return { text, action: null };
  try {
    const a = JSON.parse(m[1]!);
    if (a?.tipo === 'crear_tarea' && typeof a.descripcion === 'string' && a.descripcion.trim()) {
      return { text, action: { tipo: 'crear_tarea', descripcion: a.descripcion.trim(), aprobar_spec: a.aprobar_spec === true } };
    }
    if ((a?.tipo === 'cancelar' || a?.tipo === 'reanudar') && typeof a.tarea === 'string') {
      return { text, action: { tipo: a.tipo, tarea: a.tarea } };
    }
    if ((a?.tipo === 'aprobar' || a?.tipo === 'rechazar') && typeof a.paso === 'string') {
      return { text, action: { tipo: a.tipo, paso: a.paso, motivo: typeof a.motivo === 'string' ? a.motivo : undefined } };
    }
  } catch {
    // Bloque mal formado: se trata como respuesta sin acción.
  }
  return { text, action: null };
}

/** Resumen del estado del equipo que el Director recibe en cada mensaje. */
export function describeState(pool: Pool, activeProject: string | null): string {
  const { scheduler } = pool;
  const lines: string[] = [];
  lines.push(`Proyecto activo: ${activeProject ?? 'ninguno'}`);
  lines.push(`Proyectos registrados: ${pool.store.projects().join(', ') || 'ninguno'}`);
  lines.push(`Agentes trabajando a la vez como máximo: ${pool.maxConcurrency}`);

  const profiles = pool.profiles();
  const who = (step: Step) => `${profiles[step.role]?.name ?? step.title} (${step.title})`;
  lines.push(`Tu nombre: ${profiles.director?.name ?? 'Director'}. Nombra a los agentes por su nombre.`);

  const tasks = [...scheduler.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  const shown = [...tasks.filter((t) => t.status === 'active'), ...tasks.filter((t) => t.status !== 'active').slice(0, 3)];
  if (shown.length === 0) lines.push('\nNo hay tareas.');

  for (const task of shown) {
    const steps = scheduler.stepsOf(task.id);
    const cost = steps.reduce((sum, s) => sum + s.costUsd, 0);
    const state = {
      active: 'en curso',
      done: 'terminada',
      failed: `fallida (${task.error})`,
      cancelled: 'cancelada',
      interrupted: 'interrumpida, se puede reanudar',
    }[task.status];
    lines.push(`\nTarea ${task.id} [${state}] prioridad ${task.priority}, costo equivalente $${cost.toFixed(2)}: ${task.title}`);
    lines.push(`  repo: ${task.repo}${task.branch ? ` · rama ${task.branch} · cambios en ${task.workdir}` : ''}`);
    if (task.source) lines.push(`  viene de ClickUp: ${task.source.url}`);
    for (const step of steps) {
      let line = `  - ${who(step)}, id ${step.id}: ${STATUS_TEXT[step.status]}`;
      if (step.status === 'waiting') {
        const blockers = scheduler.waitingOn(step).map(who);
        if (blockers.length) line += ` a ${blockers.join(' y ')}`;
      }
      if (step.status === 'running') line += ` con ${step.model}${step.lastActivity ? `; última acción: ${step.lastActivity}` : ''}`;
      if (step.part) line += `; parte en paralelo: ${step.part.titulo}`;
      if (step.verdict) line += step.verdict === 'approved' ? ' (aprobado)' : ' (rechazado)';
      if (step.round) line += `, vuelta ${step.round}`;
      lines.push(line);
    }
  }
  return lines.join('\n');
}

export async function askDirector(pool: Pool, history: ChatMessage[], activeProject: string | null): Promise<DirectorReply> {
  const role = pool.roles.get('director');
  if (!role) throw new Error('Falta el rol director');
  const conversation = history
    .slice(-12)
    .map((m) => `${m.from === 'user' ? 'Usuario' : 'Director'}: ${m.text}`)
    .join('\n');
  const prompt = `## Estado del equipo\n\n${describeState(pool, activeProject)}\n\n## Conversación\n\n${conversation}\n\nResponde al último mensaje del usuario.`;

  const result = await runClaude({
    cwd: tmpdir(),
    prompt,
    role,
    model: role.model,
    effort: role.effort,
    onRateLimit: (limits) => {
      pool.limits = limits;
      pool.events.emit('limits', limits);
    },
  });
  if (!result.ok) throw new Error(result.error ?? 'El Director no respondió');
  return { ...parseDirectorReply(result.output), costUsd: result.costUsd };
}
