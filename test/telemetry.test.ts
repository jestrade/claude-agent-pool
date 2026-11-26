import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTelemetry, normalizeReason } from '../src/application/telemetry.ts';
import type { Step, Task } from '../src/domain/types.ts';

const at = (d: number, h = 12, m = 0) => new Date(2026, 10, d, h, m).getTime();
const task = (id: string, status: Task['status'], createdAt: number, extra: Partial<Task> = {}): Task =>
  ({ id, title: id, prompt: '', repo: '', workdir: '', branch: null, baseBranch: null, priority: 3, status, error: null, createdAt, ...extra });
const step = (taskId: string, role: string, status: Step['status'], extra: Partial<Step> = {}): Step => ({
  id: `${taskId}-${role}`, taskId, key: role, role, title: role, dependsOn: [], status, model: 'haiku', initialModel: 'haiku', effort: 'low',
  modelReason: '', round: 0, attempt: 0, gate: false, feedback: [], output: '', verdict: null, error: null, costUsd: 0, inputTokens: 0,
  outputTokens: 0, lastActivity: '', startedAt: null, finishedAt: null, ...extra,
});

test('reasons that differ only in numbers, ids or paths are grouped', () => {
  assert.equal(normalizeReason('Command failed with exit code 128 in /Users/a/b/c'), normalizeReason('Command failed with exit code 1 in /tmp/x/y'));
  assert.equal(normalizeReason(''), 'Unknown error');
});

test('counts, rates and failure reasons', () => {
  const tasks = [
    task('a', 'done', at(20), { prUrl: 'https://x/pr/1' }),
    task('b', 'done', at(20), { kind: 'advisory', knowledgeEntry: 'p/f.md' }),
    task('c', 'failed', at(21), { kind: 'dashboard' }),
    task('d', 'failed', at(21)),
    task('e', 'active', at(22)),
    task('old', 'failed', at(1)),
  ];
  const steps = [
    step('c', 'developer', 'failed', { error: 'Timed out after 600 seconds' }),
    step('d', 'developer', 'failed', { error: 'Timed out after 900 seconds' }),
    step('a', 'developer', 'done', { costUsd: 1, round: 2 }),
  ];
  const r = buildTelemetry({ tasks, steps, projects: [] }, { from: '2026-11-10' });
  assert.equal(r.totals.tasks, 5);
  assert.equal(r.totals.completedRate, 0.4);
  assert.equal(r.totals.failedRate, 0.4);
  assert.equal(r.totals.successRate, 0.5);
  assert.equal(r.totals.reworkRounds, 2);
  assert.equal(r.failureReasons.length, 1);
  assert.equal(r.failureReasons[0]!.count, 2);
  assert.deepEqual(r.failureReasons[0]!.roles, ['developer']);
  assert.equal(r.deliverables.pullRequests, 1);
  assert.equal(r.deliverables.documents, 1);
  assert.deepEqual(r.byKind.map((k) => [k.kind, k.tasks]), [['code', 3], ['dashboard', 1], ['advisory', 1]]);
});

test('the period includes both end days', () => {
  const tasks = [task('a', 'done', at(10, 0, 5)), task('b', 'done', at(12, 23, 55)), task('c', 'done', at(13, 0, 5))];
  assert.equal(buildTelemetry({ tasks, steps: [], projects: [] }, { from: '2026-11-10', to: '2026-11-12' }).totals.tasks, 2);
  assert.equal(buildTelemetry({ tasks, steps: [], projects: [] }).totals.tasks, 3);
});

test('working time is split over the hours and weekdays it spans', () => {
  // 2026-11-20 is a Friday (index 4).
  const tasks = [task('a', 'done', at(20, 9))];
  const steps = [step('a', 'developer', 'done', { startedAt: at(20, 10, 30), finishedAt: at(20, 11, 15) })];
  const r = buildTelemetry({ tasks, steps, projects: [] });
  assert.equal(r.occupancy.grid[4]![10], 30);
  assert.equal(r.occupancy.grid[4]![11], 15);
  assert.equal(r.occupancy.busiestDay, 4);
  assert.equal(r.occupancy.busiestHour, 10);
  assert.equal(r.totals.workMs, 45 * 60_000);
});

test('an empty period gives zeros and no insights', () => {
  const r = buildTelemetry({ tasks: [], steps: [], projects: [] });
  assert.equal(r.totals.tasks, 0);
  assert.equal(r.totals.completedRate, 0);
  assert.deepEqual(r.insights, []);
  assert.equal(r.occupancy.busiestDay, null);
});

test('the insights point at the dominant failure', () => {
  const tasks = Array.from({ length: 6 }, (_, i) => task(`t${i}`, i < 4 ? 'failed' : 'done', at(20)));
  const steps = tasks.slice(0, 4).map((t) => step(t.id, 'tester', 'failed', { error: `Timed out after ${t.id.length}0 seconds` }));
  const r = buildTelemetry({ tasks, steps, projects: [] });
  assert.ok(r.insights.some((i) => i.includes('Timed out')), r.insights.join('|'));
  assert.ok(r.insights.some((i) => i.includes('failed')));
});

test('knowledge documents are counted by project and period', () => {
  const entry = (date: string, archived = false) => ({ file: `${date}-x.md`, kind: 'advisory' as const, archived, date, taskId: 'x', title: 't', goals: [], decisions: [] });
  const projects = [{ key: 'k', name: 'app', path: null, entries: [entry('2026-11-20'), entry('2026-11-21', true), entry('2026-10-01')] }];
  const r = buildTelemetry({ tasks: [], steps: [], projects }, { from: '2026-11-01' });
  assert.deepEqual(r.deliverables.knowledge, [{ project: 'app', documents: 2, archived: 1 }]);
  assert.equal(r.deliverables.knowledgeTotal, 2);
});
