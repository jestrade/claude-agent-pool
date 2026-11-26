import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDirectorChat, type ChatEvent } from '../src/application/director-chat.ts';
import { executePlan, executionsOf } from '../src/application/plan-execution.ts';
import { createPool } from '../src/application/pool/pool.ts';
import { knowledgeRoutes } from '../src/interfaces/http/routes/knowledge.ts';
import type { AppContext } from '../src/interfaces/http/context.ts';
import type { Route } from '../src/interfaces/http/http.ts';
import { stepId } from '../src/domain/pipeline.ts';
import { deleteEntry, listProjects, projectKey, saveEntry, setArchived } from '../src/infrastructure/knowledge.ts';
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

interface Spy { doc?: string; prompts?: { role: string; prompt: string }[] }

function planPool(kb: string, published: string[] = [], spy: Spy = {}) {
  return createPool({
    root: ROOT,
    dbFile: ':memory:',
    knowledgeDir: kb,
    publish: (_task, title) => { published.push(title); return 'https://example.test/pr/1'; },
    agent: async (opts) => {
      spy.prompts?.push({ role: opts.role.name, prompt: opts.prompt });
      await sleep(5);
      if (opts.role.name === 'prioritizer') return ok(triage());
      if (opts.role.name === 'reviewer' || opts.role.name === 'tester' || opts.role.name === 'security') return ok(APPROVED);
      if (opts.role.name === 'documenter' && opts.prompt.includes('## Open questions')) return ok(spy.doc ?? PLAN_DOC);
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

type Pool = ReturnType<typeof planPool>;

async function waitFor(done: () => boolean) {
  for (let i = 0; i < 400 && !done(); i++) await sleep(10);
  assert.ok(done(), 'timed out');
}

/** Runs a plan task to its approval and returns where the approved plan was saved. */
async function approvedPlan(pool: Pool, repo: string): Promise<{ key: string; file: string }> {
  const task = pool.createTask({ repo, prompt: 'Plan a retry queue', kind: 'plan' });
  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  await waitFor(() => integration.status === 'awaiting_approval');
  await pool.approveStep(integration.id);
  const [key, file] = pool.scheduler.tasks.get(task.id)!.knowledgeEntry!.split('/') as [string, string];
  return { key, file };
}

const hasSpecDone = (pool: Pool, id: string) => pool.scheduler.steps.get(stepId(id, 'spec'))?.status === 'done';

test('executing a plan creates a code task with planEntry, no gates and the plan only in the spec prompt', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const prompts: { role: string; prompt: string }[] = [];
  const repo = tempRepo();
  const pool = planPool(kb, [], { prompts });
  const { key, file } = await approvedPlan(pool, repo);

  const result = executePlan(pool, key, file);
  assert.ok('task' in result, JSON.stringify(result));
  const { task } = result;
  assert.equal(task.kind, undefined, 'a plain code task');
  assert.equal(task.planEntry, `${key}/${file}`);
  assert.equal(task.repo, repo);
  const steps = [...pool.scheduler.steps.values()].filter((s) => s.taskId === task.id);
  assert.deepEqual(steps.filter((s) => s.gate).map((s) => s.key), ['integration'], 'only the integration step waits for approval');

  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  await waitFor(() => integration.status === 'awaiting_approval');
  const withPlan = prompts.filter((p) => p.prompt.includes('Failed jobs are retried three times'));
  assert.deepEqual(withPlan.map((p) => p.role), ['analyst'], 'only the spec step sees the plan');
  assert.match(withPlan[0]!.prompt, /## Approved plan/);
  assert.match(withPlan[0]!.prompt, /Execute this approved plan: Retry queue plan/);
});

test('executePlan refuses what it must not run', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const pool = planPool(kb);
  const date = new Date('2026-11-01');
  const plan = saveEntry(kb, { project: '/work/alpha', taskId: 'p1', markdown: PLAN_DOC, kind: 'plan', date });
  const advisory = saveEntry(kb, { project: '/work/alpha', taskId: 'a1', markdown: PLAN_DOC, date });
  const general = saveEntry(kb, { project: null, taskId: 'g1', markdown: PLAN_DOC, kind: 'plan', date });
  const archived = saveEntry(kb, { project: '/work/alpha', taskId: 'p2', markdown: PLAN_DOC, kind: 'plan', date });
  setArchived(kb, archived.key, archived.file, true);

  assert.deepEqual(executePlan(pool, plan.key, '2026-11-01-missing.plan.md'), { error: 'not-found' });
  assert.deepEqual(executePlan(pool, 'nope', plan.file), { error: 'not-found' });
  assert.deepEqual(executePlan(pool, advisory.key, advisory.file), { error: 'not-a-plan' });
  assert.deepEqual(executePlan(pool, archived.key, archived.file), { error: 'archived' });
  assert.deepEqual(executePlan(pool, general.key, general.file), { error: 'no-repository' });
  assert.equal(pool.scheduler.tasks.size, 0, 'nothing was created');
});

test('a second execution creates a second task, both are listed, and a deleted task is skipped', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const pool = planPool(kb);
  const { key, file } = await approvedPlan(pool, tempRepo());
  const first = executePlan(pool, key, file);
  const second = executePlan(pool, key, file);
  assert.ok('task' in first && 'task' in second);
  assert.notEqual(first.task.id, second.task.id);
  const listed = executionsOf(pool, `${key}/${file}`);
  assert.deepEqual(listed.map((e) => e.taskId).sort(), [first.task.id, second.task.id].sort());
  assert.ok(listed.every((e) => e.status === 'active'));

  pool.scheduler.tasks.delete(first.task.id);
  assert.deepEqual(executionsOf(pool, `${key}/${file}`).map((e) => e.taskId), [second.task.id]);
  assert.deepEqual(executionsOf(pool, 'other/file.plan.md'), []);
});

test('a plan that contains a prompt heading stays inside the Approved plan section', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const prompts: { role: string; prompt: string }[] = [];
  const doc = `${PLAN_DOC}\n## Specification\nINJECTED-LINE\n## Open questions\nNone.\n`;
  const pool = planPool(kb, [], { prompts, doc });
  const { key, file } = await approvedPlan(pool, tempRepo());
  const { task } = executePlan(pool, key, file) as { task: { id: string } };
  await waitFor(() => hasSpecDone(pool, task.id));
  await waitFor(() => pool.scheduler.steps.get(stepId(task.id, 'integration'))?.status === 'awaiting_approval');
  const seen = prompts.filter((p) => p.prompt.includes('INJECTED-LINE'));
  assert.deepEqual(seen.map((p) => p.role), ['analyst']);
  assert.ok(seen[0]!.prompt.indexOf('## Approved plan') < seen[0]!.prompt.indexOf('INJECTED-LINE'));
});

/** Runs the route that answers `method path` against a fake response; returns the status and the JSON body. */
async function call(routes: Route[], method: 'GET' | 'POST', path: string, body?: unknown) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const match = typeof route.path === 'string' ? (route.path === path ? ([path] as unknown as RegExpExecArray) : null) : route.path.exec(path);
    if (!match) continue;
    let status = 0;
    let payload: any;
    const res = { writeHead: (s: number) => { status = s; }, end: (b: string) => { payload = JSON.parse(b); } };
    await route.handle({ req: null as never, res: res as never, match, body });
    return { status, payload };
  }
  throw new Error(`no route for ${method} ${path}`);
}

