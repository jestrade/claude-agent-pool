import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseParts, stepId } from '../src/pipeline.ts';
import { createPool } from '../src/pool.ts';
import type { RunClaudeOptions } from '../src/runner.ts';
import type { StepResult } from '../src/types.ts';

const ROOT = join(import.meta.dirname, '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ok = (output: string, costUsd = 0.01): StepResult => ({ ok: true, output, costUsd, inputTokens: 1, outputTokens: 1 });

const TRIAGE = (tech = true) => '```json\n' + JSON.stringify({
  prioridad: 3,
  pasos: {
    spec: { modelo: 'haiku', esfuerzo: 'low' },
    diseno_tecnico: { necesario: tech, modelo: 'haiku', esfuerzo: 'low' },
    diseno_visual: { necesario: false },
    desarrollo: { modelo: 'haiku', esfuerzo: 'low' },
    pruebas: { modelo: 'haiku', esfuerzo: 'low' },
    revision: { modelo: 'haiku', esfuerzo: 'low' },
  },
}) + '\n```';

function tempRepo(): string {
  const base = mkdtempSync(join(tmpdir(), 'pool-'));
  process.env.AGENTS_POOL_WORKTREES = join(base, 'worktrees');
  const repo = join(base, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'inicio');
  return repo;
}

test('parseParts acepta de 2 a 4 partes con archivos distintos y rechaza el resto', () => {
  const block = (v: unknown) => 'diseño\n```partes\n' + JSON.stringify(v) + '\n```';
  const two = [{ titulo: 'A', archivos: ['src/a.js'] }, { titulo: 'B', archivos: ['./src/b.js'] }];
  assert.equal(parseParts(block(two))?.length, 2);
  assert.equal(parseParts('sin bloque'), null);
  assert.equal(parseParts(block([two[0]])), null, 'una sola parte no se reparte');
  assert.equal(parseParts(block([two[0], { titulo: 'C', archivos: ['./src/a.js'] }])), null, 'archivos repetidos');
  assert.equal(parseParts(block([two[0], { titulo: 'C', archivos: [] }])), null, 'parte sin archivos');
});

test('desarrollo en paralelo: cada parte en su copia, integradas en la copia de la tarea', async () => {
  const repo = tempRepo();
  const running = new Set<string>();
  const overlaps: string[][] = [];
  const agent = async (o: RunClaudeOptions): Promise<StepResult> => {
    await sleep(10);
    const role = o.role.name;
    if (role === 'priorizador') return ok(TRIAGE());
    if (role === 'arquitecto') {
      return ok('Diseño\n```partes\n' + JSON.stringify([
        { titulo: 'Parte B', descripcion: 'crea b', archivos: ['src/b.js'] },
        { titulo: 'Parte C', descripcion: 'cambia a', archivos: ['src/a.js'] },
      ]) + '\n```');
    }
    if (role === 'desarrollador') {
      const key = o.prompt.includes('Tu parte: Parte B') ? 'b' : o.prompt.includes('Tu parte: Parte C') ? 'c' : 'dev';
      running.add(key);
      overlaps.push([...running].sort());
      await sleep(30);
      if (key === 'b') writeFileSync(join(o.cwd, 'src', 'b.js'), 'export const b = 2;\n');
      if (key === 'c') writeFileSync(join(o.cwd, 'src', 'a.js'), 'export const a = 10;\n');
      running.delete(key);
      return ok(`hecho ${key} en ${o.cwd}`);
    }
    if (role === 'tester' || role === 'revisor') return ok('VEREDICTO: APROBADO');
    return ok('spec');
  };
  const pool = createPool({ root: ROOT, dbFile: ':memory:', agent });
  const task = pool.createTask({ repo, prompt: 'dos cosas' });
  const done = await pool.scheduler.whenFinished(task.id);
  assert.equal(done.status, 'done', done.error ?? '');

  const p1 = pool.scheduler.steps.get(stepId(task.id, 'desarrollo_1'))!;
  const dev = pool.scheduler.steps.get(stepId(task.id, 'desarrollo'))!;
  assert.ok(overlaps.some((o) => o.join() === 'b,c'), 'las dos partes trabajaron a la vez');
  assert.ok(!overlaps.some((o) => o.includes('dev')), 'la integración no lanza un agente si no hay conflictos');
  assert.notEqual(p1.workdir, task.workdir);
  assert.equal(existsSync(p1.workdir!), false, 'la copia de la parte se borra al integrar');
  assert.equal(readFileSync(join(task.workdir, 'src', 'b.js'), 'utf8'), 'export const b = 2;\n');
  assert.equal(readFileSync(join(task.workdir, 'src', 'a.js'), 'utf8'), 'export const a = 10;\n');
  assert.match(dev.output, /Integré 2 de 2 partes/);
  const status = execFileSync('git', ['-C', task.workdir, 'status', '--short'], { encoding: 'utf8' });
  assert.match(status, / M src\/a.js/);
  assert.match(status, /\?\? src\/b.js/);
  const branches = execFileSync('git', ['-C', repo, 'branch'], { encoding: 'utf8' });
  assert.doesNotMatch(branches, /desarrollo_1/, 'la rama de la parte se borra');
});

test('cancelar detiene a los agentes en curso; reanudar repite solo lo que no terminó', async () => {
  const runs: string[] = [];
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step, _task, ctx) => {
      runs.push(step.key);
      if (step.key === 'triage') return ok(TRIAGE(false));
      if (step.key === 'spec' && runs.filter((k) => k === 'spec').length === 1) {
        await new Promise((r) => ctx.signal.addEventListener('abort', r));
        return { ok: false, output: '', error: 'Detenido', costUsd: 0, inputTokens: 0, outputTokens: 0 };
      }
      if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
      return ok(step.key);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  await sleep(30);
  pool.cancelTask(task.id);
  await sleep(10);
  assert.equal(task.status, 'cancelled');
  const spec = pool.scheduler.steps.get(stepId(task.id, 'spec'))!;
  assert.equal(spec.status, 'failed');
  assert.equal(pool.scheduler.steps.get(stepId(task.id, 'triage'))!.status, 'done');

  pool.resumeTask(task.id);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
  assert.equal(runs.filter((k) => k === 'triage').length, 1, 'lo terminado no se repite');
  assert.equal(runs.filter((k) => k === 'spec').length, 2);
});

test('reanudar una tarea rechazada concede una vuelta más al desarrollo', async () => {
  let approve = false;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => {
      if (step.key === 'triage') return ok(TRIAGE(false));
      if (step.key === 'pruebas') return ok(approve ? 'VEREDICTO: APROBADO' : 'falla\nVEREDICTO: RECHAZADO');
      if (step.key === 'revision') return ok('VEREDICTO: APROBADO');
      return ok(step.key);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  const failed = await pool.scheduler.whenFinished(task.id);
  assert.equal(failed.status, 'failed');
  const dev = pool.scheduler.steps.get(stepId(task.id, 'desarrollo'))!;
  assert.equal(dev.round, 2);

  approve = true;
  pool.resumeTask(task.id);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
  assert.equal(dev.round, 3);
});

test('historial: guarda cómo le fue a cada rol y modelo y se lo da al Priorizador', async () => {
  const prompts: string[] = [];
  let devRuns = 0;
  const agent = async (o: RunClaudeOptions): Promise<StepResult> => {
    if (o.role.name === 'priorizador') {
      prompts.push(o.prompt);
      return ok(TRIAGE(false));
    }
    if (o.role.name === 'desarrollador' && ++devRuns === 1) {
      return { ok: false, output: '', error: 'se cayó', costUsd: 0, inputTokens: 0, outputTokens: 0 };
    }
    if (o.role.name === 'tester' || o.role.name === 'revisor') return ok('VEREDICTO: APROBADO');
    return ok('x', 0.02);
  };
  const pool = createPool({ root: ROOT, dbFile: ':memory:', agent });
  const t1 = pool.createTask({ repo: '/tmp', prompt: 'primera', inPlace: true });
  await pool.scheduler.whenFinished(t1.id);
  assert.match(pool.store.history(), /desarrollador empezando con haiku: 1 pasos, 1 tuvieron que subir de modelo/);

  const t2 = pool.createTask({ repo: '/tmp', prompt: 'segunda', inPlace: true });
  await pool.scheduler.whenFinished(t2.id);
  assert.doesNotMatch(prompts[0]!, /Historial de resultados/);
  assert.match(prompts[1]!, /Historial de resultados[\s\S]*desarrollador empezando con haiku/);
});

test('al reiniciar, una tarea en curso queda interrumpida y se puede reanudar', async () => {
  const dbFile = join(mkdtempSync(join(tmpdir(), 'pooldb-')), 'pool.db');
  const first = createPool({ root: ROOT, dbFile, run: () => new Promise(() => {}) });
  const task = first.createTask({ repo: '/tmp', prompt: 'larga', inPlace: true });
  await sleep(20);

  const second = createPool({
    root: ROOT,
    dbFile,
    run: async (step) => {
      if (step.key === 'triage') return ok(TRIAGE(false));
      if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
      return ok('x');
    },
  });
  const restored = second.scheduler.tasks.get(task.id)!;
  assert.equal(restored.status, 'interrupted');
  second.resumeTask(task.id);
  assert.equal((await second.scheduler.whenFinished(task.id)).status, 'done');
});
