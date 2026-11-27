import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { annotateStep, buildPrompt, makeStepHook, reprocessTask, resumeTask, updateSpec } from '../../domain/pipeline.ts';
import { loadRoles, type Role } from '../../domain/roles.ts';
import { Scheduler } from '../../domain/scheduler.ts';
import type { RunContext, RunFn, Step, Task } from '../../domain/types.ts';
import { openStore } from '../../infrastructure/db.ts';
import { contextFor } from '../../infrastructure/knowledge.ts';
import { runClaude, type PlanLimits } from '../../infrastructure/runner.ts';
import { buildRolePlugin } from '../../infrastructure/skills.ts';
import { createPartWorktree, publishBranch } from '../../infrastructure/workspace.ts';
import { createArtifactPublisher } from './artifact-publisher.ts';
import { createClosers } from './closers.ts';
import { integrateStepParts } from './part-integration.ts';
import { profilesOf } from './profiles.ts';
import { prepareTask } from './task-factory.ts';
import type { AgentFn, Pool, PoolOptions, PublishFn } from './types.ts';

export type { AgentFn, NewTask, Pool, PoolOptions, PublishArtifactFn, PublishFn } from './types.ts';

/** Loads the roles and gives each one the skills it declares. */
function loadAgentRoles(root: string): Map<string, Role> {
  const roles = loadRoles(join(root, 'roles'));
  for (const role of roles.values()) {
    if (!role.skills.length) continue;
    const plugin = buildRolePlugin(join(root, 'data', 'agent-plugins'), role.name, role.skills);
    role.pluginDir = plugin.dir;
    role.availableSkills = plugin.available;
    if (plugin.missing.length) {
      console.warn(`Role ${role.name}: skills not installed, skipping: ${plugin.missing.join(', ')}`);
    }
  }
  return roles;
}

/** Builds the scheduler, roles and persistence: what the terminal and the server share. */
export function createPool(opts: PoolOptions): Pool {
  const roles = loadAgentRoles(opts.root);
  const store = openStore(opts.dbFile ?? join(opts.root, 'data', 'pool.db'));
  const events = new EventEmitter();
  const maxConcurrency = opts.maxConcurrency ?? 2;
  const maxRounds = opts.maxRounds ?? 2;
  const agent: AgentFn = opts.agent ?? runClaude;
  const publish: PublishFn = opts.publish ?? ((task, title, body) => publishBranch(task, title, body));
  const knowledgeDir = opts.knowledgeDir ?? join(opts.root, 'data', 'knowledge');
  const publishing = new Set<string>();

  const closers = createClosers({
    publish,
    publishOverridden: Boolean(opts.publish),
    publishArtifact:
      opts.publishArtifact ??
      createArtifactPublisher({ agent, roles, onRateLimit: (limits) => events.emit('limits', limits) }),
    knowledgeDir,
  });

  const pool: Pool = {
    knowledgeDir,
    roles,
    store,
    events,
    limits: null,
    maxConcurrency,
    agent,
    scheduler: undefined as unknown as Scheduler,

    profiles: () => profilesOf(roles, store),

    createTask(input) {
      const { task, steps } = prepareTask(input, opts.root, roles);
      pool.scheduler.addTask(task, steps);
      return task;
    },

    cancelTask(taskId) {
      pool.scheduler.cancel(taskId);
    },

    archiveTask(taskId, archived) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (archived && task.status === 'active') throw new Error('A running task cannot be archived. Cancel it first.');
      if (archived) task.archivedAt = Date.now();
      else delete task.archivedAt;
      pool.scheduler.emit('task', task);
    },

    deleteTask(taskId) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (!task.archivedAt) throw new Error('Only an archived task can be deleted. Archive it first.');
      pool.scheduler.deleteTask(taskId);
    },

    resumeTask(taskId) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (!existsSync(task.workdir)) {
        throw new Error(`Cannot resume: the working folder no longer exists: ${task.workdir}`);
      }
      resumeTask(taskId, pool.scheduler, maxRounds);
    },

    reprocessTask(taskId) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (!existsSync(task.workdir)) {
        throw new Error(`Cannot reprocess: the working folder no longer exists: ${task.workdir}`);
      }
      return reprocessTask(taskId, pool.scheduler, maxRounds).map((s) => s.title);
    },

    updateSpec(taskId, spec) {
      updateSpec(taskId, pool.scheduler, spec);
    },

    approveStep(stepId) {
      const step = pool.scheduler.steps.get(stepId);
      if (!step) throw new Error(`Unknown step: ${stepId}`);
      if (step.status !== 'awaiting_approval') throw new Error(`The step is not waiting for approval: ${stepId}`);
      if (step.key !== 'integration') {
        pool.scheduler.approve(stepId);
        return;
      }
      const task = pool.scheduler.tasks.get(step.taskId)!;
      if (publishing.has(stepId)) throw new Error('This task is already being published');
      publishing.add(stepId);
      // On failure the step stays waiting for approval, with the problem shown, so the user can fix it and retry.
      const failed = (err: unknown): never => {
        publishing.delete(stepId);
        pool.scheduler.note(stepId, err instanceof Error ? err.message : String(err));
        throw err;
      };
      const finish = () => {
        publishing.delete(stepId);
        pool.scheduler.approve(stepId);
      };
      let closing: void | Promise<void>;
      try {
        closing = closers[task.kind ?? 'code'](task, step);
      } catch (err) {
        return failed(err);
      }
      if (closing) return closing.then(finish, failed);
      finish();
    },

    rejectStep(stepId, feedback) {
      pool.scheduler.reject(stepId, feedback);
    },
  };

  const reportLimits = (limits: PlanLimits) => {
    pool.limits = limits;
    events.emit('limits', limits);
  };

  const launch = (step: Step, _task: Task, ctx: RunContext, prompt: string, cwd: string) =>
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

  const run: RunFn =
    opts.run ??
    (async (step, task, ctx) => {
      if (step.parts?.length && step.round === 0) return integrateStepParts(step, task, ctx, pool.scheduler, launch);
      if (step.part && !step.workdir) step.workdir = createPartWorktree(task, step.key);
      const history = step.key === 'triage' ? store.history() : '';
      const knowledge = task.kind === 'advisory' ? contextFor(knowledgeDir, task.project) : '';
      // A task that executes an approved plan gives its copy of the plan to its specification step.
      const plan = step.key === 'spec' ? (task.planText ?? '') : '';
      return launch(step, task, ctx, buildPrompt(step, task, pool.scheduler, history, knowledge, plan), step.workdir ?? task.workdir);
    });

  pool.scheduler = new Scheduler({
    maxConcurrency,
    maxAttempts: 2,
    canStart: opts.canStart,
    annotate: annotateStep,
    onStepFinished: makeStepHook({ maxRounds }),
    run,
  });
  store.restore(pool.scheduler);
  store.attach(pool.scheduler);
  return pool;
}
