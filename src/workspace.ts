import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Runs git with data on stdin; returns whether it succeeded and its stderr. */
function gitInput(cwd: string, input: string, ...args: string[]): { ok: boolean; stderr: string } {
  try {
    execFileSync('git', ['-C', cwd, ...args], { input, stdio: ['pipe', 'pipe', 'pipe'] });
    return { ok: true, stderr: '' };
  } catch (err: any) {
    return { ok: false, stderr: String(err?.stderr ?? err?.message ?? '') };
  }
}

/** Checks that the folder is a git repository with at least one commit and returns its absolute path. */
export function assertGitRepo(repo: string): string {
  const root = resolve(repo);
  if (!existsSync(root)) throw new Error(`Folder not found: ${root}`);
  try {
    git(root, 'rev-parse', '--verify', 'HEAD');
  } catch {
    throw new Error(`${root} is not a git repository with at least one commit.`);
  }
  return root;
}

export interface Workspace {
  workdir: string;
  branch: string | null;
  baseBranch: string | null;
}

/**
 * Creates an isolated copy of the repository (a git worktree on a new branch)
 * so a task's agents never step on the user's work or on other tasks. The
 * repository's current branch is left untouched.
 */
export function createWorktree(repo: string, worktreesDir: string, taskId: string): Workspace {
  const root = assertGitRepo(repo);
  let baseBranch: string | null = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (baseBranch === 'HEAD') baseBranch = null; // detached HEAD
  const branch = `agents/${taskId}`;
  const workdir = resolve(worktreesDir, taskId);
  mkdirSync(dirname(workdir), { recursive: true });
  git(root, 'worktree', 'add', '-b', branch, workdir, 'HEAD');
  return { workdir, branch, baseBranch };
}

/**
 * Claude Code asks for manual approval to edit files whose path has a folder
 * ending in a dot or a space (a suspicious pattern on Windows), so a
 * non-interactive agent cannot write there.
 */
export function hasBlockedPathSegment(path: string): boolean {
  return resolve(path).split(sep).some((part) => /[. ]$/.test(part) && part !== '.' && part !== '..');
}

/**
 * Where working copies are created. Set it with AGENTS_POOL_WORKTREES; otherwise
 * the project's data/worktrees is used, unless that path is blocked for editing,
 * in which case /Users/Shared is used.
 */
export function defaultWorktreesDir(projectRoot: string): string {
  const fromEnv = process.env.AGENTS_POOL_WORKTREES;
  if (fromEnv) return resolve(fromEnv);
  const local = join(projectRoot, 'data', 'worktrees');
  return hasBlockedPathSegment(local) ? '/Users/Shared/agents-pool/worktrees' : local;
}

/**
 * An isolated copy for one parallel part of the development, created from the
 * task's branch. Reused if it already exists (a retry).
 */
export function createPartWorktree(task: { repo: string; workdir: string; branch: string | null }, key: string): string {
  if (!task.branch) throw new Error('Parallel parts need a task in an isolated copy');
  const workdir = `${task.workdir}-${key}`;
  if (existsSync(workdir)) return workdir;
  git(task.repo, 'worktree', 'add', '-b', `${task.branch}-${key}`, workdir, task.branch);
  return workdir;
}

/** Removes a part's isolated copy and its branch, with git. Does not fail if they are already gone. */
export function dropPartWorktree(task: { repo: string; branch: string | null }, workdir: string, key: string): void {
  try {
    git(task.repo, 'worktree', 'remove', '--force', workdir);
  } catch {
    // already gone
  }
  try {
    if (task.branch) git(task.repo, 'branch', '-D', `${task.branch}-${key}`);
  } catch {
    // already gone
  }
}

export interface IntegrationResult {
  /** Parts applied without conflicts. */
  applied: string[];
  /** Parts with no changes. */
  empty: string[];
  /** Parts that conflicted, with git's details. */
  conflicts: { key: string; detail: string }[];
}

/**
 * Brings each part's changes into the task's copy as uncommitted changes. If
 * one part clashes with another, conflict markers are left in the files for a
 * Developer to resolve.
 */
export function integrateParts(taskWorkdir: string, parts: { key: string; workdir: string }[]): IntegrationResult {
  const result: IntegrationResult = { applied: [], empty: [], conflicts: [] };
  for (const part of parts) {
    git(part.workdir, 'add', '-A');
    const patch = execFileSync('git', ['-C', part.workdir, 'diff', '--cached', '--binary', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!patch.trim()) {
      result.empty.push(part.key);
      continue;
    }
    const applied = gitInput(taskWorkdir, patch, 'apply', '--3way', '--whitespace=nowarn');
    if (applied.ok) result.applied.push(part.key);
    else result.conflicts.push({ key: part.key, detail: applied.stderr.trim() });
  }
  // Leave everything unstaged, as if a single developer had made the changes.
  git(taskWorkdir, 'reset', '-q');
  return result;
}

/** Commits on the task branch that are not on the base branch. */
export function commitsAhead(workdir: string, baseBranch: string): number {
  try {
    return Number(git(workdir, 'rev-list', '--count', `${baseBranch}..HEAD`));
  } catch {
    return 0;
  }
}

/**
 * Publishes the task branch: pushes it to `origin` and opens a pull request
 * against the base branch with the GitHub CLI. Returns the pull request URL.
 * Only called after the user approves the Integrator's step.
 */
export function publishBranch(
  task: { workdir: string; branch: string | null; baseBranch: string | null },
  title: string,
  body: string,
  run: (cmd: string, args: string[], input?: string) => string = (cmd, args, input) =>
    execFileSync(cmd, args, { cwd: task.workdir, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim(),
): string {
  if (!task.branch) throw new Error('This task has no branch of its own to publish.');
  if (!task.baseBranch) throw new Error('The base branch is unknown (the repository was on a detached HEAD).');
  const fail = (what: string, err: any) =>
    new Error(`${what}: ${String(err?.stderr ?? err?.message ?? err).trim().split('\n').slice(-3).join(' ')}`);
  try {
    run('git', ['remote', 'get-url', 'origin']);
  } catch {
    throw new Error('The repository has no "origin" remote, so the branch cannot be pushed.');
  }
  try {
    run('git', ['push', '-u', 'origin', task.branch]);
  } catch (err) {
    throw fail('git push failed', err);
  }
  try {
    return run('gh', ['pr', 'create', '--base', task.baseBranch, '--head', task.branch, '--title', title, '--body-file', '-'], body);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new Error(`Branch ${task.branch} was pushed, but the GitHub CLI (gh) is not installed to open the pull request.`);
    }
    throw fail(`Branch ${task.branch} was pushed, but opening the pull request failed`, err);
  }
}
