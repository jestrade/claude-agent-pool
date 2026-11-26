import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildSteps } from '../../domain/pipeline.ts';
import type { Role } from '../../domain/roles.ts';
import type { Step, Task } from '../../domain/types.ts';
import { copySources } from '../../infrastructure/sources.ts';
import { assertGitRepo, createWorktree, defaultWorktreesDir, hasBlockedPathSegment } from '../../infrastructure/workspace.ts';
import type { NewTask } from './types.ts';

/**
 * Prepares a new task: its working folder (an isolated copy of the repository,
 * the repository itself, or a folder of its own for dashboards and proposals),
 * the task record and its steps. Does not start anything.
 */
export function prepareTask(input: NewTask, root: string, roles: Map<string, Role>): { task: Task; steps: Step[] } {
  const folderTask = input.kind === 'dashboard' || input.kind === 'advisory'; // not a change to a repository
  const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  let repo = input.repo;
  let ws: { workdir: string; branch: string | null; baseBranch: string | null };
  if (folderTask) {
    // It gets a folder of its own, with a copy of the files the user supplied.
    const workdir = join(defaultWorktreesDir(root), id);
    mkdirSync(workdir, { recursive: true });
    ws = { workdir, branch: null, baseBranch: null };
    repo = input.repo || workdir;
  } else {
    repo = input.inPlace ? input.repo : assertGitRepo(input.repo);
    ws = input.inPlace
      ? { workdir: repo, branch: null, baseBranch: null }
      : createWorktree(repo, defaultWorktreesDir(root), id);
  }
  if (hasBlockedPathSegment(ws.workdir)) {
    throw new Error(
      `Agents cannot edit files in ${ws.workdir}: the path has a folder ending in a dot or a space, ` +
        'and Claude Code asks for manual approval there. Use an isolated copy or set AGENTS_POOL_WORKTREES.',
    );
  }
  let sources: string[] | undefined;
  if (folderTask && input.sources?.length) {
    try {
      sources = copySources(input.sources, ws.workdir);
    } catch (err) {
      rmSync(ws.workdir, { recursive: true, force: true }); // the folder was created just above
      throw err;
    }
  }
  const task: Task = {
    id,
    title: input.prompt.replace(/\s+/g, ' ').slice(0, 80),
    prompt: input.prompt,
    repo,
    workdir: ws.workdir,
    branch: ws.branch,
    baseBranch: ws.baseBranch,
    priority: 3,
    status: 'active',
    error: null,
    createdAt: Date.now(),
    source: input.source,
    ...(folderTask ? { kind: input.kind, sources } : {}),
    ...(input.kind === 'advisory' && input.repo ? { project: input.repo } : {}),
    // A plan is read in an isolated copy of its repository, like a code task, but it only delivers a document.
    ...(input.planEntry ? { planEntry: input.planEntry, planText: input.planText ?? '' } : {}),
    ...(input.kind === 'plan' ? { kind: 'plan' as const, project: input.repo } : {}),
  };
  return { task, steps: buildSteps(task, roles, { gates: input.gates }) };
}
