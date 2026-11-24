import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  annotateStep,
  buildPrompt,
  buildSteps,
  makeStepHook,
  parsePullRequest,
  parseTriage,
  parseVerdict,
  stepId,
} from '../src/domain/pipeline.ts';
import { loadRoles } from '../src/domain/roles.ts';
import { Scheduler } from '../src/domain/scheduler.ts';
import type { Step, StepResult } from '../src/domain/types.ts';
import { APPROVED, fail, makeTask, ok, REJECTED, ROOT, sleep, triage } from './helpers.ts';

const roles = loadRoles(join(ROOT, 'roles'));
const CHECK_KEYS = ['tests', 'review', 'security'];

/** A scheduler with a fake runner that records order and overlap. */
function harness(respond: (step: Step) => StepResult, maxConcurrency = 3, delay = 5) {
  const log: string[] = [];
  let active = 0;
  let peak = 0;
  const together = new Set<string>();
  const runningKeys = new Set<string>();
  const scheduler: Scheduler = new Scheduler({
    maxConcurrency,
    maxAttempts: 2,
    annotate: annotateStep,
    onStepFinished: makeStepHook({ maxRounds: 2 }),
    run: async (step) => {
      active += 1;
      peak = Math.max(peak, active);
      runningKeys.add(step.key);
      together.add([...runningKeys].sort().join('+'));
      log.push(`${step.key}@${step.model}`);
      await sleep(delay);
      runningKeys.delete(step.key);
      active -= 1;
      return respond(step);
    },
  });
  return { scheduler, log, together, peak: () => peak };
}

/** Answers every step: the Prioritizer with `plan`, the checks with approval. */
const happy = (plan = triage()) => (step: Step): StepResult => {
  if (step.key === 'triage') return ok(plan);
  if (CHECK_KEYS.includes(step.key)) return ok(APPROVED);
  return ok(`output of ${step.key}`);
};

test('parseVerdict uses the last verdict line and rejects when there is none', () => {
  assert.equal(parseVerdict('all good\nVERDICT: APPROVED'), 'approved');
  assert.equal(parseVerdict('VERDICT: APPROVED\nlater\n**VERDICT: REJECTED**'), 'rejected');
  assert.equal(parseVerdict('no verdict'), 'rejected');
});

test('parseTriage reads JSON with or without a code block', () => {
  assert.equal(parseTriage('```json\n{"priority": 1}\n```').priority, 1);
  assert.equal(parseTriage('Sure: {"priority": 4} done').priority, 4);
  assert.equal(parseTriage('not json'), null);
});

test('parsePullRequest reads the TITLE line and keeps the rest as the body', () => {
  assert.deepEqual(parsePullRequest('TITLE: Add login\n\n## Summary\nDone.', 'x'), { title: 'Add login', body: '## Summary\nDone.' });
  assert.deepEqual(parsePullRequest('`TITLE: Fix bug`\nbody', 'x'), { title: 'Fix bug', body: 'body' });
  assert.deepEqual(parsePullRequest('just a body', 'fallback'), { title: 'fallback', body: 'just a body' });
});

test('full flow: the Prioritizer picks models, optional steps are skipped, checks run in parallel', async () => {
  const h = harness(happy(triage({ security: { needed: true, model: 'sonnet' } })));
  const task = makeTask('a');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const done = await h.scheduler.whenFinished('a');
  const status = (k: string) => h.scheduler.steps.get(stepId('a', k))!.status;

  assert.equal(done.status, 'done');
  assert.equal(task.priority, 2);
  for (const k of ['research', 'visual_design', 'docs', 'integration']) assert.equal(status(k), 'skipped', k);
  assert.equal(status('security'), 'done');
  assert.deepEqual(h.log.slice(0, 4), ['triage@haiku', 'spec@haiku', 'tech_design@sonnet', 'dev@haiku']);
  assert.ok(h.together.has('review+security+tests'), 'the three checks overlap');
});

