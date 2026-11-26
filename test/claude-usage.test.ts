import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildReport, projectName, type SessionUsage, type UsageSource } from '../src/integrations/claude-usage/source.ts';
import { TranscriptUsageSource } from '../src/integrations/claude-usage/transcripts.ts';
import type { AppContext } from '../src/interfaces/http/context.ts';
import type { Route } from '../src/interfaces/http/http.ts';
import { claudeUsageRoutes } from '../src/interfaces/http/routes/claude-usage.ts';

const u = (cost: number, o = 10) => ({ inputTokens: 1, outputTokens: o, cacheReadTokens: 100, cacheWriteTokens: 5, cost });
const session = (id: string, cwd: string, startedAt: number, models: SessionUsage['models']): SessionUsage => ({
  sessionId: id, cwd, startedAt, cost: Object.values(models).reduce((n, m) => n + m.cost, 0), models,
});
const T = new Date(2026, 10, 20, 12).getTime();

test('the report adds up by model and by project', () => {
  const r = buildReport([
    session('a', '/x/app', T, { 'claude-opus-5-5': u(4), 'claude-haiku-5-5': u(1) }),
    session('b', '/x/app', T + 1000, { 'claude-opus-5-5': u(2) }),
    session('c', '/x/other', T + 2000, { 'claude-sonnet-5-5': u(3) }),
  ], 2);
  assert.equal(r.totals.cost, 10);
  assert.equal(r.totals.sessions, 3);
  assert.deepEqual(r.byModel.map((m) => [m.model, m.cost, m.sessions]), [['claude-opus-5-5', 6, 2], ['claude-sonnet-5-5', 3, 1], ['claude-haiku-5-5', 1, 1]]);
  assert.deepEqual(r.byProject.map((p) => [p.project, p.cost, p.sessions]), [['app', 7, 2], ['other', 3, 1]]);
  assert.equal(r.byProject[0]!.models['claude-opus-5-5']!.cost, 6);
  assert.equal(r.byDay.length, 1);
  assert.equal(r.byDay[0]!.cost, 10);
  assert.deepEqual(r.byDay[0]!.models, { 'claude-opus-5-5': 6, 'claude-haiku-5-5': 1, 'claude-sonnet-5-5': 3 });
  assert.equal(r.topSessions[0]!.sessionId, 'a');
  assert.equal(r.skipped, 2);
});

test('an empty period gives zero totals, not an error', () => {
  const r = buildReport([]);
  assert.equal(r.totals.cost, 0);
  assert.deepEqual(r.byModel, []);
  assert.deepEqual(r.byDay, []);
});

test('agent-pool worktrees fold into one project', () => {
  assert.equal(projectName('/Users/Shared/agent-pool/worktrees/tmw123').name, 'agent-pool (worktrees)');
  assert.equal(projectName('/Users/me/local-apps/my-app').name, 'my-app');
});

const line = (o: object) => JSON.stringify(o) + '\n';

test('the transcript source reads the cwd and the last cost-state, skips files without one, and ignores old sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-'));
  await mkdir(join(dir, 'p1'));
  const state = (cost: number, start: number) => ({
    type: 'cost-state', totalCostUSD: cost, startTime: start,
    modelUsage: { 'claude-opus-5-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUSD: cost } },
  });
  await writeFile(join(dir, 'p1', 's1.jsonl'),
    line({ type: 'user' }) + line({ type: 'assistant', cwd: '/x/app' }) + line(state(1, T)) + line(state(2.5, T)) + '{"type":"cost-state","tot');
  await writeFile(join(dir, 'p1', 'nocost.jsonl'), line({ type: 'user', cwd: '/x/app' }));
  await writeFile(join(dir, 'p1', 'old.jsonl'), line({ cwd: '/x/old' }) + line(state(9, 1000)));
  await writeFile(join(dir, 'p1', 'notes.txt'), 'ignored');

  const source = new TranscriptUsageSource(dir);
  const { sessions, skipped } = await source.sessions(T - 1);
  assert.equal(skipped, 1);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.cwd, '/x/app');
  assert.equal(sessions[0]!.cost, 2.5);
  assert.deepEqual(sessions[0]!.models['claude-opus-5-5'], { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, cost: 2.5 });
  assert.equal((await source.sessions(0)).sessions.length, 2);
});

test('a missing transcripts folder is an empty result', async () => {
  assert.deepEqual(await new TranscriptUsageSource('/no/such/dir').sessions(0), { sessions: [], skipped: 0 });
});

function route(source: UsageSource, now = () => T): Route {
  return claudeUsageRoutes({ claudeUsage: source } as unknown as AppContext, now)[0]!;
}

async function call(r: Route, url = '/api/claude-usage') {
  let status = 0;
  let body = '';
  const res = { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } };
  await r.handle({ req: { url } as never, res: res as never, match: null, body: undefined });
  return { status, json: JSON.parse(body) };
}

test('the route defaults to 30 days, clamps the value and treats 0 as everything', async () => {
  const asked: number[] = [];
  const r = route({ async sessions(since) { asked.push(since); return { sessions: [], skipped: 0 }; } });
  const DAY = 86_400_000;
  for (const q of ['', '?days=7', '?days=abc', '?days=-5', '?days=0']) await call(r, `/api/claude-usage${q}`);
  assert.deepEqual(asked, [T - 30 * DAY, T - 7 * DAY, T - 30 * DAY, 0, 0]);
});

test('the route returns the report, and a failing source gives a 502', async () => {
  const ok = await call(route({ async sessions() { return { sessions: [session('a', '/x/app', T, { m: u(2) })], skipped: 0 }; } }));
  assert.equal(ok.status, 200);
  assert.equal(ok.json.totals.cost, 2);
  const bad = await call(route({ async sessions() { throw new Error('disk gone'); } }));
  assert.equal(bad.status, 502);
  assert.match(bad.json.error, /disk gone/);
});
