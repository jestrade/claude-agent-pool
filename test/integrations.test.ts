import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClickUpSync, clickUpConfigFromEnv } from '../src/integrations/clickup.ts';
import { stepId } from '../src/domain/pipeline.ts';
import { createPool } from '../src/application/pool/pool.ts';
import { parseRole } from '../src/domain/roles.ts';
import { buildRolePlugin, findSkill } from '../src/infrastructure/skills.ts';
import { hasBlockedPathSegment } from '../src/infrastructure/workspace.ts';
import { APPROVED, ok, ROOT, sleep } from './helpers.ts';

test('ClickUp: configured only when the three required variables are set', () => {
  assert.equal(clickUpConfigFromEnv({ CLICKUP_TOKEN: 'x', CLICKUP_LIST_ID: '1' }), null);
  const cfg = clickUpConfigFromEnv({ CLICKUP_TOKEN: 'x', CLICKUP_LIST_ID: '1', CLICKUP_REPO: '/r', CLICKUP_INTERVAL: '5' })!;
  assert.equal(cfg.tag, 'agents');
  assert.equal(cfg.intervalMs, 15_000, 'at least 15 s so the API is not flooded');
});

test('ClickUp: imports tagged tasks once, then comments and changes the status when they finish', async () => {
  const calls: { method: string; url: string; body: any }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), url, body: init.body ? JSON.parse(String(init.body)) : null });
    assert.equal((init.headers as Record<string, string>).Authorization, 'tok');
    const body = String(url).includes('/list/')
      ? { tasks: [{ id: 'cu1', name: 'Add login', text_content: 'With Google', url: 'https://app.clickup.com/t/cu1' }] }
      : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;

  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => {
      if (step.key === 'triage') return ok('{"steps":{"tech_design":{"needed":false},"visual_design":{"needed":false}}}');
      if (step.key === 'tests' || step.key === 'review') return ok(APPROVED);
      return ok('x');
    },
  });
  // In place, so the test creates no git copies.
  const origCreate = pool.createTask.bind(pool);
  pool.createTask = (input) => origCreate({ ...input, inPlace: true });

  const sync = new ClickUpSync(
    { token: 'tok', listId: 'L1', repo: '/tmp', tag: 'agents', doneStatus: 'review', intervalMs: 60_000 },
    pool,
    fakeFetch,
  );
  sync.start();
  await sleep(20);
  assert.equal(await sync.sync(), 0, 'the second check does not import it again');
  sync.stop();

  const task = [...pool.scheduler.tasks.values()][0]!;
  assert.equal(task.prompt, 'Add login\n\nWith Google');
  assert.deepEqual(task.source, { kind: 'clickup', id: 'cu1', url: 'https://app.clickup.com/t/cu1' });
  assert.match(calls[0]!.url, /\/list\/L1\/task\?.*tags%5B%5D=agents/);

  await pool.scheduler.whenFinished(task.id);
  await sleep(20);
  const comments = calls.filter((c) => c.url.endsWith('/task/cu1/comment')).map((c) => c.body.comment_text);
  assert.match(comments[0]!, /Picked up by the agent pool/);
  assert.match(comments.at(-1)!, /Done/);
  assert.deepEqual(calls.find((c) => c.method === 'PUT')?.body, { status: 'review' });
  assert.equal(sync.status.imported, 1);
  assert.equal(sync.status.error, null);
});

test('ClickUp: an API error is kept in the status without breaking the pool', async () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: async () => ok('x') });
  const failing = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
  const sync = new ClickUpSync(
    { token: 'bad', listId: 'L1', repo: '/tmp', tag: 'agents', doneStatus: null, intervalMs: 60_000 },
    pool,
    failing,
  );
  assert.equal(await sync.sync(), 0);
  assert.match(sync.status.error!, /401/);
});

test('skills per role: installed ones are linked and missing ones reported', () => {
  const claude = mkdtempSync(join(tmpdir(), 'claude-'));
  const skillDir = join(claude, 'plugins', 'cache', 'mkt', 'superpowers', '1.0.0', 'skills', 'tdd');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: tdd\n---\n');
  mkdirSync(join(claude, 'skills', 'local'), { recursive: true });
  writeFileSync(join(claude, 'skills', 'local', 'SKILL.md'), '---\nname: local\n---\n');

  assert.equal(findSkill('superpowers:tdd', claude), skillDir);
  assert.equal(findSkill('superpowers:none', claude), null);
  const plugin = buildRolePlugin(join(claude, 'out'), 'tester', ['superpowers:tdd', 'local', 'other:x'], claude);
  assert.deepEqual(plugin.available, ['pool-tester:tdd', 'pool-tester:local']);
  assert.deepEqual(plugin.missing, ['other:x']);
  assert.ok(plugin.dir);
  assert.equal(buildRolePlugin(join(claude, 'out'), 'empty', ['other:x'], claude).dir, null);
});

test('roles: the research preset can use the web; read-only and full roles cannot', () => {
  const role = (tools: string) => parseRole(`---\nname: r\ntitle: R\ntools: ${tools}\nmodel: haiku\neffort: low\n---\nbody`);
  assert.ok(role('research').allowedTools.includes('WebSearch'));
  assert.ok(role('readonly').disallowedTools.includes('WebFetch'));
  assert.ok(role('full').disallowedTools.includes('WebSearch'));
  assert.throws(() => role('everything'), /tools must be one of/);
});

test('detects paths where Claude Code blocks editing', () => {
  assert.equal(hasBlockedPathSegment('/Users/ana./project'), true);
  assert.equal(hasBlockedPathSegment('/Users/ana /project'), true);
  assert.equal(hasBlockedPathSegment('/Users/ana/project.v2/src'), false);
});

test('cancelling a task with an agent that never answers', async () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: () => new Promise(() => {}) });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  pool.cancelTask(task.id);
  assert.equal(pool.scheduler.steps.get(stepId(task.id, 'triage'))!.status, 'running');
  assert.equal(task.status, 'cancelled');
});
