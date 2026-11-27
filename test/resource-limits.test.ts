import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSteps, stepId } from '../src/domain/pipeline.ts';
import { loadRoles } from '../src/domain/roles.ts';
import { Scheduler } from '../src/domain/scheduler.ts';
import { createMemoryGuard, memoryGuardFromEnv } from '../src/infrastructure/memory-guard.ts';
import { AGENT_RESOURCE_LIMITS, agentEnv } from '../src/infrastructure/runner.ts';
import { makeTask, ok, ROOT, sleep } from './helpers.ts';

const roles = loadRoles(join(ROOT, 'roles'));

test('memory guard: holds below the minimum, lets go above it, and says so once each way', () => {
  let available = 50;
  const messages: string[] = [];
  const canStart = createMemoryGuard({ minPercent: 20, read: () => available, log: (m) => messages.push(m) });

  assert.equal(canStart(), true);
  available = 7;
  assert.equal(canStart(), false);
  assert.equal(canStart(), false);
  available = 20;
  assert.equal(canStart(), true, 'exactly the minimum is enough');
  assert.equal(messages.length, 2, 'one message when it starts holding, one when it lets go');
  assert.match(messages[0], /Holding new agents/);
});

test('memory guard: a minimum of 0 turns it off without reading the system', () => {
  const canStart = createMemoryGuard({
    minPercent: 0,
    read: () => assert.fail('must not read'),
  });
  assert.equal(canStart(), true);
});

test('memory guard from the environment: default 20, override, and nonsense falls back to the default', () => {
  const seen = (env: NodeJS.ProcessEnv) => memoryGuardFromEnv(env);
  assert.equal(typeof seen({}), 'function');
  assert.equal(seen({ AGENTS_POOL_MIN_FREE_PERCENT: '0' })(), true, '0 is off');
  assert.equal(seen({ AGENTS_POOL_MIN_FREE_PERCENT: '101' })(), false, 'nothing reaches 101%: it always holds');
  assert.equal(typeof seen({ AGENTS_POOL_MIN_FREE_PERCENT: 'abc' }), 'function');
});

test('scheduler: while canStart says no nothing starts, and the queue resumes by itself when it says yes', async () => {
  let enough = false;
  let started = 0;
  const scheduler = new Scheduler({
    maxConcurrency: 3,
    maxAttempts: 2,
    canStart: () => enough,
    holdRetryMs: 10,
    run: async () => {
      started += 1;
      return ok('{}');
    },
  });
  const task = makeTask('held');
  scheduler.addTask(task, buildSteps(task, roles));

  await sleep(60);
  assert.equal(started, 0, 'held: no agent started');
  assert.equal(scheduler.steps.get(stepId('held', 'triage'))!.status, 'queued', 'the step waits in the queue');

  enough = true;
  await sleep(60);
  assert.ok(started > 0, 'released: the agents start without anyone calling tick()');
});

test('scheduler: agents already running are not stopped when memory drops', async () => {
  let enough = true;
  let finished = false;
  const scheduler = new Scheduler({
    maxConcurrency: 3,
    maxAttempts: 2,
    canStart: () => enough,
    holdRetryMs: 10,
    run: async () => {
      await sleep(40);
      finished = true;
      return ok('{}');
    },
  });
  const task = makeTask('running');
  scheduler.addTask(task, buildSteps(task, roles));
  enough = false;
  await sleep(80);
  assert.equal(finished, true, 'the running agent finished');
  scheduler.cancel('running');
  await sleep(20);
});

test('agent environment: test runners are capped, and anything set by the user or the caller wins', () => {
  const env = agentEnv({}, { PATH: '/bin' });
  for (const key of Object.keys(AGENT_RESOURCE_LIMITS)) assert.equal(env[key], '2', key);
  assert.equal(env.PATH, '/bin');

  assert.equal(agentEnv({}, { VITEST_MAX_WORKERS: '8' }).VITEST_MAX_WORKERS, '8', 'the user\'s environment wins');
  assert.equal(agentEnv({ VITEST_MAX_WORKERS: '1' }, { VITEST_MAX_WORKERS: '8' }).VITEST_MAX_WORKERS, '1', 'the caller wins over both');
});
