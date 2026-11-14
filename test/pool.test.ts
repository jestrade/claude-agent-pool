import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { annotateStep, buildPrompt, buildSteps, makeStepHook, parseTriage, parseVerdict, stepId } from '../src/pipeline.ts';
import { describeState, parseDirectorReply } from '../src/director.ts';
import { createPool } from '../src/pool.ts';
import { loadRoles } from '../src/roles.ts';
import { Scheduler } from '../src/scheduler.ts';
import type { Step, StepResult, Task } from '../src/types.ts';
import { hasBlockedPathSegment } from '../src/workspace.ts';

const roles = loadRoles(join(import.meta.dirname, '..', 'roles'));

const ok = (output: string): StepResult => ({ ok: true, output, costUsd: 0.01, inputTokens: 10, outputTokens: 5 });
const fail = (error: string): StepResult => ({ ok: false, output: '', error, costUsd: 0, inputTokens: 0, outputTokens: 0 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeTask(id: string, priority = 3): Task {
  return {
    id, title: id, prompt: `tarea ${id}`, repo: '/repo', workdir: '/repo', branch: null,
    priority, status: 'active', error: null, createdAt: Date.now(),
  };
}

const TRIAGE = JSON.stringify({
  prioridad: 2,
  pasos: {
    spec: { modelo: 'haiku', esfuerzo: 'low', motivo: 'simple' },
    diseno_tecnico: { necesario: true, modelo: 'sonnet', esfuerzo: 'medium', motivo: 'm' },
    diseno_visual: { necesario: false, modelo: 'haiku', esfuerzo: 'low', motivo: 'sin interfaz' },
    desarrollo: { modelo: 'haiku', esfuerzo: 'low', motivo: 'cambio pequeño' },
    pruebas: { modelo: 'haiku', esfuerzo: 'low', motivo: 'm' },
    revision: { modelo: 'haiku', esfuerzo: 'low', motivo: 'm' },
  },
});

/** Monta un planificador con un ejecutor falso que registra el orden y el solapamiento. */
function harness(respond: (step: Step) => StepResult, maxConcurrency = 3, delay = 5) {
  const log: string[] = [];
  let active = 0;
  let peak = 0;
  const together = new Set<string>();
  const runningKeys = new Set<string>();
  const scheduler: Scheduler = new Scheduler({
    maxConcurrency,
    maxAttempts: 2,
    annotate: annotateStep,
    onStepFinished: makeStepHook({ maxRounds: 2 }),
    run: async (step) => {
      active += 1;
      peak = Math.max(peak, active);
      runningKeys.add(step.key);
      together.add([...runningKeys].sort().join('+'));
      log.push(`${step.key}@${step.model}`);
      await sleep(delay);
      runningKeys.delete(step.key);
      active -= 1;
      return respond(step);
    },
  });
  return { scheduler, log, together, peak: () => peak };
}

test('parseVerdict usa la última línea de veredicto y rechaza si no hay ninguna', () => {
  assert.equal(parseVerdict('todo bien\nVEREDICTO: APROBADO'), 'approved');
  assert.equal(parseVerdict('VEREDICTO: APROBADO\nmás tarde\n**VEREDICTO: RECHAZADO**'), 'rejected');
  assert.equal(parseVerdict('sin veredicto'), 'rejected');
});

test('parseTriage lee JSON con o sin bloque de código', () => {
  assert.equal(parseTriage('```json\n{"prioridad": 1}\n```').prioridad, 1);
  assert.equal(parseTriage('Claro: {"prioridad": 4} listo').prioridad, 4);
  assert.equal(parseTriage('no es json'), null);
});

test('flujo completo: modelos del Priorizador, paso omitido y pruebas en paralelo con revisión', async () => {
  const h = harness((step) => {
    if (step.key === 'triage') return ok(TRIAGE);
    if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok(`salida de ${step.key}`);
  });
  const task = makeTask('a');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const done = await h.scheduler.whenFinished('a');

  assert.equal(done.status, 'done');
  assert.equal(task.priority, 2);
  assert.equal(h.scheduler.steps.get(stepId('a', 'diseno_visual'))!.status, 'skipped');
  assert.deepEqual(h.log.slice(0, 4), ['triage@haiku', 'spec@haiku', 'diseno_tecnico@sonnet', 'desarrollo@haiku']);
  assert.ok(h.together.has('pruebas+revision'), 'pruebas y revisión deben solaparse');
});

test('un paso bloqueado informa a quién espera', () => {
  const h = harness(() => ok(TRIAGE), 3, 50);
  const task = makeTask('w');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const dev = h.scheduler.steps.get(stepId('w', 'desarrollo'))!;
  assert.equal(dev.status, 'waiting');
  assert.deepEqual(h.scheduler.waitingOn(dev).map((s) => s.key), ['diseno_tecnico', 'diseno_visual']);
  assert.equal(h.scheduler.steps.get(stepId('w', 'triage'))!.status, 'running');
});

test('si el Tester rechaza, el desarrollo se rehace un nivel más arriba con sus observaciones', async () => {
  let testRuns = 0;
  const h = harness((step) => {
    if (step.key === 'triage') return ok(TRIAGE);
    if (step.key === 'pruebas') return ok(++testRuns === 1 ? 'falla el criterio 2\nVEREDICTO: RECHAZADO' : 'VEREDICTO: APROBADO');
    if (step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok(`salida de ${step.key}`);
  });
  const task = makeTask('b');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const done = await h.scheduler.whenFinished('b');
  const dev = h.scheduler.steps.get(stepId('b', 'desarrollo'))!;

  assert.equal(done.status, 'done');
  assert.equal(dev.round, 1);
  assert.equal(dev.model, 'sonnet');
  assert.deepEqual(h.log.filter((l) => l.startsWith('desarrollo')), ['desarrollo@haiku', 'desarrollo@sonnet']);
  assert.equal(h.log.filter((l) => l.startsWith('revision')).length, 2, 'la revisión se repite tras el retrabajo');
  assert.match(buildPrompt(dev, task, h.scheduler), /falla el criterio 2/);
});

test('rechazo persistente: la tarea falla al agotar las vueltas', async () => {
  const h = harness((step) => {
    if (step.key === 'triage') return ok(TRIAGE);
    if (step.key === 'pruebas') return ok('VEREDICTO: RECHAZADO');
    if (step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok('x');
  });
  const task = makeTask('c');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const done = await h.scheduler.whenFinished('c');
  assert.equal(done.status, 'failed');
  assert.match(done.error!, /2 vueltas/);
  assert.deepEqual(h.log.filter((l) => l.startsWith('desarrollo')), ['desarrollo@haiku', 'desarrollo@sonnet', 'desarrollo@opus']);
});

test('fallo de ejecución: reintenta un nivel más arriba y, si vuelve a fallar, la tarea falla', async () => {
  let specRuns = 0;
  const h = harness((step) => {
    if (step.key === 'triage') return ok(TRIAGE);
    if (step.key === 'spec' && ++specRuns === 1) return fail('se cayó');
    if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok('x');
  });
  const task = makeTask('d');
  h.scheduler.addTask(task, buildSteps(task, roles));
  assert.equal((await h.scheduler.whenFinished('d')).status, 'done');
  assert.deepEqual(h.log.filter((l) => l.startsWith('spec')), ['spec@haiku', 'spec@sonnet']);

  const h2 = harness((step) => (step.key === 'triage' ? fail('sin sesión') : ok('x')));
  const t2 = makeTask('e');
  h2.scheduler.addTask(t2, buildSteps(t2, roles));
  const failed = await h2.scheduler.whenFinished('e');
  assert.equal(failed.status, 'failed');
  assert.equal(h2.log.length, 2);
});

test('respeta el límite de concurrencia y atiende antes la tarea más prioritaria', async () => {
  const h = harness((step) => {
    if (step.key === 'triage') return ok('no es json');
    if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok('x');
  }, 1);
  const low = makeTask('low', 5);
  const high = makeTask('high', 1);
  h.scheduler.addTask(low, buildSteps(low, roles));
  h.scheduler.addTask(high, buildSteps(high, roles));
  await Promise.all([h.scheduler.whenFinished('low'), h.scheduler.whenFinished('high')]);

  assert.equal(h.peak(), 1);
  // 'low' arranca primero porque llegó sola; después todo 'high' va por delante.
  const highDone = Math.max(...h.scheduler.stepsOf('high').map((s) => s.finishedAt!));
  const lowSpecStart = h.scheduler.steps.get(stepId('low', 'spec'))!.startedAt!;
  assert.ok(lowSpecStart >= highDone, 'la tarea de baja prioridad espera a la de alta');
});

test('un paso con aprobación bloquea a los siguientes hasta que se aprueba', async () => {
  const h = harness((step) => {
    if (step.key === 'triage') return ok(TRIAGE);
    if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok('x');
  });
  const task = makeTask('g');
  h.scheduler.addTask(task, buildSteps(task, roles, { gates: ['spec'] }));
  await sleep(60);
  const spec = h.scheduler.steps.get(stepId('g', 'spec'))!;
  assert.equal(spec.status, 'awaiting_approval');
  assert.equal(h.scheduler.steps.get(stepId('g', 'diseno_tecnico'))!.status, 'waiting');
  h.scheduler.approve(spec.id);
  assert.equal((await h.scheduler.whenFinished('g')).status, 'done');
});

test('detecta rutas donde Claude Code bloquea la edición', () => {
  assert.equal(hasBlockedPathSegment('/Users/ana./proyecto'), true);
  assert.equal(hasBlockedPathSegment('/Users/ana /proyecto'), true);
  assert.equal(hasBlockedPathSegment('/Users/ana/proyecto.v2/src'), false);
});

test('omitir los dos diseños no adelanta al desarrollo: sigue esperando a la spec', async () => {
  const triage = JSON.parse(TRIAGE);
  triage.pasos.diseno_tecnico.necesario = false;
  const h = harness((step) => {
    if (step.key === 'triage') return ok(JSON.stringify(triage));
    if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
    return ok('x');
  });
  const task = makeTask('s');
  h.scheduler.addTask(task, buildSteps(task, roles));
  const dev = h.scheduler.steps.get(stepId('s', 'desarrollo'))!;
  const seen: string[][] = [];
  h.scheduler.on('step', (s: Step) => {
    if (s.key === 'spec' && s.status === 'running') seen.push(h.scheduler.waitingOn(dev).map((d) => d.key));
  });
  assert.equal((await h.scheduler.whenFinished('s')).status, 'done');
  // Mientras la spec corre, el desarrollo la tiene como bloqueo aunque sus dependencias directas se omitan.
  assert.ok(seen.length === 1 && seen[0]!.includes('spec'));
  assert.deepEqual(h.log.slice(0, 3), ['triage@haiku', 'spec@haiku', 'desarrollo@haiku']);
  assert.ok(![...h.together].some((k) => k.includes('desarrollo+spec')), 'desarrollo no corre junto a spec');
});

test('el Director: se separa el texto de la acción y se ignoran bloques mal formados', () => {
  const r = parseDirectorReply('Creo la tarea.\n\n```accion\n{"tipo":"crear_tarea","descripcion":" Añadir login ","aprobar_spec":true}\n```');
  assert.equal(r.text, 'Creo la tarea.');
  assert.deepEqual(r.action, { tipo: 'crear_tarea', descripcion: 'Añadir login', aprobar_spec: true });
  assert.equal(parseDirectorReply('Solo informo.').action, null);
  assert.equal(parseDirectorReply('x ```accion\n{roto```').action, null);
  assert.equal(parseDirectorReply('x ```accion\n{"tipo":"borrar_todo"}\n```').action, null);
});

test('pool: el estado para el Director dice quién espera a quién, y el rechazo del usuario rehace la spec', async () => {
  const root = join(import.meta.dirname, '..');
  const pool = createPool({
    root,
    dbFile: ':memory:',
    run: async (step) => {
      await sleep(5);
      if (step.key === 'triage') return ok(TRIAGE);
      if (step.key === 'pruebas' || step.key === 'revision') return ok('VEREDICTO: APROBADO');
      return ok(`salida ${step.key} v${step.round}`);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'hacer algo', gates: ['spec'], inPlace: true });
  await sleep(60);
  const spec = pool.scheduler.steps.get(stepId(task.id, 'spec'))!;
  assert.equal(spec.status, 'awaiting_approval');
  const text = describeState(pool, '/tmp');
  assert.match(text, /Ana \(Analista de producto\), id .*:spec: espera aprobación del usuario/);
  assert.match(text, /Ariel \(Arquitecto\).*: esperando a Ana \(Analista de producto\)/);

  pool.scheduler.reject(spec.id, 'falta el criterio de errores');
  await sleep(40);
  assert.equal(spec.status, 'awaiting_approval');
  assert.equal(spec.round, 1);
  assert.match(buildPrompt(spec, task, pool.scheduler), /falta el criterio de errores/);
  pool.scheduler.approve(spec.id);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
});

test('perfiles: valores por defecto por rol y cambios guardados por el usuario', () => {
  const pool = createPool({ root: join(import.meta.dirname, '..'), dbFile: ':memory:', run: async () => ok('x') });
  assert.equal(pool.profiles().tester!.name, 'Tere');
  assert.equal(pool.profiles().tester!.avatar, 'char_15');
  assert.ok(pool.profiles().director!.description.length > 10);
  pool.store.setProfile('tester', { name: 'Tomás', avatar: 'semilla-7', description: 'Prueba todo' });
  assert.deepEqual(pool.profiles().tester, { name: 'Tomás', avatar: 'semilla-7', description: 'Prueba todo' });
  assert.equal(pool.profiles().revisor!.name, 'Rita');
});