test('optional steps: research, security and docs run only when asked; a bad triage keeps them off', async () => {
  const asked = harness(happy(triage({
    research: { needed: true }, security: { needed: true }, docs: { needed: true },
  })));
  const t1 = makeTask('on');
  asked.scheduler.addTask(t1, buildSteps(t1, roles));
  await asked.scheduler.whenFinished('on');
  for (const k of ['research', 'security', 'docs']) assert.ok(asked.log.some((l) => l.startsWith(`${k}@`)), k);
  assert.ok(asked.log.indexOf('research@sonnet') < asked.log.findIndex((l) => l.startsWith('tech_design')));

  const bad = harness((step) => (step.key === 'triage' ? ok('not json') : happy()(step)));
  const t2 = makeTask('off');
  bad.scheduler.addTask(t2, buildSteps(t2, roles));
  assert.equal((await bad.scheduler.whenFinished('off')).status, 'done');
  for (const k of ['research', 'security', 'docs']) assert.equal(bad.scheduler.steps.get(stepId('off', k))!.status, 'skipped');
  assert.ok(bad.log.some((l) => l.startsWith('tech_design')), 'the technical design is on by default');
});

test('a blocked step reports who it is waiting for', () => {
  const h = harness(happy(), 3, 50);
  const task = makeTask('w');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const dev = h.scheduler.steps.get(stepId('w', 'dev'))!;
  assert.equal(dev.status, 'waiting');
  assert.deepEqual(h.scheduler.waitingOn(dev).map((s) => s.key), ['tech_design', 'visual_design']);
  assert.equal(h.scheduler.steps.get(stepId('w', 'triage'))!.status, 'running');
});

test('when a check rejects, dev is redone one tier up with the feedback, and the checks repeat', async () => {
  let testRuns = 0;
  const h = harness((step) => {
    if (step.key === 'tests') return ok(++testRuns === 1 ? REJECTED('criterion 2 fails') : APPROVED);
    return happy()(step);
  });
  const task = makeTask('b');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const done = await h.scheduler.whenFinished('b');
  const dev = h.scheduler.steps.get(stepId('b', 'dev'))!;

  assert.equal(done.status, 'done');
  assert.equal(dev.round, 1);
  assert.deepEqual(h.log.filter((l) => l.startsWith('dev')), ['dev@haiku', 'dev@sonnet']);
  assert.equal(h.log.filter((l) => l.startsWith('review')).length, 2, 'the review repeats after the rework');
  assert.match(buildPrompt(dev, task, h.scheduler), /criterion 2 fails/);
});

test('a security rejection also sends dev back', async () => {
  let securityRuns = 0;
  const h = harness((step) => {
    if (step.key === 'security') return ok(++securityRuns === 1 ? REJECTED('SQL injection in query()') : APPROVED);
    return happy(triage({ security: { needed: true } }))(step);
  });
  const task = makeTask('s');
  h.scheduler.addTask(task, buildSteps(task, roles));
  assert.equal((await h.scheduler.whenFinished('s')).status, 'done');
  const dev = h.scheduler.steps.get(stepId('s', 'dev'))!;
  assert.equal(dev.round, 1);
  assert.match(dev.feedback[0]!, /Feedback from Security Reviewer[\s\S]*SQL injection/);
});

test('persistent rejection: the task fails when the rounds run out', async () => {
  const h = harness((step) => (step.key === 'tests' ? ok(REJECTED('no')) : happy()(step)));
  const task = makeTask('c');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const done = await h.scheduler.whenFinished('c');
  assert.equal(done.status, 'failed');
  assert.match(done.error!, /2 rework rounds/);
  assert.deepEqual(h.log.filter((l) => l.startsWith('dev')), ['dev@haiku', 'dev@sonnet', 'dev@opus']);
});

