import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { describeState, parseDirectorReply } from '../src/application/director.ts';
import { buildPrompt, parseParts, stepId } from '../src/domain/pipeline.ts';
import { createPool } from '../src/application/pool/pool.ts';
import type { RunClaudeOptions } from '../src/infrastructure/runner.ts';
import type { StepResult } from '../src/domain/types.ts';
import { publishBranch } from '../src/infrastructure/workspace.ts';
import { answer, APPROVED, fail, ok, REJECTED, ROOT, sleep, tempRepo, triage } from './helpers.ts';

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
  assert.equal(Object.keys(pool.profiles()).length, 17);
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

test('dashboard task: its own steps, data copied into the task folder, published only after approval', async () => {
  const data = mkdtempSync(join(tmpdir(), 'data-'));
  writeFileSync(join(data, 'sales.csv'), 'month,total\nJan,10\nFeb,20\n');
  const published: { title: string; description: string; page: boolean }[] = [];
  const ran: string[] = [];
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step, task) => {
      ran.push(`${step.key}:${step.role}`);
      await sleep(3);
      if (step.key === 'triage') return ok(triage());
      if (step.key === 'dev') writeFileSync(join(task.workdir, 'dashboard.html'), '<title>Sales Overview</title>');
      if (step.key === 'review') return ok(APPROVED);
      if (step.key === 'integration') return ok('TITLE: Sales Overview\n\nShows monthly sales.\n\n- Source: sales.csv');
      return ok(step.key);
    },
    publishArtifact: async (task, title, description) => {
      published.push({ title, description, page: existsSync(join(task.workdir, 'dashboard.html')) });
      return 'https://claude.ai/artifact/abc';
    },
  });
  const task = pool.createTask({ repo: '', prompt: 'monthly sales dashboard', kind: 'dashboard', sources: [join(data, 'sales.csv')] });
  assert.equal(task.kind, 'dashboard');
  assert.deepEqual(task.sources, ['sales.csv']);
  assert.equal(readFileSync(join(task.workdir, 'sources', 'sales.csv'), 'utf8'), 'month,total\nJan,10\nFeb,20\n');
  assert.deepEqual(pool.scheduler.stepsOf(task.id).map((s) => `${s.key}:${s.role}`),
    ['triage:prioritizer', 'spec:analyst', 'research:researcher', 'dev:dashboard', 'review:reviewer', 'integration:publisher']);

  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  for (let i = 0; i < 100 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
  assert.equal(integration.status, 'awaiting_approval', 'the publication waits for the user');
  assert.deepEqual(published, [], 'nothing is published before the approval');
  assert.ok(!ran.includes('research:researcher'), 'research is off unless the Prioritizer asks for it');

  await pool.approveStep(integration.id);
  assert.deepEqual(published, [{ title: 'Sales Overview', description: 'Shows monthly sales.', page: true }]);
  assert.equal(pool.scheduler.tasks.get(task.id)!.artifactUrl, 'https://claude.ai/artifact/abc');
  assert.equal(integration.status, 'done');
  assert.equal(pool.scheduler.tasks.get(task.id)!.status, 'done');
  assert.ok(describeState(pool, null).includes('published artifact: https://claude.ai/artifact/abc'));
});

test('dashboard task: a failed publication stays waiting for approval, and a missing source is refused', async () => {
  let attempts = 0;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step, task) => {
      if (step.key === 'triage') return ok(triage());
      if (step.key === 'dev') writeFileSync(join(task.workdir, 'dashboard.html'), '<title>X</title>');
      if (step.key === 'review') return ok(APPROVED);
      if (step.key === 'integration') return ok('TITLE: Revenue View\n\nShows revenue.');
      return ok(step.key);
    },
    publishArtifact: async () => {
      if (++attempts === 1) throw new Error('the artifact tool refused');
      return 'https://claude.ai/artifact/ok';
    },
  });
  assert.throws(() => pool.createTask({ repo: '', prompt: 'x', kind: 'dashboard', sources: ['/no/such/file.csv'] }), /Data source not found/);
  const task = pool.createTask({ repo: '', prompt: 'revenue dashboard', kind: 'dashboard' });
  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  for (let i = 0; i < 100 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
  await assert.rejects(Promise.resolve(pool.approveStep(integration.id)), /refused/);
  assert.equal(integration.status, 'awaiting_approval');
  assert.match(integration.error ?? '', /refused/);
  await pool.approveStep(integration.id);
  assert.equal(pool.scheduler.tasks.get(task.id)!.artifactUrl, 'https://claude.ai/artifact/ok');
});