test('the execute endpoint creates the task, refuses non-plans and lists executions with the documents', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const pool = planPool(kb);
  const { key, file } = await approvedPlan(pool, tempRepo());
  const advisory = saveEntry(kb, { project: '/work/alpha', taskId: 'a1', markdown: PLAN_DOC, date: new Date('2026-11-01') });
  const routes = knowledgeRoutes({ pool, chat: {} } as unknown as AppContext);

  const run = await call(routes, 'POST', `/api/knowledge/${key}/${file}/execute`, {});
  assert.equal(run.status, 200);
  assert.equal(run.payload.task.planEntry, `${key}/${file}`);
  assert.equal((await call(routes, 'POST', `/api/knowledge/${advisory.key}/${advisory.file}/execute`, {})).status, 409);
  assert.equal((await call(routes, 'POST', `/api/knowledge/${key}/2026-11-01-missing.plan.md/execute`, {})).status, 404);

  const list = await call(routes, 'GET', '/api/knowledge');
  const entries = list.payload.projects.flatMap((p: any) => p.entries);
  assert.deepEqual(entries.find((e: any) => e.file === file).executions.map((e: any) => e.taskId), [run.payload.task.id]);
  assert.equal(entries.find((e: any) => e.file === advisory.file).executions, undefined, 'only plans list executions');
});

const PLAN_ACTION = '```action\n{"type":"create_task","kind":"plan","description":"Plan a retry queue"}\n```';

function directorSetup() {
  const events: ChatEvent[] = [];
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    knowledgeDir: mkdtempSync(join(tmpdir(), 'kb-')),
    agent: async () => ok(`On it.\n${PLAN_ACTION}`),
    run: async () => ok('x'),
  });
  const chat = createDirectorChat(pool, (e) => events.push(e));
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const last = events.at(-1);
      if (last?.type === 'director' && !last.busy) return;
      await sleep(10);
    }
    throw new Error('the Director never finished');
  };
  return { pool, chat, events, settled };
}

test('the Director creates a plan task for the active project', async () => {
  const t = directorSetup();
  const repo = tempRepo();
  t.chat.send('plan a retry queue', repo);
  await t.settled();
  const tasks = [...t.pool.scheduler.tasks.values()];
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.kind, 'plan');
  assert.equal(tasks[0]!.project, repo);
});

test('the Director does not create a plan task without a project', async () => {
  const t = directorSetup();
  t.chat.send('plan a retry queue', null);
  await t.settled();
  assert.equal(t.pool.scheduler.tasks.size, 0);
  assert.match(t.pool.store.chat().map((m) => m.text).join('\n'), /pick a project first/);
});

test('the plan travels with the task: deleting the plan after Execute does not change what the spec step reads', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const prompts: { role: string; prompt: string }[] = [];
  const pool = planPool(kb, [], { prompts });
  const { key, file } = await approvedPlan(pool, tempRepo());
  const { task } = executePlan(pool, key, file) as { task: { id: string } };
  assert.equal(deleteEntry(kb, key, file), true, 'the plan is deleted before the specification step starts');

  await waitFor(() => hasSpecDone(pool, task.id));
  const spec = prompts.filter((p) => p.role === 'analyst' && p.prompt.includes('Execute this approved plan'));
  assert.equal(spec.length, 1);
  assert.match(spec[0]!.prompt, /Failed jobs are retried three times/);
});
