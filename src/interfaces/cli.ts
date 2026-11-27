import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createPool } from '../application/pool/pool.ts';
import type { Step } from '../domain/types.ts';
import { memoryGuardFromEnv } from '../infrastructure/memory-guard.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const USAGE = `Usage: npm run task -- --repo <folder> [options] "task description"

Options:
  --repo <folder>       Local repository the agents work on (required)
  --concurrency <n>     Maximum agents working at once (default 2)
  --approve <steps>     Steps that wait for your approval, comma-separated (e.g. spec)
  --rounds <n>          Maximum rework rounds when the checks reject (default 2)
  --in-place            Work directly in the folder, without an isolated git copy`;

const STATUS_LABEL: Record<Step['status'], string> = {
  waiting: 'WAITING',
  queued: 'QUEUED',
  running: 'WORKING',
  awaiting_approval: 'WAITING FOR YOUR APPROVAL',
  done: 'DONE',
  failed: 'FAILED',
  skipped: 'SKIPPED',
};

function log(line: string): void {
  console.log(`${new Date().toLocaleTimeString('en-GB', { hour12: false })}  ${line}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      concurrency: { type: 'string', default: '2' },
      approve: { type: 'string', default: '' },
      rounds: { type: 'string', default: '2' },
      'in-place': { type: 'boolean', default: false },
    },
  });
  const prompt = positionals.join(' ').trim();
  if (!values.repo || !prompt) {
    console.error(USAGE);
    process.exit(2);
  }
  const repo = resolve(values.repo);
  if (!existsSync(repo)) throw new Error(`Folder not found: ${repo}`);

  const pool = createPool({
    root: ROOT,
    maxConcurrency: Number(values.concurrency),
    canStart: memoryGuardFromEnv(),
    maxRounds: Number(values.rounds),
  });
  const { scheduler } = pool;

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  scheduler.on('step', (step: Step) => {
    let detail = '';
    if (step.status === 'waiting') {
      const blockers = scheduler.waitingOn(step);
      if (blockers.length === 0 || step.attempt + step.round === 0) return; // never started yet, or queued right away
      detail = ` for ${blockers.map((s) => s.title).join(', ')}`;
    } else if (step.status === 'running') {
      detail = ` with ${step.modelReason} · effort ${step.effort}`;
      if (step.round) detail += ` · round ${step.round}`;
    } else if (step.status === 'done') {
      detail = ` · $${step.costUsd.toFixed(4)}`;
      if (step.verdict) detail += ` · ${step.verdict === 'approved' ? 'APPROVED' : 'REJECTED'}`;
    } else if (step.status === 'failed' || (step.status === 'queued' && step.error)) {
      detail = ` · ${step.error}`;
    } else if (step.status === 'skipped') {
      detail = ` · ${step.modelReason}`;
    }
    log(`[${step.title}] ${STATUS_LABEL[step.status]}${detail}`);

    if (step.status === 'awaiting_approval' && !step.error) {
      console.log(`\n${step.output}\n`);
      const question = step.key === 'integration'
        ? 'Push the branch and open the pull request? [y/n] '
        : `Approve the result of ${step.title}? [y/n] `;
      void rl.question(question).then((answer) => {
        if (!answer.trim().toLowerCase().startsWith('y')) {
          if (step.key === 'integration') scheduler.approve(step.id); // keep the commit, publish nothing
          else scheduler.failTask(step.taskId, `You rejected the result of ${step.title}`);
          return;
        }
        const failed = (err: unknown) => {
          log(`Could not publish: ${err instanceof Error ? err.message : String(err)}`);
          scheduler.approve(step.id);
        };
        try {
          void Promise.resolve(pool.approveStep(step.id)).catch(failed);
        } catch (err) {
          failed(err);
        }
      });
    }
  });
  scheduler.on('activity', (step: Step, text: string) => log(`  [${step.title}] ${text}`));

  const task = pool.createTask({
    repo,
    prompt,
    gates: values.approve.split(',').map((g) => g.trim()).filter(Boolean),
    inPlace: values['in-place'],
  });
  log(`Task ${task.id} · working folder: ${task.workdir}${task.branch ? ` · branch ${task.branch}` : ''}`);

  const finished = await scheduler.whenFinished(task.id);
  rl.close();

  const steps = scheduler.stepsOf(task.id);
  console.log('\nStep                    Model    Rounds   Equiv. cost');
  for (const s of steps) {
    const model = s.status === 'skipped' ? '—' : s.model;
    console.log(`${s.title.padEnd(24)}${model.padEnd(9)}${String(s.round).padEnd(9)}$${s.costUsd.toFixed(4)}`);
  }
  const total = steps.reduce((sum, s) => sum + s.costUsd, 0);
  console.log(`${'Total'.padEnd(42)}$${total.toFixed(4)}\n`);

  if (finished.status === 'done') {
    log(finished.prUrl ? `Task done. Pull request: ${finished.prUrl}` : `Task done. Changes in ${task.workdir}`);
  } else {
    log(`Task failed: ${finished.error}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
