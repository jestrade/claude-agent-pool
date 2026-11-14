import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { describeState, parseDirectorReply } from '../src/director.ts';
import { buildPrompt, parseParts, stepId } from '../src/pipeline.ts';
import { createPool } from '../src/pool.ts';
import type { RunClaudeOptions } from '../src/runner.ts';
import type { StepResult } from '../src/types.ts';
import { publishBranch } from '../src/workspace.ts';
import { APPROVED, fail, ok, REJECTED, ROOT, sleep, tempRepo, triage } from './helpers.ts';

const answer = (key: string): StepResult => {
  if (key === 'triage') return ok(triage({ tech_design: { needed: false } }));
  if (key === 'tests' || key === 'review' || key === 'security') return ok(APPROVED);
  return ok(key);
};

test('parseParts accepts 2 to 4 parts with different files and rejects the rest', () => {
  const block = (v: unknown) => 'design\n```parts\n' + JSON.stringify(v) + '\n```';
  const two = [{ title: 'A', files: ['src/a.js'] }, { title: 'B', files: ['./src/b.js'] }];
  assert.equal(parseParts(block(two))?.length, 2);
  assert.equal(parseParts('no block'), null);
  assert.equal(parseParts(block([two[0]])), null, 'a single part is not split');
  assert.equal(parseParts(block([two[0], { title: 'C', files: ['./src/a.js'] }])), null, 'repeated files');
  assert.equal(parseParts(block([two[0], { title: 'C', files: [] }])), null, 'a part without files');
});

test('Director: the reply text is separated from the action, and malformed blocks are ignored', () => {
  const r = parseDirectorReply('Creating it.\n\n```action\n{"type":"create_task","description":" Add login ","approve_spec":true}\n```');
  assert.equal(r.text, 'Creating it.');
  assert.deepEqual(r.action, { type: 'create_task', description: 'Add login', approve_spec: true });
  assert.equal(parseDirectorReply('Just reporting.').action, null);
  assert.equal(parseDirectorReply('x ```action\n{broken```').action, null);
  assert.equal(parseDirectorReply('x ```action\n{"type":"delete_everything"}\n```').action, null);
});

test('pool: the Director state says who waits for whom, and a user rejection redoes the spec', async () => {
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => {
      await sleep(5);
      return step.key === 'spec' ? ok(`spec v${step.round}`) : answer(step.key);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'do something', gates: ['spec'], inPlace: true });
  await sleep(60);
  const spec = pool.scheduler.steps.get(stepId(task.id, 'spec'))!;
  assert.equal(spec.status, 'awaiting_approval');
  const text = describeState(pool, '/tmp');
  assert.match(text, /Ana \(Product Analyst\), id .*:spec: waiting for the user's approval/);
  assert.match(text, /Dario \(Developer\).*: waiting for Ana \(Product Analyst\)/);

  pool.rejectStep(spec.id, 'add the error criteria');
  await sleep(40);
  assert.equal(spec.status, 'awaiting_approval');
  assert.equal(spec.round, 1);
  assert.match(buildPrompt(spec, task, pool.scheduler), /add the error criteria/);
  pool.approveStep(spec.id);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
});

test('profiles: defaults per role, and changes saved by the user', () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: async () => ok('x') });
  assert.equal(pool.profiles().tester!.name, 'Tess');
  assert.equal(pool.profiles().tester!.avatar, 'char_15');
  assert.equal(Object.keys(pool.profiles()).length, 12);
  assert.ok(pool.profiles().integrator!.description.length > 10);
  pool.store.setProfile('tester', { name: 'Tom', avatar: 'char_02', description: 'Tests everything' });
  assert.deepEqual(pool.profiles().tester, { name: 'Tom', avatar: 'char_02', description: 'Tests everything' });
  assert.equal(pool.profiles().reviewer!.name, 'Rita');
});

