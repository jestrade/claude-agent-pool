import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { askDirector, describeTask, parseDirectorReply } from '../src/application/director.ts';
import { createPool } from '../src/application/pool/pool.ts';
import type { RunClaudeOptions } from '../src/infrastructure/runner.ts';
import { openStore } from '../src/infrastructure/db.ts';
import type { AppContext } from '../src/interfaces/http/context.ts';
import { taskChatRoutes } from '../src/interfaces/http/routes/task-chat.ts';
import type { Route } from '../src/interfaces/http/http.ts';
import { createDirectorChat, taskChatNote, type ChatEvent } from '../src/application/director-chat.ts';
import { buildPrompt, stepId } from '../src/domain/pipeline.ts';
import { answer, fail, ok, REJECTED, ROOT, sleep } from './helpers.ts';

test('task threads are separate from each other and from the global chat', () => {
  const store = openStore(':memory:');
  store.addChat('user', 'global');
  store.addChat('user', 'about a', 'a');
  store.addChat('director', 'about b', 'b');
  assert.deepEqual(store.chat().map((m) => m.text), ['global']);
  assert.equal(store.chat()[0]!.taskId, undefined);
  assert.deepEqual(store.chat(12, 'a').map((m) => [m.text, m.taskId]), [['about a', 'a']]);
  assert.deepEqual(store.chat(12, 'b').map((m) => m.text), ['about b']);
});

test('clearChat leaves the task threads', () => {
  const store = openStore(':memory:');
  store.addChat('user', 'global');
  store.addChat('user', 'about a', 'a');
  store.clearChat();
  assert.deepEqual(store.chat(), []);
  assert.equal(store.chat(12, 'a').length, 1);
});

test('removeChat deletes one message', () => {
  const store = openStore(':memory:');
  const first = store.addChat('user', 'one', 'a');
  store.addChat('user', 'two', 'a');
  store.removeChat(first.id);
  assert.deepEqual(store.chat(12, 'a').map((m) => m.text), ['two']);
});

test('a database from before task threads opens and keeps its messages', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'chatdb-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE chat (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL)');
  old.prepare('INSERT INTO chat (ts, sender, text) VALUES (1, ?, ?)').run('user', 'from before');
  old.close();
  const store = openStore(file);
  assert.deepEqual(store.chat().map((m) => m.text), ['from before']);
  assert.equal(store.addChat('user', 'x', 't1').taskId, 't1');
});

/** A task that failed because the review kept rejecting it; `agent` is what answers the Director. */
async function failedTask(agent: (o: RunClaudeOptions) => ReturnType<typeof ok> | Promise<ReturnType<typeof ok>>) {
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    agent: async (o) => agent(o),
    run: async (step) => {
      if (step.key === 'spec') return ok('SPEC-V1: add a query helper');
      return step.key === 'review' ? ok(REJECTED('query() leaks the connection')) : answer(step.key);
    },
  });
  const task = pool.createTask({ repo: '/tmp', prompt: 'add a query helper', inPlace: true });
  assert.equal((await pool.scheduler.whenFinished(task.id)).status, 'failed');
  return { pool, task };
}

test('describeTask lists the failure comments', async () => {
  const { pool, task } = await failedTask(() => ok('x'));
  const text = describeTask(pool, task.id);
  assert.ok(text.includes(task.title), 'the title');
  assert.match(text, /rework rounds/);
  assert.match(text, /query\(\) leaks the connection/);
  assert.match(text, /Code Reviewer/);
});

test('parseDirectorReply reads off_topic', () => {
  const reply = parseDirectorReply('no\n```action\n{"type":"off_topic"}\n```');
  assert.deepEqual(reply.action, { type: 'off_topic' });
});

test('askDirector in task scope sends the task and its thread, not the team state', async () => {
  const prompts: string[] = [];
  const { pool, task } = await failedTask((o) => {
    prompts.push(o.prompt);
    return ok('Try Reprocess.');
  });
  pool.store.addChat('user', 'what went wrong?', task.id);
  const reply = await askDirector(pool, pool.store.chat(12, task.id), null, task.id);
  assert.equal(reply.text, 'Try Reprocess.');
  const prompt = prompts.at(-1)!;
  assert.match(prompt, /query\(\) leaks the connection/);
  assert.match(prompt, /what went wrong\?/);
  assert.match(prompt, /<updated_spec>/);
  assert.match(prompt, /never include an action block/);
  assert.doesNotMatch(prompt, /Registered projects:/);
});

