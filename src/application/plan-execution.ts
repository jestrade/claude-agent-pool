import { listProjects, readEntry } from '../infrastructure/knowledge.ts';
import type { Task, TaskStatus } from '../domain/types.ts';
import type { Pool } from './pool/pool.ts';

export type ExecutePlanError = 'not-found' | 'not-a-plan' | 'archived' | 'no-repository';

/**
 * Starts the implementation of an approved plan: one normal code task on the plan's repository. The plan travels with
 * the task (`planEntry`) and is read by its specification step. Nothing is approved on the way: the user still approves
 * the integration step, as in every code task.
 */
export function executePlan(pool: Pool, key: string, file: string): { task: Task } | { error: ExecutePlanError } {
  const project = listProjects(pool.knowledgeDir).find((p) => p.key === key);
  const entry = project?.entries.find((e) => e.file === file);
  if (!project || !entry) return { error: 'not-found' };
  if (entry.kind !== 'plan') return { error: 'not-a-plan' };
  if (entry.archived) return { error: 'archived' };
  if (!project.path) return { error: 'no-repository' };
  const planText = readEntry(pool.knowledgeDir, key, file);
  if (planText === null) return { error: 'not-found' };
  const task = pool.createTask({
    repo: project.path,
    prompt: `Execute this approved plan: ${entry.title}`,
    gates: [],
    planEntry: `${key}/${file}`,
    planText,
  });
  return { task };
}

/** The tasks that were started from a plan, newest first; tasks that no longer exist are left out. */
export function executionsOf(pool: Pool, planEntry: string): { taskId: string; status: TaskStatus }[] {
  return [...pool.scheduler.tasks.values()]
    .filter((t) => t.planEntry === planEntry)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((t) => ({ taskId: t.id, status: t.status }));
}