test('parallel development: each part in its own copy, integrated into the task copy', async () => {
  const repo = tempRepo();
  const running = new Set<string>();
  const overlaps: string[][] = [];
  const agent = async (o: RunClaudeOptions): Promise<StepResult> => {
    await sleep(10);
    const role = o.role.name;
    if (role === 'prioritizer') return ok(triage());
    if (role === 'architect') {
      return ok('Design\n```parts\n' + JSON.stringify([
        { title: 'Part B', description: 'create b', files: ['src/b.js'] },
        { title: 'Part C', description: 'change a', files: ['src/a.js'] },
      ]) + '\n```');
    }
    if (role === 'developer') {
      const key = o.prompt.includes('Your part: Part B') ? 'b' : o.prompt.includes('Your part: Part C') ? 'c' : 'dev';
      running.add(key);
      overlaps.push([...running].sort());
      await sleep(30);
      if (key === 'b') writeFileSync(join(o.cwd, 'src', 'b.js'), 'export const b = 2;\n');
      if (key === 'c') writeFileSync(join(o.cwd, 'src', 'a.js'), 'export const a = 10;\n');
      running.delete(key);
      return ok(`done ${key} in ${o.cwd}`);
    }
    if (role === 'tester' || role === 'reviewer') return ok(APPROVED);
    if (role === 'integrator') return ok('TITLE: Two changes\n\nbody');
    return ok('spec');
  };
  const pool = createPool({ root: ROOT, dbFile: ':memory:', agent });
  const task = pool.createTask({ repo, prompt: 'two things' });
  for (let i = 0; i < 100 && pool.scheduler.steps.get(stepId(task.id, 'integration'))!.status !== 'awaiting_approval'; i++) {
    await sleep(20);
  }

  const p1 = pool.scheduler.steps.get(stepId(task.id, 'dev_1'))!;
  const dev = pool.scheduler.steps.get(stepId(task.id, 'dev'))!;
  assert.ok(overlaps.some((o) => o.join() === 'b,c'), 'both parts worked at the same time');
  assert.ok(!overlaps.some((o) => o.includes('dev')), 'integrating does not launch an agent when there are no conflicts');
  assert.notEqual(p1.workdir, task.workdir);
  assert.equal(existsSync(p1.workdir!), false, "the part's copy is removed after integrating");
  assert.equal(readFileSync(join(task.workdir, 'src', 'b.js'), 'utf8'), 'export const b = 2;\n');
  assert.equal(readFileSync(join(task.workdir, 'src', 'a.js'), 'utf8'), 'export const a = 10;\n');
  assert.match(dev.output, /Integrated 2 of 2 parts/);
  const status = execFileSync('git', ['-C', task.workdir, 'status', '--short'], { encoding: 'utf8' });
  assert.match(status, / M src\/a.js/);
  assert.match(status, /\?\? src\/b.js/);
  const branches = execFileSync('git', ['-C', repo, 'branch'], { encoding: 'utf8' });
  assert.doesNotMatch(branches, /dev_1/, "the part's branch is removed");
  assert.equal(task.baseBranch, 'main');
});

test('approving the Integrator publishes the branch and records the pull request; a failure keeps it waiting', async () => {
  const published: { title: string; body: string }[] = [];
  let failNext = true;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => (step.key === 'integration' ? ok('TITLE: Add subtraction\n\n## Summary\nAdds resta().') : answer(step.key)),
    publish: (_task, title, body) => {
      if (failNext) {
        failNext = false;
        throw new Error('git push failed: no network');
      }
      published.push({ title, body });
      return 'https://github.com/example/repo/pull/7';
    },
  });
  const task = pool.createTask({ repo: tempRepo(), prompt: 'add subtraction' });
  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  for (let i = 0; i < 100 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
  assert.equal(integration.status, 'awaiting_approval');

  assert.throws(() => pool.approveStep(integration.id), /no network/);
  assert.equal(integration.status, 'awaiting_approval', 'still waiting, so the user can retry');
  assert.match(integration.error!, /no network/);

  pool.approveStep(integration.id);
  assert.deepEqual(published, [{ title: 'Add subtraction', body: '## Summary\nAdds resta().' }]);
  assert.equal(task.prUrl, 'https://github.com/example/repo/pull/7');
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
});

test('publishBranch pushes and opens the pull request, and explains what is missing', () => {
  const calls: string[] = [];
  const task = { workdir: '/w', branch: 'agents/t1', baseBranch: 'main' };
  const url = publishBranch(task, 'Title', 'Body', (cmd, args, input) => {
    calls.push(`${cmd} ${args.join(' ')}${input ? ` <<${input}` : ''}`);
    return cmd === 'gh' ? 'https://github.com/o/r/pull/1' : '';
  });
  assert.equal(url, 'https://github.com/o/r/pull/1');
  assert.deepEqual(calls, [
    'git remote get-url origin',
    'git push -u origin agents/t1',
    'gh pr create --base main --head agents/t1 --title Title --body-file - <<Body',
  ]);

  assert.throws(() => publishBranch(task, 'T', 'B', (cmd) => {
    if (cmd === 'git') throw new Error('no remote');
    return '';
  }), /no "origin" remote/);
  assert.throws(() => publishBranch({ ...task, baseBranch: null }, 'T', 'B', () => ''), /base branch is unknown/);
});

