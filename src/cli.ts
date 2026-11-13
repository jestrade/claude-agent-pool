import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createPool } from './pool.ts';
import type { Step } from './types.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = `Uso: npm run task -- --repo <carpeta> [opciones] "descripción de la tarea"

Opciones:
  --repo <carpeta>      Repositorio local sobre el que trabajan los agentes (obligatorio)
  --concurrencia <n>    Máximo de agentes trabajando a la vez (por defecto 3)
  --aprobar <pasos>     Pasos que esperan tu visto bueno, separados por coma (p. ej. spec)
  --vueltas <n>         Máximo de vueltas de retrabajo si pruebas o revisión rechazan (por defecto 2)
  --en-sitio            Trabajar directamente en la carpeta, sin copia aislada de git`;

const STATUS_LABEL: Record<Step['status'], string> = {
  waiting: 'ESPERANDO',
  queued: 'EN COLA',
  running: 'TRABAJANDO',
  awaiting_approval: 'ESPERA TU APROBACIÓN',
  done: 'HECHO',
  failed: 'FALLÓ',
  skipped: 'OMITIDO',
};

function log(line: string): void {
  console.log(`${new Date().toLocaleTimeString('es', { hour12: false })}  ${line}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      concurrencia: { type: 'string', default: '3' },
      aprobar: { type: 'string', default: '' },
      vueltas: { type: 'string', default: '2' },
      'en-sitio': { type: 'boolean', default: false },
    },
  });
  const prompt = positionals.join(' ').trim();
  if (!values.repo || !prompt) {
    console.error(USAGE);
    process.exit(2);
  }
  const repo = resolve(values.repo);
  if (!existsSync(repo)) throw new Error(`No existe la carpeta: ${repo}`);

  const pool = createPool({
    root: ROOT,
    maxConcurrency: Number(values.concurrencia),
    maxRounds: Number(values.vueltas),
  });
  const { scheduler } = pool;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  scheduler.on('step', (step: Step) => {
    let detail = '';
    if (step.status === 'waiting') {
      const blockers = scheduler.waitingOn(step);
      if (blockers.length === 0 || step.attempt + step.round === 0) return; // aún no ha empezado nunca, o pasa a la cola ya
      detail = ` a ${blockers.map((s) => s.title).join(', ')}`;
    } else if (step.status === 'running') {
      detail = ` con ${step.modelReason} · esfuerzo ${step.effort}`;
      if (step.round) detail += ` · vuelta ${step.round}`;
    } else if (step.status === 'done') {
      detail = ` · $${step.costUsd.toFixed(4)}`;
      if (step.verdict) detail += ` · ${step.verdict === 'approved' ? 'APROBADO' : 'RECHAZADO'}`;
    } else if (step.status === 'failed' || (step.status === 'queued' && step.error)) {
      detail = ` · ${step.error}`;
    } else if (step.status === 'skipped') {
      detail = ` · ${step.modelReason}`;
    }
    log(`[${step.title}] ${STATUS_LABEL[step.status]}${detail}`);

    if (step.status === 'awaiting_approval') {
      console.log(`\n${step.output}\n`);
      void rl.question(`¿Apruebas el resultado de ${step.title}? [s/n] `).then((answer) => {
        if (answer.trim().toLowerCase().startsWith('s')) scheduler.approve(step.id);
        else scheduler.failTask(step.taskId, `Rechazaste el resultado de ${step.title}`);
      });
    }
  });
  scheduler.on('activity', (step: Step, text: string) => log(`  [${step.title}] ${text}`));

  const task = pool.createTask({
    repo,
    prompt,
    gates: values.aprobar.split(',').map((g) => g.trim()).filter(Boolean),
    inPlace: values['en-sitio'],
  });
  log(`Tarea ${task.id} · carpeta de trabajo: ${task.workdir}${task.branch ? ` · rama ${task.branch}` : ''}`);

  const finished = await scheduler.whenFinished(task.id);
  rl.close();

  const steps = scheduler.stepsOf(task.id);
  console.log('\nPaso                    Modelo   Vueltas  Costo equiv.');
  for (const s of steps) {
    const model = s.status === 'skipped' ? '—' : s.model;
    console.log(`${s.title.padEnd(24)}${model.padEnd(9)}${String(s.round).padEnd(9)}$${s.costUsd.toFixed(4)}`);
  }
  const total = steps.reduce((sum, s) => sum + s.costUsd, 0);
  console.log(`${'Total'.padEnd(42)}$${total.toFixed(4)}\n`);

  if (finished.status === 'done') {
    log(`Tarea terminada. Cambios sin confirmar en ${task.workdir}`);
  } else {
    log(`Tarea fallida: ${finished.error}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
