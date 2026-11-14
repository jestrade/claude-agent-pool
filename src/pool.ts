import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openStore, type AgentProfile, type Store } from './db.ts';
import { annotateStep, buildPrompt, buildSteps, makeStepHook, resumeTask } from './pipeline.ts';
import { loadRoles, type Role } from './roles.ts';
import { runClaude, type PlanLimits, type RunClaudeOptions } from './runner.ts';
import { Scheduler } from './scheduler.ts';
import { buildRolePlugin } from './skills.ts';
import type { RunContext, RunFn, Step, StepResult, Task, TaskSource } from './types.ts';
import {
  assertGitRepo,
  createPartWorktree,
  createWorktree,
  defaultWorktreesDir,
  dropPartWorktree,
  hasBlockedPathSegment,
  integrateParts,
} from './workspace.ts';

export type AgentFn = (opts: RunClaudeOptions) => Promise<StepResult>;

export interface PoolOptions {
  /** Carpeta del proyecto agents-pool (donde están roles/ y data/). */
  root: string;
  maxConcurrency?: number;
  maxRounds?: number;
  dbFile?: string;
  /** Sustituye todo lo que hace un paso (para pruebas del flujo). */
  run?: RunFn;
  /** Sustituye solo el lanzamiento del agente; la integración de partes sigue siendo real (para pruebas). */
  agent?: AgentFn;
}

export interface NewTask {
  repo: string;
  prompt: string;
  /** Pasos que esperan aprobación del usuario, p. ej. ['spec']. */
  gates?: string[];
  /** Trabajar directamente en el repo en vez de en una copia aislada. */
  inPlace?: boolean;
  source?: TaskSource;
}

export interface Pool {
  scheduler: Scheduler;
  roles: Map<string, Role>;
  store: Store;
  /** Emite 'limits' cuando Claude Code informa del uso del plan. */
  events: EventEmitter;
  limits: PlanLimits | null;
  maxConcurrency: number;
  createTask(input: NewTask): Task;
  cancelTask(taskId: string): void;
  /** Reanuda una tarea cancelada, fallida o interrumpida, conservando lo ya hecho. */
  resumeTask(taskId: string): void;
  /** Nombre, avatar y descripción de cada agente: lo guardado por el usuario o el valor por defecto. */
  profiles(): Record<string, AgentProfile>;
}

const DEFAULT_NAMES: Record<string, string> = {
  director: 'Dana',
  priorizador: 'Pablo',
  analista: 'Ana',
  arquitecto: 'Ariel',
  disenador: 'Dalia',
  desarrollador: 'Darío',
  tester: 'Tere',
  revisor: 'Rita',
};

/** Personaje pixel-art por defecto de cada rol (public/office/characters). */
const DEFAULT_AVATARS: Record<string, string> = {
  director: 'char_23',
  priorizador: 'char_09',
  analista: 'char_13',
  arquitecto: 'char_16',
  disenador: 'char_06',
  desarrollador: 'char_20',
  tester: 'char_15',
  revisor: 'char_03',
};