test('cancelling stops the working agents; resuming repeats only what did not finish', async () => {
  const runs: string[] = [];
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step, _task, ctx) => {
      runs.push(step.key);
      if (step.key === 'spec' && runs.filter((k) => k === 'spec').length === 1) {
        await new Promise((r) => ctx.signal.addEventListener('abort', r));
        return fail('Stopped');
      }
      return answer(step.key);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  await sleep(30);
  pool.cancelTask(task.id);
  await sleep(10);
  assert.equal(task.status, 'cancelled');
  assert.equal(pool.scheduler.steps.get(stepId(task.id, 'spec'))!.status, 'failed');
  assert.equal(pool.scheduler.steps.get(stepId(task.id, 'triage'))!.status, 'done');

  pool.resumeTask(task.id);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
  assert.equal(runs.filter((k) => k === 'triage').length, 1, 'finished work is not repeated');
  assert.equal(runs.filter((k) => k === 'spec').length, 2);
});

test('resuming a rejected task grants dev one more round', async () => {
  let approve = false;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => (step.key === 'tests' ? ok(approve ? APPROVED : REJECTED('fails')) : answer(step.key)),
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'failed');
  const dev = pool.scheduler.steps.get(stepId(task.id, 'dev'))!;
  assert.equal(dev.round, 2);

  approve = true;
  pool.resumeTask(task.id);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
  assert.equal(dev.round, 3);
});

test('history: records how each role and model did and gives it to the Prioritizer', async () => {
  const prompts: string[] = [];
  let devRuns = 0;
  const agent = async (o: RunClaudeOptions): Promise<StepResult> => {
    if (o.role.name === 'prioritizer') {
      prompts.push(o.prompt);
      return ok(triage({ tech_design: { needed: false } }));
    }
    if (o.role.name === 'developer' && ++devRuns === 1) return fail('crashed');
    if (o.role.name === 'tester' || o.role.name === 'reviewer') return ok(APPROVED);
    return ok('x', 0.02);
  };
  const pool = createPool({ root: ROOT, dbFile: ':memory:', agent });
  const t1 = pool.createTask({ repo: '/tmp', prompt: 'first', inPlace: true });
  await pool.scheduler.whenFinished(t1.id);
  assert.match(pool.store.history(), /developer starting with haiku: 1 steps, 1 had to be escalated/);

  const t2 = pool.createTask({ repo: '/tmp', prompt: 'second', inPlace: true });
  await pool.scheduler.whenFinished(t2.id);
  assert.doesNotMatch(prompts[0]!, /History of results/);
  assert.match(prompts[1]!, /History of results[\s\S]*developer starting with haiku/);
});

test('after a restart, a running task is interrupted and can be resumed', async () => {
  const dbFile = join(mkdtempSync(join(tmpdir(), 'pooldb-')), 'pool.db');
  const first = createPool({ root: ROOT, dbFile, run: () => new Promise(() => {}) });
  const task = first.createTask({ repo: '/tmp', prompt: 'long', inPlace: true });
  await sleep(20);

  const second = createPool({ root: ROOT, dbFile, run: async (step) => answer(step.key) });
  assert.equal(second.scheduler.tasks.get(task.id)!.status, 'interrupted');
  second.resumeTask(task.id);
  assert.equal((await second.scheduler.whenFinished(task.id)).status, 'done');
});

test('archiving: finished tasks go to the history and come back; running ones cannot', async () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: async () => { await sleep(5); return ok('x'); } });
  const task = pool.createTask({ repo: '/tmp', prompt: 'something small', gates: ['spec'], inPlace: true });
  await sleep(60); // waits for the spec approval, so the task is still running
  assert.throws(() => pool.archiveTask(task.id, true), /running task cannot be archived/);
  pool.cancelTask(task.id);
  const seen: boolean[] = [];
  pool.scheduler.on('task', (t) => seen.push(Boolean(t.archivedAt)));
  pool.archiveTask(task.id, true);
  assert.ok(pool.scheduler.tasks.get(task.id)!.archivedAt);
  assert.ok(!describeState(pool, null).includes('something small'), 'the Director does not list archived tasks');
  pool.archiveTask(task.id, false);
  assert.equal(pool.scheduler.tasks.get(task.id)!.archivedAt, undefined);
  assert.deepEqual(seen, [true, false], 'each change is announced, so the board updates');
  assert.throws(() => pool.archiveTask('nope', true), /Unknown task/);
});
