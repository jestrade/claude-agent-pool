import { execFile } from 'node:child_process';
import type { BillingSource, MonthlyCost, ProjectCost } from './source.ts';

/** Where the billing exports live. Both come from the environment. */
export interface BigQueryConfig {
  /** The export tables as project.dataset.table, one per billing account. */
  tables: string[];
  /** The region of the export datasets; a query must run where the data is. */
  location: string;
}

/** Runs `bq` with these arguments and returns what it printed. Replaced in tests. */
export type RunBq = (args: string[]) => Promise<string>;

const TABLE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/;
const NO_PROJECT = '(no project)';

/**
 * Billing is off unless BILLING_TABLES (comma-separated) or, for one table, BILLING_TABLE is set.
 * A malformed table is an error: it is pasted into SQL.
 */
export function billingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BigQueryConfig | null {
  const tables = [...new Set((env.BILLING_TABLES ?? env.BILLING_TABLE ?? '').split(',').map((t) => t.trim()).filter(Boolean))];
  if (!tables.length) return null;
  const bad = tables.find((t) => !TABLE.test(t));
  if (bad) throw new Error(`BILLING_TABLES must be project.dataset.table, comma-separated: "${bad}" is not`);
  return { tables, location: env.BILLING_LOCATION?.trim() || 'US' };
}

/** The `bq` CLI, signed in with `gcloud auth login`. No shell: the arguments are passed as they are. */
export const runBq: RunBq = (args) =>
  new Promise((resolve, reject) => {
    execFile('bq', args, { maxBuffer: 10_000_000, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`bq failed: ${(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
      else resolve(stdout);
    });
  });

/** Net cost: what was charged plus the credits (which are negative). */
const SQL = (table: string) => `
SELECT
  project.id AS project_id,
  FORMAT_DATE('%Y-%m', DATE(usage_start_time)) AS month,
  currency,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost
FROM \`${table}\`
WHERE usage_start_time >= TIMESTAMP(@since)
GROUP BY project_id, month, currency
ORDER BY month`;

interface Row { project_id: string | null; month: string; currency: string; cost: string | number }

/** Reads the Cloud Billing export that Google writes to BigQuery. */
export class BigQuerySource implements BillingSource {
  private readonly config: BigQueryConfig;
  private readonly run: RunBq;

  constructor(config: BigQueryConfig, run: RunBq = runBq) {
    this.config = config;
    this.run = run;
  }

  /** One query per table, at the same time: BigQuery cannot join tables of different accounts in one job. */
  async costs(months: number, now: Date = new Date()): Promise<ProjectCost[]> {
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1)).toISOString().slice(0, 10);
    const perTable = await Promise.all(this.config.tables.map((table) => this.rowsOf(table, since)));
    return group(perTable.flat());
  }

  private async rowsOf(table: string, since: string): Promise<Row[]> {
    try {
      const out = await this.run([
        'query',
        '--nouse_legacy_sql',
        '--format=json',
        `--location=${this.config.location}`,
        `--project_id=${table.split('.')[0]}`,
        `--parameter=since:DATE:${since}`,
        SQL(table),
      ]);
      return parseRows(out);
    } catch (err) {
      throw new Error(`${table}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function parseRows(out: string): Row[] {
  const text = out.trim();
  if (!text) return [];
  try {
    const rows: unknown = JSON.parse(text);
    if (Array.isArray(rows)) return rows as Row[];
  } catch {
    /* falls through to the error below */
  }
  throw new Error(`bq returned something that is not JSON: ${text.slice(0, 200)}`);
}

function group(rows: Row[]): ProjectCost[] {
  const byKey = new Map<string, ProjectCost>();
  for (const row of rows) {
    const projectId = row.project_id ?? NO_PROJECT;
    const key = `${projectId}\u0000${row.currency}`;
    let project = byKey.get(key);
    if (!project) byKey.set(key, (project = { projectId, currency: row.currency, total: 0, months: [] }));
    const cost = Number(row.cost);
    const entry = project.months.find((m) => m.month === row.month);
    if (entry) entry.cost += cost;
    else project.months.push({ month: row.month, cost } satisfies MonthlyCost);
    project.total += cost;
  }
  for (const project of byKey.values()) project.months.sort((a, b) => a.month.localeCompare(b.month));
  return [...byKey.values()].sort((a, b) => b.total - a.total);
}