/** Monta el planificador, los roles y la persistencia: lo que comparten la terminal y el servidor. */
export function createPool(opts: PoolOptions): Pool {
  const roles = loadRoles(join(opts.root, 'roles'));
  for (const role of roles.values()) {
    if (!role.skills.length) continue;
    const plugin = buildRolePlugin(join(opts.root, 'data', 'agent-plugins'), role.name, role.skills);
    role.pluginDir = plugin.dir;
    role.availableSkills = plugin.available;
    if (plugin.missing.length) {
      console.warn(`Rol ${role.name}: skills no instaladas, se omiten: ${plugin.missing.join(', ')}`);
    }
  }
  const store = openStore(opts.dbFile ?? join(opts.root, 'data', 'pool.db'));
  const events = new EventEmitter();
  const maxConcurrency = opts.maxConcurrency ?? 3;
  const maxRounds = opts.maxRounds ?? 2;
  const agent: AgentFn = opts.agent ?? runClaude;

  const pool: Pool = {
    roles,
    store,
    events,
    limits: null,
    maxConcurrency,
    scheduler: undefined as unknown as Scheduler,

    profiles() {
      const saved = store.profiles();
      const out: Record<string, AgentProfile> = {};
      for (const role of roles.values()) {
        out[role.name] = saved[role.name] ?? {
          name: DEFAULT_NAMES[role.name] ?? role.title,
          avatar: DEFAULT_AVATARS[role.name] ?? 'char_01',
          description: role.description,
        };
      }
      return out;
    },

    createTask(input) {
      const repo = input.inPlace ? input.repo : assertGitRepo(input.repo);
      const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const ws = input.inPlace
        ? { workdir: repo, branch: null }
        : createWorktree(repo, defaultWorktreesDir(opts.root), id);
      if (hasBlockedPathSegment(ws.workdir)) {
        throw new Error(
          `Los agentes no pueden editar archivos en ${ws.workdir}: la ruta tiene una carpeta terminada en punto o ` +
            'espacio y Claude Code exige aprobación manual ahí. Usa una copia aislada o define AGENTS_POOL_WORKTREES.',
        );
      }
      const task: Task = {
        id,
        title: input.prompt.replace(/\s+/g, ' ').slice(0, 80),
        prompt: input.prompt,
        repo,
        workdir: ws.workdir,
        branch: ws.branch,
        priority: 3,
        status: 'active',
        error: null,
        createdAt: Date.now(),
        source: input.source,
      };
      pool.scheduler.addTask(task, buildSteps(task, roles, { gates: input.gates }));
      return task;
    },

    cancelTask(taskId) {
      pool.scheduler.cancel(taskId);
    },

    resumeTask(taskId) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Tarea desconocida: ${taskId}`);
      if (!existsSync(task.workdir)) {
        throw new Error(`No se puede reanudar: ya no existe la carpeta de trabajo ${task.workdir}`);
      }
      resumeTask(taskId, pool.scheduler, maxRounds);
    },
  };

  const reportLimits = (limits: PlanLimits) => {
    pool.limits = limits;
    events.emit('limits', limits);
  };

  const launch = (step: Step, task: Task, ctx: RunContext, prompt: string, cwd: string) =>
    agent({
      cwd,
      prompt,
      role: roles.get(step.role)!,
      model: step.model,
      effort: step.effort,
      onActivity: ctx.onActivity,
      onRateLimit: reportLimits,
      signal: ctx.signal,
    });

  /** Primera vuelta del desarrollo repartido: junta las partes en la copia de la tarea. */
  const integrate = async (step: Step, task: Task, ctx: RunContext): Promise<StepResult> => {
    const parts = step.parts!.map((id) => pool.scheduler.steps.get(id)!);
    ctx.onActivity(`Integrando ${parts.length} partes`);
    const result = integrateParts(
      task.workdir,
      parts.map((p) => ({ key: p.key, workdir: p.workdir! })),
    );
    const summary = parts
      .map((p) => `### ${p.title}: ${p.part?.titulo ?? ''}\n\n${p.output.trim()}`)
      .join('\n\n');

    let output = `Integré ${result.applied.length} de ${parts.length} partes en ${task.workdir}.` +
      (result.empty.length ? ` Sin cambios: ${result.empty.join(', ')}.` : '') +
      `\n\n${summary}`;
    let cost = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    if (result.conflicts.length) {
      ctx.onActivity(`Conflictos al integrar: ${result.conflicts.map((c) => c.key).join(', ')}`);
      const prompt =
        buildPrompt(step, task, pool.scheduler) +
        `\n\n## Integración con conflictos\n\nVarios desarrolladores trabajaron en paralelo y sus cambios ya están ` +
        `en tu directorio, pero algunos chocaron. Resuelve los conflictos (busca marcas <<<<<<< y archivos ` +
        `*.rej), deja el código funcionando y ejecuta las pruebas.\n\n` +
        result.conflicts.map((c) => `- ${c.key}: ${c.detail}`).join('\n') +
        `\n\n## Resúmenes de las partes\n\n${summary}`;
      const fixed = await launch(step, task, ctx, prompt, task.workdir);
      if (!fixed.ok) return fixed;
      output += `\n\n### Resolución de conflictos\n\n${fixed.output}`;
      cost = fixed.costUsd;
      inputTokens = fixed.inputTokens;
      outputTokens = fixed.outputTokens;
    }

    for (const p of parts) dropPartWorktree(task, p.workdir!, p.key);
    return { ok: true, output, costUsd: cost, inputTokens, outputTokens };
  };

  const run: RunFn =
    opts.run ??
    (async (step, task, ctx) => {
      if (step.parts?.length && step.round === 0) return integrate(step, task, ctx);
      if (step.part && !step.workdir) step.workdir = createPartWorktree(task, step.key);
      const history = step.key === 'triage' ? store.history() : '';
      return launch(step, task, ctx, buildPrompt(step, task, pool.scheduler, history), step.workdir ?? task.workdir);
    });

  pool.scheduler = new Scheduler({
    maxConcurrency,
    maxAttempts: 2,
    annotate: annotateStep,
    onStepFinished: makeStepHook({ maxRounds }),
    run,
  });
  store.restore(pool.scheduler);
  store.attach(pool.scheduler);
  return pool;
}
