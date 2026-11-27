import { expect, test } from '@playwright/test';
import { buildTelemetry } from '../src/application/telemetry.ts';
import type { ProjectSummary } from '../src/infrastructure/knowledge.ts';
import type { Step, Task, TaskKind, TaskStatus } from '../src/domain/types.ts';

// The Telemetry tab renders a month of placeholder work. The clean board has no tasks, so the test
// answers /api/telemetry itself, with a report that the real buildTelemetry() folds from made-up tasks
// and steps. The capture is saved to test-results/telemetry.png so it can be copied to
// docs/screenshots/ when the README screenshot needs refreshing.

// Tall enough to show the tiles, insights, all four charts and the task-type table; everything after the first table stays off screen.
test.use({ viewport: { width: 1280, height: 1615 }, deviceScaleFactor: 2 });

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

/** A small seeded random generator, so every run draws the same sample. */
function random(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

const TITLES = [
  'Add CSV export to the orders table', 'Fix the login redirect loop', 'Weekly sales dashboard', 'Dark mode for the settings page',
  'Pricing page copy review', 'Migrate the cron jobs to the queue', 'Plan the onboarding redesign', 'Retry failed webhook deliveries',
  'Inventory health dashboard', 'Compare hosting options for the API', 'Add search to the help center', 'Speed up the reports query',
];
const ROLES: Record<TaskKind, string[]> = {
  code: ['prioritizer', 'analyst', 'architect', 'designer', 'developer', 'tester', 'reviewer', 'documenter', 'integrator'],
  dashboard: ['prioritizer', 'analyst', 'dashboard', 'reviewer', 'publisher'],
  advisory: ['prioritizer', 'researcher', 'analyst', 'reviewer'],
  plan: ['prioritizer', 'analyst', 'architect', 'reviewer'],
};
const ERRORS = [
  'Tests failed: 3 of 128 specs in /src/orders/export.test.ts did not pass',
  'The step ran out of time after 1800 seconds',
  'Merge conflict in /src/app/routes.ts with the base branch',
];

function sample(now: number): { tasks: Task[]; steps: Step[]; projects: ProjectSummary[] } {
  const rand = random(7);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
  const tasks: Task[] = [];
  const steps: Step[] = [];

  for (let i = 0; i < 46; i++) {
    // Mostly weekdays, mostly working hours, spread over the last four weeks.
    let created = now - Math.floor(rand() * 28) * DAY_MS;
    const day = new Date(created);
    if ((day.getDay() === 0 || day.getDay() === 6) && rand() < 0.8) created -= 2 * DAY_MS;
    const start = new Date(created);
    start.setHours(9 + Math.floor(rand() * 8), Math.floor(rand() * 60), 0, 0);
    if (start.getTime() > now - 3 * 3_600_000) start.setTime(now - 3 * 3_600_000);

    const kind: TaskKind = pick(['code', 'code', 'code', 'code', 'dashboard', 'advisory', 'plan']);
    const roll = rand();
    const recent = now - start.getTime() < 6 * 3_600_000;
    const status: TaskStatus = recent ? 'active' : roll < 0.78 ? 'done' : roll < 0.9 ? 'failed' : 'cancelled';
    const id = `task-${i}`;
    const roles = ROLES[kind];
    const failAt = status === 'failed' ? 3 + Math.floor(rand() * (roles.length - 3)) : -1;

    let at = start.getTime() + 2 * MIN_MS;
    roles.forEach((role, n) => {
      const ran = status === 'active' ? n < 4 : failAt < 0 || n <= failAt;
      const minutes = role === 'developer' ? 25 + rand() * 50 : role === 'dashboard' ? 20 + rand() * 30 : 3 + rand() * 12;
      const round = (role === 'developer' || role === 'dashboard') && rand() < 0.45 ? 1 + Math.floor(rand() * 2) : 0;
      const failed = n === failAt;
      steps.push({
        id: `${id}-${role}`, taskId: id, key: role, role, title: role, dependsOn: [],
        status: !ran ? 'waiting' : failed ? 'failed' : status === 'active' && n === 3 ? 'running' : 'done',
        model: 'sonnet', initialModel: 'sonnet', effort: 'medium', modelReason: '',
        round, attempt: 0, gate: false, feedback: [], output: '', verdict: null,
        error: failed ? (role === 'tester' ? ERRORS[0]! : pick(ERRORS)) : null,
        costUsd: ran ? Math.round(minutes * (role === 'developer' ? 0.09 : 0.05) * 100) / 100 : 0,
        inputTokens: 0, outputTokens: 0, lastActivity: '',
        startedAt: ran && !(status === 'active' && n === 3) ? at : null,
        finishedAt: ran && !(status === 'active' && n === 3) ? at + minutes * MIN_MS : null,
      } as Step);
      if (ran) at += (minutes + 1) * MIN_MS;
    });

    tasks.push({
      id, title: pick(TITLES), prompt: '', repo: '', workdir: '', branch: null, baseBranch: null,
      priority: 3, status, error: null, createdAt: start.getTime(), kind,
      ...(status === 'done' && kind === 'code' ? { prUrl: 'https://example.com/pull/1' } : {}),
      ...(status === 'done' && kind === 'dashboard' ? { artifactUrl: 'https://example.com/dashboard' } : {}),
      ...(status === 'done' && (kind === 'advisory' || kind === 'plan') ? { knowledgeEntry: 'shop/plan.md' } : {}),
    });
  }

  const date = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString().slice(0, 10);
  const entries = (n: number, archived: number) =>
    Array.from({ length: n }, (_, k) => ({ date: date(2 + k * 3), archived: k < archived }));
  const projects = [
    { key: 'shop', name: 'Shop', path: null, entries: entries(5, 1) },
    { key: 'help-center', name: 'Help center', path: null, entries: entries(3, 0) },
  ] as unknown as ProjectSummary[];
  return { tasks, steps, projects };
}

test('the Telemetry tab shows a month of work', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  const data = sample(Date.now());
  await page.route('**/api/telemetry*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const period = { from: params.get('from') ?? undefined, to: params.get('to') ?? undefined };
    return route.fulfill({ json: buildTelemetry(data, period) });
  });

  await page.goto('/');
  await page.locator('#tab-telemetry').click();
  const panel = page.locator('#telemetry');
  await expect(panel.locator('.usage-tiles')).toBeVisible();
  await expect(panel.getByText('Common failure reasons')).toBeVisible();

  await expect(panel.getByText('When agents are busy')).toBeVisible();

  await page.screenshot({ path: testInfo.outputPath('telemetry.png') });
  expect(errors).toEqual([]);
});
