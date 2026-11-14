import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ClickUpSync, clickUpConfigFromEnv } from '../src/clickup.ts';
import { stepId } from '../src/pipeline.ts';
import { createPool } from '../src/pool.ts';
import { buildRolePlugin, findSkill } from '../src/skills.ts';
import type { StepResult } from '../src/types.ts';

const ROOT = join(import.meta.dirname, '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (output: string): StepResult => ({ ok: true, output, costUsd: 0.01, inputTokens: 1, outputTokens: 1 });

test('ClickUp: configuración solo si están las tres variables obligatorias', () => {
  assert.equal(clickUpConfigFromEnv({ CLICKUP_TOKEN: 'x', CLICKUP_LIST_ID: '1' }), null);
  const cfg = clickUpConfigFromEnv({ CLICKUP_TOKEN: 'x', CLICKUP_LIST_ID: '1', CLICKUP_REPO: '/r', CLICKUP_INTERVAL: '5' })!;
  assert.equal(cfg.tag, 'agentes');
  assert.equal(cfg.intervalMs, 15_000, 'mínimo 15 s para no saturar la API');
});

test('ClickUp: importa tareas etiquetadas una sola vez y comenta y cambia el estado al terminar', async () => {
  const calls: { method: string; url: string; body: any }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), url, body: init.body ? JSON.parse(String(init.body)) : null });
    assert.equal((init.headers as Record<string, string>).Authorization, 'tok');
    const body = String(url).includes('/list/')
      ? { tasks: [{ id: 'cu1', name: 'Añadir login', text_content: 'Con Google', url: 'https://app.clickup.com/t/cu1' }] }
      : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;

  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => {
      if (step.key === 'triage') return ok('{"pasos":{"diseno_tecnico":{"necesario":false},"diseno_visual":{"necesario":false}}}');
      if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
      return ok('x');
    },
  });
  // Repositorio "en sitio" para no crear copias de git en la prueba.
  const origCreate = pool.createTask.bind(pool);
  pool.createTask = (input) => origCreate({ ...input, inPlace: true });

  const sync = new ClickUpSync(
    { token: 'tok', listId: 'L1', repo: '/tmp', tag: 'agentes', doneStatus: 'review', intervalMs: 60_000 },
    pool,
    fakeFetch,
  );
  sync.start();
  await sleep(20);
  assert.equal(await sync.sync(), 0, 'la segunda revisión no la importa de nuevo');
  sync.stop();

  const task = [...pool.scheduler.tasks.values()][0]!;
  assert.equal(task.prompt, 'Añadir login\n\nCon Google');
  assert.deepEqual(task.source, { kind: 'clickup', id: 'cu1', url: 'https://app.clickup.com/t/cu1' });
  assert.match(calls[0]!.url, /\/list\/L1\/task\?.*tags%5B%5D=agentes/);

  await pool.scheduler.whenFinished(task.id);
  await sleep(20);
  const comments = calls.filter((c) => c.url.endsWith('/task/cu1/comment')).map((c) => c.body.comment_text);
  assert.match(comments[0]!, /Recibida por el pool/);
  assert.match(comments.at(-1)!, /Terminada/);
  assert.deepEqual(calls.find((c) => c.method === 'PUT')?.body, { status: 'review' });
  assert.equal(sync.status.imported, 1);
  assert.equal(sync.status.error, null);
});

test('ClickUp: un error de la API queda en el estado sin tumbar el pool', async () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: async () => ok('x') });
  const failing = (async () => new Response('no autorizado', { status: 401 })) as unknown as typeof fetch;
  const sync = new ClickUpSync(
    { token: 'mal', listId: 'L1', repo: '/tmp', tag: 'agentes', doneStatus: null, intervalMs: 60_000 },
    pool,
    failing,
  );
  assert.equal(await sync.sync(), 0);
  assert.match(sync.status.error!, /401/);
});

test('skills por rol: se enlazan las instaladas y se informan las que faltan', () => {
  const claude = mkdtempSync(join(tmpdir(), 'claude-'));
  const skillDir = join(claude, 'plugins', 'cache', 'mkt', 'superpowers', '1.0.0', 'skills', 'tdd');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: tdd\n---\n');
  mkdirSync(join(claude, 'skills', 'local'), { recursive: true });
  writeFileSync(join(claude, 'skills', 'local', 'SKILL.md'), '---\nname: local\n---\n');

  assert.equal(findSkill('superpowers:tdd', claude), skillDir);
  assert.equal(findSkill('superpowers:nada', claude), null);
  const plugin = buildRolePlugin(join(claude, 'out'), 'tester', ['superpowers:tdd', 'local', 'otro:x'], claude);
  assert.deepEqual(plugin.available, ['pool-tester:tdd', 'pool-tester:local']);
  assert.deepEqual(plugin.missing, ['otro:x']);
  assert.ok(plugin.dir);
  assert.equal(buildRolePlugin(join(claude, 'out'), 'vacio', ['otro:x'], claude).dir, null);
});

test('el paso de desarrollo con partes se ve como integración en el estado del Director', async () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: () => new Promise(() => {}) });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  pool.cancelTask(task.id);
  assert.equal(pool.scheduler.steps.get(stepId(task.id, 'triage'))!.status, 'running');
  assert.equal(task.status, 'cancelled');
});
