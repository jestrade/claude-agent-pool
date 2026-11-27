import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BigQuerySource, billingConfigFromEnv, type RunBq } from '../src/integrations/billing/bigquery.ts';
import type { BillingSource } from '../src/integrations/billing/source.ts';
import type { AppContext } from '../src/interfaces/http/context.ts';
import type { Route } from '../src/interfaces/http/http.ts';
import { billingRoutes } from '../src/interfaces/http/routes/billing.ts';

const TABLE = 'my-app-123456.firebase_billing.gcp_billing_export_v1_AAAAAA_BBBBBB_CCCCCC';
const NOW = new Date('2026-11-25T12:00:00Z');

/** What `bq query --format=json` prints: every value comes back as a string. */
const ROWS = JSON.stringify([
  { project_id: 'my-app-123456', month: '2026-10', currency: 'USD', cost: '1.5' },
  { project_id: 'my-app-123456', month: '2026-11', currency: 'USD', cost: '2.25' },
  { project_id: 'a-other-app', month: '2026-11', currency: 'USD', cost: '10' },
  { project_id: null, month: '2026-11', currency: 'USD', cost: '0.5' },
]);

function fakeBq(stdout = ROWS) {
  const calls: string[][] = [];
  const run: RunBq = async (args) => {
    calls.push(args);
    return stdout;
  };
  return { calls, run };
}

const TABLE_B = 'a-other-app.firebase_billing.gcp_billing_export_v1_DDDDDD_EEEEEE_FFFFFF';

test('billing is off until BILLING_TABLES (or BILLING_TABLE) is set', () => {
  assert.equal(billingConfigFromEnv({}), null);
  assert.equal(billingConfigFromEnv({ BILLING_TABLES: '  ' }), null);
  assert.equal(billingConfigFromEnv({ BILLING_TABLE: '  ', BILLING_TABLES: ' , ' }), null);
});

test('the config reads the tables and the dataset location', () => {
  assert.deepEqual(billingConfigFromEnv({ BILLING_TABLES: TABLE }), { tables: [TABLE], location: 'US' });
  assert.deepEqual(billingConfigFromEnv({ BILLING_TABLES: TABLE, BILLING_LOCATION: 'southamerica-east1' }), {
    tables: [TABLE],
    location: 'southamerica-east1',
  });
});

test('several tables are separated by commas; spaces, empty entries and repeats are ignored', () => {
  assert.deepEqual(billingConfigFromEnv({ BILLING_TABLES: ` ${TABLE} , ${TABLE_B},, ${TABLE}` })?.tables, [TABLE, TABLE_B]);
});

test('BILLING_TABLE still works for a single table, and BILLING_TABLES wins when both are set', () => {
  assert.deepEqual(billingConfigFromEnv({ BILLING_TABLE: TABLE })?.tables, [TABLE]);
  assert.deepEqual(billingConfigFromEnv({ BILLING_TABLE: TABLE, BILLING_TABLES: TABLE_B })?.tables, [TABLE_B]);
});

test('a table name that is not project.dataset.table is refused before it reaches SQL', () => {
  for (const table of ['no-dots', 'a.b', 'a.b.c.d', 'p.d.t`; DROP TABLE x; --', 'p.d.t t2']) {
    assert.throws(() => billingConfigFromEnv({ BILLING_TABLES: table }), /BILLING_TABLES/, table);
    assert.throws(() => billingConfigFromEnv({ BILLING_TABLES: `${TABLE},${table}` }), /BILLING_TABLES/, table);
  }
});

test('the query runs in the dataset location, from the first day of the oldest month', async () => {
  const { calls, run } = fakeBq();
  await new BigQuerySource({ tables: [TABLE], location: 'southamerica-east1' }, run).costs(6, NOW);
  assert.equal(calls.length, 1);
  const args = calls[0]!;
  assert.ok(args.includes('--location=southamerica-east1'));
  assert.ok(args.includes('--project_id=my-app-123456'), 'the job runs in the table project');
  assert.ok(args.includes('--parameter=since:DATE:2026-06-01'), 'six months back from November is June');
  assert.ok(args.includes('--nouse_legacy_sql'));
  assert.match(args.at(-1)!, new RegExp(`FROM \`${TABLE}\``));
});

test('one month means the current month only', async () => {
  const { calls, run } = fakeBq();
  await new BigQuerySource({ tables: [TABLE], location: 'US' }, run).costs(1, NOW);
  assert.ok(calls[0]!.includes('--parameter=since:DATE:2026-11-01'));
});

test('costs are grouped by project, biggest first, with numbers instead of strings', async () => {
  const { run } = fakeBq();
  const projects = await new BigQuerySource({ tables: [TABLE], location: 'US' }, run).costs(6, NOW);
  assert.deepEqual(projects.map((p) => [p.projectId, p.total]), [
    ['a-other-app', 10],
    ['my-app-123456', 3.75],
    ['(no project)', 0.5],
  ]);
  const casa = projects.find((p) => p.projectId === 'my-app-123456')!;
  assert.equal(casa.currency, 'USD');
  assert.deepEqual(casa.months, [
    { month: '2026-10', cost: 1.5 },
    { month: '2026-11', cost: 2.25 },
  ]);
});

