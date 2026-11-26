import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPool } from '../src/application/pool/pool.ts';
import { stepId } from '../src/domain/pipeline.ts';
import { listProjects, projectKey } from '../src/infrastructure/knowledge.ts';
import { APPROVED, ok, ROOT, sleep, tempRepo, triage } from './helpers.ts';
import { buildTelemetry } from '../src/application/telemetry.ts';
import { DELIVERABLES } from '../src/domain/deliverables/index.ts';
import type { PromptInput } from '../src/domain/deliverables/index.ts';
import type { Step, Task } from '../src/domain/types.ts';

const task = (extra: Partial<Task> = {}): Task => ({
  id: 't1', title: 'plan it', prompt: 'Plan a retry queue', repo: '/work/alpha', workdir: '/work/wt', branch: 'agents/t1',
  baseBranch: 'main', priority: 3, status: 'active', error: null, createdAt: Date.now(), kind: 'plan', project: '/work/alpha', ...extra,
});
const step = (key: string): Step => ({
  id: `t1:${key}`, taskId: 't1', key, role: 'x', title: key, dependsOn: [], status: 'running', model: 'haiku', initialModel: 'haiku',
  effort: 'low', modelReason: '', round: 0, attempt: 0, gate: false, feedback: [], output: '', verdict: null, error: null, costUsd: 0,
  inputTokens: 0, outputTokens: 0, lastActivity: '', startedAt: null, finishedAt: null,
});
const promptOf = (key: string, plan = ''): string => {
  const input: PromptInput = {
    step: step(key), task: task(), history: '', knowledge: '', plan,
    out: (k) => `output of ${k}`,
    section: (title, body) => (body ? `\n\n## ${title}\n\n${body}` : ''),
  };
  return DELIVERABLES.plan.prompt(input);
};

test('the plan deliverable has the planning steps and no code steps', () => {
  const steps = DELIVERABLES.plan.plan;
  assert.deepEqual(steps.map((s) => s.key), ['triage', 'spec', 'research', 'dev', 'review', 'integration']);
  assert.equal(steps.find((s) => s.key === 'dev')!.role, 'architect');
  assert.equal(steps.find((s) => s.key === 'integration')!.role, 'documenter');
  assert.equal(DELIVERABLES.plan.skipsIntegration(task()), false);
});

test('the plan prompts read the repository and ask for the plan template', () => {
  assert.match(promptOf('dev'), /Repository: your current directory/);
  assert.match(promptOf('triage'), /PLAN task/);
  const final = promptOf('integration');
  for (const heading of ['## Summary', '## Goal', '## Approach', '## Steps', '## Risks', '## Open questions']) {
    assert.ok(final.includes(heading), `the final document asks for ${heading}`);
  }
  assert.match(final, /files it touches/);
});

test('telemetry counts plan tasks as their own kind', () => {
  const t = task({ status: 'done', createdAt: new Date(2026, 10, 20, 12).getTime() });
  const data = buildTelemetry({ tasks: [t], steps: [], projects: [] }, { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(data.byKind.find((k) => k.kind === 'plan'), { kind: 'plan', tasks: 1, done: 1, failed: 0 });
});

const PLAN_DOC = `# Retry queue plan

## Summary
Add a retry queue.

## Goal
- Failed jobs are retried three times

## Approach
Reuse the scheduler.

## Steps
1. Add \`src/queue.ts\` with the queue. Check: unit test.

## Risks
None.

## Open questions
None.
`;

function planPool(kb: string, published: string[] = []) {
  return createPool({
    root: ROOT,
    dbFile: ':memory:',
    knowledgeDir: kb,
    publish: (_task, title) => { published.push(title); return 'https://example.test/pr/1'; },
    agent: async (opts) => {
      await sleep(5);
      if (opts.role.name === 'prioritizer') return ok(triage());
      if (opts.role.name === 'reviewer') return ok(APPROVED);
      if (opts.role.name === 'documenter') return ok(PLAN_DOC);
      return ok(opts.role.name);
    },
  });
}

test('approving a plan task saves it as a .plan.md in its project and opens no pull request', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const published: string[] = [];
  const repo = tempRepo();
  const pool = planPool(kb, published);
  const task = pool.createTask({ repo, prompt: 'Plan a retry queue', kind: 'plan' });
  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  for (let i = 0; i < 300 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
  assert.equal(integration.status, 'awaiting_approval');
  await pool.approveStep(integration.id);

  const done = pool.scheduler.tasks.get(task.id)!;
  assert.equal(done.kind, 'plan');
  assert.equal(done.project, repo);
  assert.ok(done.branch, 'a plan task works in an isolated copy of the repository');
  assert.match(done.knowledgeEntry!, new RegExp(`^${projectKey(repo)}/.*\\.plan\\.md$`));
  assert.equal(listProjects(kb)[0]!.entries[0]!.kind, 'plan');
  assert.deepEqual(published, [], 'nothing is pushed');
  assert.equal(done.prUrl, undefined);
});

test('a plan task needs a git repository', () => {
  const pool = planPool(mkdtempSync(join(tmpdir(), 'kb-')));
  assert.throws(() => pool.createTask({ repo: join(tmpdir(), 'not-a-repo-xyz'), prompt: 'x', kind: 'plan' }));
});