test('Director: a dashboard action carries its data sources', () => {
  const r = parseDirectorReply('On it.\n```action\n{"type":"create_task","kind":"dashboard","description":"Sales dashboard","sources":["/data/a.csv",""," ", 3]}\n```');
  assert.deepEqual(r.action, { type: 'create_task', description: 'Sales dashboard', approve_spec: false, kind: 'dashboard', sources: ['/data/a.csv'] });
});

test('dashboard publication: a short session with the Artifact tool only, and the link is read from its answer', async () => {
  const seen: RunClaudeOptions[] = [];
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    agent: async (opts) => {
      seen.push(opts);
      if (opts.role.name === 'publisher' && opts.role.allowedTools.includes('Artifact')) {
        return ok('Published.\nURL: https://claude.ai/artifact/xyz).');
      }
      const key = /## Task/.test(opts.prompt) && opts.role.name === 'prioritizer' ? 'triage' : opts.role.name;
      if (key === 'triage') return ok(triage());
      if (key === 'dashboard') writeFileSync(join(opts.cwd, 'dashboard.html'), '<title>Ops View</title>');
      if (key === 'reviewer') return ok(APPROVED);
      if (key === 'publisher') return ok('TITLE: Ops View\n\nShows operations.');
      return ok(key);
    },
  });
  const task = pool.createTask({ repo: '', prompt: 'ops dashboard', kind: 'dashboard' });
  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  for (let i = 0; i < 200 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
  assert.equal(integration.status, 'awaiting_approval');
  assert.ok(!seen.some((o) => o.role.allowedTools.includes('Artifact')), 'the Artifact tool is not available before the approval');
  await pool.approveStep(integration.id);
  const session = seen.find((o) => o.role.allowedTools.includes('Artifact'))!;
  assert.deepEqual(session.role.allowedTools, ['Read', 'Artifact']);
  assert.ok(session.role.disallowedTools.includes('Bash') && session.role.disallowedTools.includes('Write'));
  assert.match(session.prompt, /Ops View/);
  assert.equal(pool.scheduler.tasks.get(task.id)!.artifactUrl, 'https://claude.ai/artifact/xyz');
});

test('advisory task: process and metrics in parallel, the PMO Strategist combines them, the critic can send it back', async () => {
  const context = mkdtempSync(join(tmpdir(), 'ctx-'));
  writeFileSync(join(context, 'org.txt'), 'Projects and Services has 6 project managers.');
  const prompts: Record<string, string[]> = {};
  const running = new Set<string>();
  const overlaps: string[][] = [];
  let reviews = 0;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    knowledgeDir: mkdtempSync(join(tmpdir(), 'kb-')),
    agent: async (opts) => {
      const role = opts.role.name;
      (prompts[role] ??= []).push(opts.prompt);
      running.add(role);
      if (running.has('process') && running.has('metrics')) overlaps.push([...running]);
      await sleep(15);
      running.delete(role);
      if (role === 'prioritizer') return ok(triage());
      if (role === 'process') return ok('PROCESS-DESIGN');
      if (role === 'metrics') return ok('PORTFOLIO-METRICS');
      if (role === 'pmo') return ok(`PROPOSAL v${prompts.pmo!.length}`);
      if (role === 'reviewer') return ok(++reviews === 1 ? REJECTED('assumption stated as a fact') : APPROVED);
      if (role === 'documenter') return ok('# Final proposal\n\nSummary.');
      return ok(role);
    },
  });
  const task = pool.createTask({ repo: '', prompt: 'how should the project office work?', kind: 'advisory', sources: [join(context, 'org.txt')] });
  assert.deepEqual(pool.scheduler.stepsOf(task.id).map((s) => `${s.key}:${s.role}`), [
    'triage:prioritizer', 'spec:analyst', 'research:researcher', 'process:process', 'metrics:metrics',
    'dev:pmo', 'review:reviewer', 'integration:documenter',
  ]);
  const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
  for (let i = 0; i < 300 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
  assert.equal(integration.status, 'awaiting_approval');
  assert.ok(overlaps.length > 0, 'process and metrics worked at the same time');
  assert.match(prompts.pmo![0]!, /PROCESS-DESIGN/);
  assert.match(prompts.pmo![0]!, /PORTFOLIO-METRICS/);
  assert.match(prompts.analyst![0]!, /org\.txt/, 'the context files are listed');
  assert.equal(prompts.pmo!.length, 2, 'the proposal was redone after the critic rejected it');
  assert.match(prompts.pmo![1]!, /assumption stated as a fact/);
  assert.match(prompts.documenter![0]!, /PROPOSAL v2/, 'the final document starts from the reworked proposal');

  await pool.approveStep(integration.id);
  const saved = pool.scheduler.tasks.get(task.id)!;
  assert.equal(readFileSync(saved.documentPath!, 'utf8'), '# Final proposal\n\nSummary.\n');
  assert.equal(saved.status, 'done');
  assert.equal(saved.prUrl, undefined);
  assert.ok(describeState(pool, null).includes(`final document: ${saved.documentPath}`));
});