const OFF_TOPIC = '```action\n{"type":"off_topic"}\n```';

/** A failed task with a chat service whose Director answers with `replies` (the last one repeats). */
async function taskChat(replies: Array<() => ReturnType<typeof ok>>) {
  const prompts: string[] = [];
  const events: ChatEvent[] = [];
  let n = 0;
  const { pool, task } = await failedTask((o) => {
    prompts.push(o.prompt);
    return replies[Math.min(n++, replies.length - 1)]!();
  });
  const chat = createDirectorChat(pool, (event) => events.push(event));
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const last = events.at(-1);
      if (last?.type === 'director' && !last.busy) return;
      await sleep(10);
    }
    throw new Error('the Director never finished');
  };
  return { pool, task, chat, events, prompts, settled };
}

test('a task message and its reply are stored in the task thread only', async () => {
  const t = await taskChat([() => ok('Try Reprocess.')]);
  t.chat.send('what happened?', null, t.task.id);
  await t.settled();
  assert.deepEqual(t.pool.store.chat(12, t.task.id).map((m) => m.text), ['what happened?', 'Try Reprocess.']);
  assert.deepEqual(t.pool.store.chat(), []);
  assert.ok(t.events.filter((e) => e.type === 'chat').every((e) => e.message.taskId === t.task.id));
  assert.equal(t.chat.busy, false, 'a task conversation does not mark the global chat as busy');
});

