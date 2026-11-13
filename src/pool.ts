import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { openStore, type AgentProfile, type Store } from './db.ts';
import { annotateStep, buildPrompt, buildSteps, makeStepHook } from './pipeline.ts';
import { loadRoles, type Role } from './roles.ts';
import { runClaude, type PlanLimits } from './runner.ts';
import { Scheduler } from './scheduler.ts';
import type { RunFn, Task } from './types.ts';
import { assertGitRepo, createWorktree, defaultWorktreesDir, hasBlockedPathSegment } from './workspace.ts';

export interface PoolOptions {
  /** Carpeta del proyecto agents-pool (donde están roles/ y data/). */
  root: string;
  maxConcurrency?: number;
  maxRounds?: number;
  dbFile?: string;
  /** Sustituye la ejecución real de agentes (para pruebas). */
  run?: RunFn;
}

export interface NewTask {
  repo: string;
  prompt: string;
  /** Pasos que esperan aprobación del usuario, p. ej. ['spec']. */
  gates?: string[];
  /** Trabajar directamente en el repo en vez de en una copia aislada. */
  inPlace?: boolean;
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

/** Monta el planificador, los roles y la persistencia: lo que comparten la terminal y el servidor. */
export function createPool(opts: PoolOptions): Pool {
  const roles = loadRoles(join(opts.root, 'roles'));
  const store = openStore(opts.dbFile ?? join(opts.root, 'data', 'pool.db'));
  const events = new EventEmitter();
  const maxConcurrency = opts.maxConcurrency ?? 3;
  const maxRounds = opts.maxRounds ?? 2;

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
          avatar: role.name,
          description: role.description,
        };
      }
      return out;
    },
    createTask(input) {
      const repo = input.inPlace ? input.repo : assertGitRepo(input.repo);
      const id = `t${Date.now().toString(36)}`;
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
      };
      pool.scheduler.addTask(task, buildSteps(task, roles, { gates: input.gates }));
      return task;
    },
  };

  const run: RunFn =
    opts.run ??
    ((step, task, ctx) =>
      runClaude({
        cwd: task.workdir,
        prompt: buildPrompt(step, task, pool.scheduler),
        role: roles.get(step.role)!,
        model: step.model,
        effort: step.effort,
        onActivity: ctx.onActivity,
        onRateLimit: (limits) => {
          pool.limits = limits;
          events.emit('limits', limits);
        },
      }));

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
