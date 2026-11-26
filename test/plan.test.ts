import assert from 'node:assert/strict';
import { test } from 'node:test';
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