test('the same project in two currencies stays as two entries', async () => {
  const { run } = fakeBq(
    JSON.stringify([
      { project_id: 'p', month: '2026-11', currency: 'USD', cost: '1' },
      { project_id: 'p', month: '2026-11', currency: 'COP', cost: '4000' },
    ]),
  );
  const projects = await new BigQuerySource({ tables: [TABLE], location: 'US' }, run).costs(1, NOW);
  assert.deepEqual(projects.map((p) => [p.projectId, p.currency, p.total]), [
    ['p', 'COP', 4000],
    ['p', 'USD', 1],
  ]);
});

test('an export with no rows yet gives an empty list', async () => {
  const { run } = fakeBq('');
  assert.deepEqual(await new BigQuerySource({ tables: [TABLE], location: 'US' }, run).costs(6, NOW), []);
  const none = fakeBq('[]');
  assert.deepEqual(await new BigQuerySource({ tables: [TABLE], location: 'US' }, none.run).costs(6, NOW), []);
});

test('output that is not the expected JSON is an error, not an empty report', async () => {
  const { run } = fakeBq('BigQuery error in query operation: Not found: Table');
  await assert.rejects(new BigQuerySource({ tables: [TABLE], location: 'US' }, run).costs(6, NOW), /bq/);
});

test('each table gets its own query, run in that table project, and the results are merged', async () => {
  const calls: string[][] = [];
  const run: RunBq = async (args) => {
    calls.push(args);
    return args.at(-1)!.includes(TABLE_B)
      ? JSON.stringify([
          { project_id: 'a-other-app', month: '2026-11', currency: 'USD', cost: '10' },
          { project_id: 'my-app-123456', month: '2026-11', currency: 'USD', cost: '1' },
        ])
      : ROWS;
  };
  const projects = await new BigQuerySource({ tables: [TABLE, TABLE_B], location: 'US' }, run).costs(6, NOW);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.find((a) => a.startsWith('--project_id='))).sort(), [
    '--project_id=a-other-app',
    '--project_id=my-app-123456',
  ]);
  // a-other-app: 10 from the first table's rows + 10 from the second; my-app-123456: 3.75 + 1 in the same month as 2.25.
  const byId = Object.fromEntries(projects.map((p) => [p.projectId, p]));
  assert.equal(byId['a-other-app']!.total, 20);
  assert.deepEqual(byId['a-other-app']!.months, [{ month: '2026-11', cost: 20 }], 'the same month is one entry, not two');
  assert.equal(byId['my-app-123456']!.total, 4.75);
  assert.deepEqual(byId['my-app-123456']!.months, [
    { month: '2026-10', cost: 1.5 },
    { month: '2026-11', cost: 3.25 },
  ]);
  assert.deepEqual(projects.map((p) => p.projectId), ['a-other-app', 'my-app-123456', '(no project)']);
});

test('a table that fails makes the whole report fail, and the error names the table', async () => {
  const run: RunBq = async (args) => {
    if (args.at(-1)!.includes(TABLE_B)) throw new Error('bq failed: Not found: Table');
    return ROWS;
  };
  await assert.rejects(new BigQuerySource({ tables: [TABLE, TABLE_B], location: 'US' }, run).costs(6, NOW), (err: Error) => {
    assert.match(err.message, new RegExp(TABLE_B));
    assert.match(err.message, /Not found/);
    return true;
  });
});

function route(source: BillingSource | null): Route {
  const ctx = { billing: source } as unknown as AppContext;
  return billingRoutes(ctx).find((r) => r.method === 'GET' && r.path === '/api/billing')!;
}

async function call(r: Route, url = '/api/billing') {
  let status = 0;
  let body = '';
  const res = {
    writeHead: (s: number) => { status = s; },
    end: (b: string) => { body = b; },
  };
  await r.handle({ req: { url } as never, res: res as never, match: null, body: undefined });
  return { status, json: JSON.parse(body) };
}

test('the route says billing is not configured when there is no source', async () => {
  const { status, json } = await call(route(null));
  assert.equal(status, 200);
  assert.deepEqual(json, { configured: false, projects: [] });
});

test('the route returns the costs for the months asked, default six', async () => {
  const asked: number[] = [];
  const source: BillingSource = {
    async costs(months) {
      asked.push(months);
      return [{ projectId: 'p', currency: 'USD', total: 1, months: [{ month: '2026-11', cost: 1 }] }];
    },
  };
  const r = route(source);
  assert.equal((await call(r)).json.projects[0].projectId, 'p');
  assert.equal((await call(r, '/api/billing?months=3')).status, 200);
  assert.deepEqual(asked, [6, 3]);
});

test('the months asked are limited to 1..24', async () => {
  const asked: number[] = [];
  const source: BillingSource = { async costs(months) { asked.push(months); return []; } };
  const r = route(source);
  for (const q of ['0', '-4', '99', 'abc', '']) await call(r, `/api/billing?months=${q}`);
  assert.deepEqual(asked, [1, 1, 24, 6, 6]);
});

test('a failing source gives a 502 with the reason, not a crash', async () => {
  const source: BillingSource = { async costs() { throw new Error('bq: permission denied'); } };
  const { status, json } = await call(route(source));
  assert.equal(status, 502);
  assert.equal(json.configured, true);
  assert.match(json.error, /permission denied/);
});