test('an off-topic message is removed, announced with the fixed line, and never reaches the Director again', async () => {
  const t = await taskChat([() => ok(OFF_TOPIC), () => ok('The review rejected it.')]);
  t.chat.send('what is the weather?', null, t.task.id);
  await t.settled();
  assert.deepEqual(t.pool.store.chat(12, t.task.id), []);
  const removed = t.events.find((e) => e.type === 'chat-removed');
  assert.equal(removed?.taskId, t.task.id);
  const note = t.events.find((e) => e.type === 'task-chat-note');
  assert.equal(note?.text, taskChatNote(t.task.title));
  assert.match(taskChatNote('T'), /^We're talking about the failed task "T"\. Ask me about it, or close this window\.$/);

  t.chat.send('why did the review reject it?', null, t.task.id);
  await sleep(20);
  await t.settled();
  assert.doesNotMatch(t.prompts.at(-1)!, /weather/);
});

test('actions in task scope are ignored', async () => {
  const t = await taskChat([() => ok('Done.\n```action\n{"type":"cancel","task":"x"}\n```')]);
  const resumeBlock = ok('Done.\n```action\n{"type":"resume","task":"' + t.task.id + '"}\n```');
  const again = await taskChat([() => resumeBlock]);
  again.chat.send('resume it', null, again.task.id);
  await again.settled();
  assert.equal(again.task.status, 'failed', 'resume was not run');
  assert.equal(again.pool.store.chat(12, again.task.id).at(-1)!.text, 'Done.');
  t.chat.send('cancel it', null, t.task.id);
  await t.settled();
  assert.equal(t.task.status, 'failed');
});

test('a Director failure is shown in the thread', async () => {
  const t = await taskChat([() => fail('boom')]);
  t.chat.send('hello', null, t.task.id);
  await t.settled();
  const last = t.pool.store.chat(12, t.task.id).at(-1)!;
  assert.equal(last.from, 'director');
  assert.match(last.text, /boom/);
});

/** Runs the route that answers `method path` against a fake response; returns the status and the JSON body. */
async function call(routes: Route[], method: 'GET' | 'POST', path: string, body?: unknown) {
  for (const route of routes) {
    if (route.method !== method || typeof route.path === 'string') continue;
    const match = route.path.exec(path);
    if (!match) continue;
    let status = 0;
    let payload: any;
    const res = { writeHead: (s: number) => { status = s; }, end: (b: string) => { payload = JSON.parse(b); } };
    await route.handle({ req: null as never, res: res as never, match, body });
    return { status, payload };
  }
  throw new Error(`no route for ${method} ${path}`);
}

test('the task chat endpoints validate the task and the text before the Director is asked', async () => {
  const { pool, task } = await failedTask(() => ok('x'));
  const sent: unknown[][] = [];
  const routes = taskChatRoutes({ pool, chat: { busy: false, send: (...args: unknown[]) => sent.push(args) } } as unknown as AppContext);
  const running = pool.createTask({ repo: '/tmp', prompt: 'still going', inPlace: true });

  assert.equal((await call(routes, 'POST', '/api/tasks/nope/chat', { text: 'hi' })).status, 404);
  assert.equal((await call(routes, 'POST', `/api/tasks/${task.id}/chat`, { text: '  ' })).status, 400);
  assert.equal((await call(routes, 'POST', `/api/tasks/${running.id}/chat`, { text: 'hi' })).status, 409);
  assert.equal((await call(routes, 'GET', '/api/tasks/nope/chat')).status, 404);
  assert.deepEqual(sent, [], 'the Director was never asked');

  assert.equal((await call(routes, 'POST', `/api/tasks/${task.id}/chat`, { text: ' hi ' })).status, 202);
  assert.deepEqual(sent, [['hi', null, task.id]]);
  pool.store.addChat('user', 'earlier', task.id);
  assert.deepEqual((await call(routes, 'GET', `/api/tasks/${task.id}/chat`)).payload.messages.map((m: any) => m.text), ['earlier']);
});

test('parseDirectorReply reads a rewritten specification', () => {
  const reply = parseDirectorReply('Here it is.\n<updated_spec>\n# New spec\n\nwith ```code``` inside\n</updated_spec>');
  assert.equal(reply.text, 'Here it is.');
  assert.deepEqual(reply.action, { type: 'update_spec', spec: '# New spec\n\nwith ```code``` inside' });
  assert.equal(parseDirectorReply('x <updated_spec>  </updated_spec>').action, null, 'an empty specification is no action');
});

test('describeTask gives the Director the current specification to rewrite', async () => {
  const { pool, task } = await failedTask(() => ok('x'));
  assert.match(describeTask(pool, task.id), /Current specification[\s\S]*SPEC-V1: add a query helper/);
});

test('updateSpec replaces the specification that the later steps read, only on a failed task', async () => {
  const { pool, task } = await failedTask(() => ok('x'));
  pool.updateSpec(task.id, '  SPEC-V2: add a query helper that closes the connection  ');
  const spec = pool.scheduler.steps.get(stepId(task.id, 'spec'))!;
  assert.equal(spec.output, 'SPEC-V2: add a query helper that closes the connection');
  const dev = pool.scheduler.steps.get(stepId(task.id, 'dev'))!;
  assert.match(buildPrompt(dev, task, pool.scheduler), /SPEC-V2/);

  assert.throws(() => pool.updateSpec(task.id, '   '), /empty/);
  assert.throws(() => pool.updateSpec('nope', 'x'), /Unknown task/);
  const running = pool.createTask({ repo: '/tmp', prompt: 'later', inPlace: true });
  assert.throws(() => pool.updateSpec(running.id, 'x'), /failed task/);
});

test('after talking, the Director can rewrite the specification and tells the user to continue', async () => {
  const t = await taskChat([() => ok('Agreed.\n<updated_spec>\nSPEC-V2: close the connection\n</updated_spec>')]);
  t.chat.send('yes, change the spec as you said', null, t.task.id);
  await t.settled();
  assert.equal(t.pool.scheduler.steps.get(stepId(t.task.id, 'spec'))!.output, 'SPEC-V2: close the connection');
  const last = t.pool.store.chat(12, t.task.id).at(-1)!;
  assert.match(last.text, /Agreed\.[\s\S]*updated the specification[\s\S]*Reprocess or Resume/);
  assert.equal(t.task.status, 'failed', 'the task is not restarted by the Director');
});

test('a specification that cannot be updated is reported in the thread', async () => {
  const t = await taskChat([() => ok('<updated_spec>SPEC-V2</updated_spec>')]);
  t.pool.scheduler.steps.get(stepId(t.task.id, 'spec'))!.status = 'skipped';
  t.chat.send('change it', null, t.task.id);
  await t.settled();
  assert.match(t.pool.store.chat(12, t.task.id).at(-1)!.text, /could not update the specification/);
});
