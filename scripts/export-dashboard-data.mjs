// One-time snapshot of the pool's tasks for the dashboard, written to dashboard-data/tasks.json (git-ignored).
// Opens the task database read-only and checks that the file is byte-identical before and after the read.
// Usage: node scripts/export-dashboard-data.mjs [--db <path to pool.db>] [--out <path to tasks.json>]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const dbFile = resolve(arg('--db') ?? process.env.AGENTS_POOL_DB ?? join(root, 'data', 'pool.db'));
const outFile = resolve(arg('--out') ?? join(root, 'dashboard-data', 'tasks.json'));

const RUN = new Set(['done', 'failed', 'cancelled']);
const PENDING = new Set(['active', 'interrupted']);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const before = sha256(dbFile);
const db = new DatabaseSync(dbFile, { readOnly: true });
let rows;
try {
  rows = db.prepare('SELECT id, status, data FROM tasks').all();
} finally {
  db.close();
}
const after = sha256(dbFile);

const tasks = rows.map((row) => {
  const data = JSON.parse(String(row.data));
  const status = String(row.status);
  if (!RUN.has(status) && !PENDING.has(status)) throw new Error(`Task ${row.id} has an unknown status: ${status}`);
  return {
    id: String(row.id),
    description: data.title ?? '',
    status,
    createdAt: typeof data.createdAt === 'number' ? new Date(data.createdAt).toISOString() : null,
  };
});
tasks.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));

const summary = {
  run: tasks.filter((t) => RUN.has(t.status)).length,
  pending: tasks.filter((t) => PENDING.has(t.status)).length,
  total: tasks.length,
};
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify({ summary, tasks }, null, 2) + '\n');

console.log(`Source:  ${dbFile}`);
console.log(`Output:  ${outFile}`);
console.log(`Summary: run ${summary.run}, pending ${summary.pending}, total ${summary.total}`);
console.log(`SHA-256 before: ${before}`);
console.log(`SHA-256 after:  ${after}`);
if (before !== after) {
  console.error('The database file changed during the export (is the pool running and writing to it?). Re-run against a stopped pool or a copy.');
  process.exit(1);
}
console.log('Database file is byte-identical before and after the export.');