test('execution failure: retried one tier up, and the task fails if it fails again', async () => {
  let specRuns = 0;
  const h = harness((step) => (step.key === 'spec' && ++specRuns === 1 ? fail('crashed') : happy()(step)));
  const task = makeTask('d');
  h.scheduler.addTask(task, buildSteps(task, roles));
  assert.equal((await h.scheduler.whenFinished('d')).status, 'done');
  assert.deepEqual(h.log.filter((l) => l.startsWith('spec')), ['spec@haiku', 'spec@sonnet']);

  const h2 = harness((step) => (step.key === 'triage' ? fail('no session') : ok('x')));
  const t2 = makeTask('e');
  h2.scheduler.addTask(t2, buildSteps(t2, roles));
  assert.equal((await h2.scheduler.whenFinished('e')).status, 'failed');
  assert.equal(h2.log.length, 2);
});

test('respects the concurrency limit and serves the higher-priority task first', async () => {
  const h = harness((step) => (step.key === 'triage' ? ok('not json') : happy()(step)), 1);
  const low = makeTask('low', 5);
  const high = makeTask('high', 1);
  h.scheduler.addTask(low, buildSteps(low, roles));
  h.scheduler.addTask(high, buildSteps(high, roles));
  await Promise.all([h.scheduler.whenFinished('low'), h.scheduler.whenFinished('high')]);

  assert.equal(h.peak(), 1);
  // 'low' starts first because it arrived alone; after that, all of 'high' goes ahead.
  const highDone = Math.max(...h.scheduler.stepsOf('high').map((s) => s.finishedAt ?? 0));
  const lowSpecStart = h.scheduler.steps.get(stepId('low', 'spec'))!.startedAt!;
  assert.ok(lowSpecStart >= highDone, 'the low-priority task waits for the high-priority one');
});

test('a gated step blocks the next ones until it is approved', async () => {
  const h = harness(happy());
  const task = makeTask('g');
  h.scheduler.addTask(task, buildSteps(task, roles, { gates: ['spec'] }));
  await sleep(60);
  const spec = h.scheduler.steps.get(stepId('g', 'spec'))!;
  assert.equal(spec.status, 'awaiting_approval');
  assert.equal(h.scheduler.steps.get(stepId('g', 'tech_design'))!.status, 'waiting');
  h.scheduler.approve(spec.id);
  assert.equal((await h.scheduler.whenFinished('g')).status, 'done');
});

test('skipping both designs does not move dev ahead: it still waits for the spec', async () => {
  const h = harness(happy(triage({ tech_design: { needed: false } })));
  const task = makeTask('k');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const dev = h.scheduler.steps.get(stepId('k', 'dev'))!;
  const seen: string[][] = [];
  h.scheduler.on('step', (s: Step) => {
    if (s.key === 'spec' && s.status === 'running') seen.push(h.scheduler.waitingOn(dev).map((d) => d.key));
  });
  assert.equal((await h.scheduler.whenFinished('k')).status, 'done');
  assert.ok(seen.length === 1 && seen[0]!.includes('spec'));
  assert.deepEqual(h.log.slice(0, 3), ['triage@haiku', 'spec@haiku', 'dev@haiku']);
});

test('with a branch, the Integrator runs last and always waits for approval', async () => {
  const h = harness(happy(triage({ docs: { needed: true } })));
  const task = makeTask('i', 3, 'agents/i');
  h.scheduler.addTask(task, buildSteps(task, roles));
  await sleep(150);
  const integration = h.scheduler.steps.get(stepId('i', 'integration'))!;
  assert.equal(integration.status, 'awaiting_approval');
  assert.equal(h.log.at(-1), 'integration@haiku');
  assert.equal(h.log.at(-2), 'docs@haiku');
  assert.match(buildPrompt(integration, task, h.scheduler), /## Test report/);
  h.scheduler.approve(integration.id);
  assert.equal((await h.scheduler.whenFinished('i')).status, 'done');
});
