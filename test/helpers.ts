import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StepResult, Task } from '../src/domain/types.ts';

export const ROOT = join(import.meta.dirname, '..');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const ok = (output: string, costUsd = 0.01): StepResult => ({
  ok: true, output, costUsd, inputTokens: 10, outputTokens: 5,
});
export const fail = (error: string): StepResult => ({
  ok: false, output: '', error, costUsd: 0, inputTokens: 0, outputTokens: 0,
});

/** A Prioritizer answer. Optional steps not listed keep their defaults. */
export function triage(steps: Record<string, unknown> = {}, priority = 2): string {
  return '```json\n' + JSON.stringify({
    priority,
    steps: {
      spec: { model: 'haiku', effort: 'low' },
      tech_design: { needed: true, model: 'sonnet', effort: 'medium' },
      visual_design: { needed: false },
      dev: { model: 'haiku', effort: 'low' },
      tests: { model: 'haiku', effort: 'low' },
      review: { model: 'haiku', effort: 'low' },
      ...steps,
    },
  }) + '\n```';
}

export const APPROVED = 'all good\nVERDICT: APPROVED';
export const REJECTED = (why: string) => `${why}\nVERDICT: REJECTED`;

/** What a step answers in a flow test: a triage, approving checks, or just its own key. */
export const answer = (key: string): StepResult => {
  if (key === 'triage') return ok(triage({ tech_design: { needed: false } }));
  if (key === 'tests' || key === 'review' || key === 'security') return ok(APPROVED);
  return ok(key);
};

export function makeTask(id: string, priority = 3, branch: string | null = null): Task {
  return {
    id, title: id, prompt: `task ${id}`, repo: '/repo', workdir: '/repo', branch, baseBranch: branch ? 'main' : null,
    priority, status: 'active', error: null, createdAt: Date.now(),
  };
}

/** A git repository with one commit, and AGENTS_POOL_WORKTREES pointing next to it. */
export function tempRepo(): string {
  const base = mkdtempSync(join(tmpdir(), 'pool-'));
  process.env.AGENTS_POOL_WORKTREES = join(base, 'worktrees');
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'initial');
  return repo;
}