test('Director: an advisory action is accepted with its context files', () => {
  const r = parseDirectorReply('Sure.\n```action\n{"type":"create_task","kind":"advisory","description":"How should the office work?","sources":["/ctx/org.pdf"]}\n```');
  assert.deepEqual(r.action, { type: 'create_task', description: 'How should the office work?', approve_spec: false, kind: 'advisory', sources: ['/ctx/org.pdf'] });
  const unknown = parseDirectorReply('x ```action\n{"type":"create_task","kind":"mystery","description":"y"}\n```').action;
  assert.deepEqual(unknown, { type: 'create_task', description: 'y', approve_spec: false }, 'an unknown kind is ignored');
  const plan = parseDirectorReply('Planning it.\n```action\n{"type":"create_task","kind":"plan","description":"Plan a retry queue","sources":["/x/ignored"]}\n```').action;
  assert.deepEqual(plan, { type: 'create_task', description: 'Plan a retry queue', approve_spec: false, kind: 'plan' }, 'a plan takes no sources');
});

test('the agents shell sandbox denies credentials, limits the network and allows commits', async () => {
  const { sandboxSettings } = await import('../src/infrastructure/runner.ts');
  const dir = mkdtempSync(join(tmpdir(), 'sbx-'));
  const out = JSON.parse(sandboxSettings(dir, { AGENTS_POOL_ALLOWED_DOMAINS: 'example.org, ' })).sandbox;
  assert.equal(out.enabled, true);
  assert.equal(out.allowUnsandboxedCommands, false);
  assert.ok(out.filesystem.denyRead.some((p: string) => p.endsWith('/.ssh')));
  assert.ok(out.filesystem.denyRead.some((p: string) => p.endsWith('/data')), 'the pool data folder is protected');
  assert.ok(out.network.allowedDomains.includes('registry.npmjs.org'));
  assert.ok(out.network.allowedDomains.includes('example.org'));
  assert.ok(!out.network.allowedDomains.includes('example.com'));
});

test('the conversation with the Director can be cleared', () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', knowledgeDir: mkdtempSync(join(tmpdir(), 'kb-')) });
  pool.store.addChat('user', 'hello');
  pool.store.addChat('director', 'hi');
  assert.equal(pool.store.chat().length, 2);
  pool.store.clearChat();
  assert.deepEqual(pool.store.chat(), []);
  assert.equal(pool.store.addChat('user', 'again').text, 'again');
});

test('reprocess: a task rejected by the review goes back to the developer with the review comments', async () => {
  let approve = false;
  const prompts: string[] = [];
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step, task, ctx) => {
      if (step.key === 'dev') prompts.push(step.feedback.at(-1) ?? '');
      return step.key === 'review' ? ok(approve ? APPROVED : REJECTED('query() leaks the connection')) : answer(step.key);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'failed');

  approve = true;
  assert.deepEqual(pool.reprocessTask(task.id), ['Developer']);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
  assert.match(prompts.at(-1)!, /Feedback from Code Reviewer[\s\S]*leaks the connection/);
});

test('reprocess: the step that crashed is redone with its error, and only failed tasks can be reprocessed', async () => {
  let specRuns = 0;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    run: async (step) => (step.key === 'spec' && ++specRuns <= 2 ? fail('model unavailable') : answer(step.key)),
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'x', inPlace: true });
  assert.throws(() => pool.reprocessTask(task.id), /Only a failed task/);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'failed');

  const assigned = pool.reprocessTask(task.id);
  assert.equal(assigned.length, 1);
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'done');
  assert.match(pool.scheduler.steps.get(stepId(task.id, 'spec'))!.feedback[0]!, /model unavailable/);
});

test('deleting: only archived tasks go, with their steps and saved history', async () => {
  const pool = createPool({ root: ROOT, dbFile: ':memory:', run: async () => { await sleep(5); return ok('x'); } });
  const task = pool.createTask({ repo: '/tmp', prompt: 'something small', gates: ['spec'], inPlace: true });
  await sleep(60);
  pool.cancelTask(task.id);
  assert.throws(() => pool.deleteTask(task.id), /Only an archived task/);
  pool.archiveTask(task.id, true);
  const gone: string[] = [];
  pool.scheduler.on('task-deleted', (id) => gone.push(id));
  pool.deleteTask(task.id);
  assert.deepEqual(gone, [task.id]);
  assert.equal(pool.scheduler.tasks.has(task.id), false);
  assert.equal(pool.scheduler.stepsOf(task.id).length, 0);
  assert.throws(() => pool.deleteTask(task.id), /Unknown task/);
});
