import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { askDirectorAboutDocument, parseDirectorReply } from '../src/application/director.ts';
import { createDirectorChat, documentChatNote, documentThread, type ChatEvent } from '../src/application/director-chat.ts';
import { createPool } from '../src/application/pool/pool.ts';
import { readEntry, saveEntry } from '../src/infrastructure/knowledge.ts';
import type { AppContext } from '../src/interfaces/http/context.ts';
import type { Route } from '../src/interfaces/http/http.ts';
import { knowledgeRoutes } from '../src/interfaces/http/routes/knowledge.ts';
import { ok, ROOT, sleep } from './helpers.ts';

const OFF_TOPIC = '```action\n{"type":"off_topic"}\n```';
const ORIGINAL = '# Plan\n\n## Goals\n- Ship it\n';

/** A pool with one approved document and a Director that answers with `replies` (the last one repeats). */
function setup(replies: string[]) {
  const knowledgeDir = mkdtempSync(join(tmpdir(), 'kb-'));
  const prompts: string[] = [];
  const events: ChatEvent[] = [];
  let n = 0;
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    knowledgeDir,
    agent: async (o) => {
      prompts.push(o.prompt);
      return ok(replies[Math.min(n++, replies.length - 1)]!);
    },
    run: async () => ok('x'),
  });
  const { key, file } = saveEntry(knowledgeDir, { project: null, taskId: 't1', markdown: ORIGINAL });
  const chat = createDirectorChat(pool, (e) => events.push(e));
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const last = events.at(-1);
      if (last?.type === 'director' && !last.busy) return;
      await sleep(10);
    }
    throw new Error('the Director never finished');
  };
  return { pool, knowledgeDir, key, file, chat, events, prompts, settled, thread: documentThread(key, file) };
}

test('parseDirectorReply reads an updated document', () => {
  const reply = parseDirectorReply('Changed the goal.\n<updated_document>\n# Plan\n\n```js\nx\n```\n</updated_document>');
  assert.equal(reply.text, 'Changed the goal.');
  assert.deepEqual(reply.action, { type: 'update_document', markdown: '# Plan\n\n```js\nx\n```' });
});

test('the Director sees the document and its thread, not the team state', async () => {
  const t = setup(['Looks good.']);
  t.pool.store.addChat('user', 'is the goal clear?', t.thread);
  await askDirectorAboutDocument(t.pool, t.pool.store.chat(12, t.thread), ORIGINAL);
  const prompt = t.prompts.at(-1)!;
  assert.match(prompt, /Ship it/);
  assert.match(prompt, /is the goal clear\?/);
  assert.match(prompt, /<updated_document>/);
  assert.doesNotMatch(prompt, /Registered projects:/);
});

test('messages stay in the document thread, away from the global chat', async () => {
  const t = setup(['It sets one goal.']);
  t.chat.sendAboutDocument('what does it say?', t.key, t.file);
  await t.settled();
  assert.deepEqual(t.pool.store.chat(12, t.thread).map((m) => m.text), ['what does it say?', 'It sets one goal.']);
  assert.deepEqual(t.pool.store.chat(), []);
  assert.equal(t.chat.busy, false);
  assert.ok(t.events.filter((e) => e.type === 'chat').every((e) => e.message.taskId === t.thread));
});

test('the Director can rewrite the document, and the next question sees the new text', async () => {
  const t = setup(['Added a goal.\n<updated_document>\n# Plan\n\n## Goals\n- Ship it\n- Test it\n</updated_document>', 'Two goals now.']);
  t.chat.sendAboutDocument('add a goal about testing', t.key, t.file);
  await t.settled();
  assert.match(readEntry(t.knowledgeDir, t.key, t.file)!, /- Test it/);
  assert.deepEqual(t.events.find((e) => e.type === 'document-updated'), { type: 'document-updated', key: t.key, file: t.file });
  assert.match(t.pool.store.chat(12, t.thread).at(-1)!.text, /I updated the document\./);

  t.chat.sendAboutDocument('how many goals?', t.key, t.file);
  await sleep(20);
  await t.settled();
  assert.match(t.prompts.at(-1)!, /- Test it/);
});

test('an off-topic message is removed and announced, and the document is untouched', async () => {
  const t = setup([OFF_TOPIC]);
  t.chat.sendAboutDocument('weather?', t.key, t.file);
  await t.settled();
  assert.deepEqual(t.pool.store.chat(12, t.thread), []);
  assert.equal(t.events.find((e) => e.type === 'chat-removed')?.taskId, t.thread);
  assert.equal(t.events.find((e) => e.type === 'task-chat-note')?.text, documentChatNote(t.file));
  assert.equal(readEntry(t.knowledgeDir, t.key, t.file), ORIGINAL);
});

test('actions in document scope are ignored', async () => {
  const t = setup(['Done.\n```action\n{"type":"cancel","task":"x"}\n```']);
  t.chat.sendAboutDocument('cancel it', t.key, t.file);
  await t.settled();
  assert.equal(t.pool.store.chat(12, t.thread).at(-1)!.text, 'Done.');
});

test('the document routes read the thread and send messages, and refuse an unknown document', () => {
  const t = setup(['x']);
  const sent: unknown[][] = [];
  const routes = knowledgeRoutes({ pool: t.pool, chat: { busy: false, send() {}, sendAboutDocument: (...a: unknown[]) => sent.push(a) } } as unknown as AppContext);
  const find = (method: string, url: string): [Route, RegExpExecArray] => {
    for (const r of routes) {
      const m = r.method === method && r.path instanceof RegExp ? r.path.exec(url) : null;
      if (m) return [r, m];
    }
    throw new Error(`no route for ${method} ${url}`);
  };
  const call = (method: string, url: string, body: Record<string, unknown> = {}) => {
    const out: { status?: number; json?: unknown } = {};
    const res = { writeHead: (s: number) => { out.status = s; }, end: (b: string) => { out.json = JSON.parse(b); } };
    const [route, match] = find(method, url);
    route.handle({ res, match, body } as never);
    return out;
  };
  const base = `/api/knowledge/${t.key}/${t.file}/chat`;
  t.pool.store.addChat('user', 'hi', t.thread);
  assert.equal((call('GET', base).json as { messages: unknown[] }).messages.length, 1);
  assert.equal(call('POST', base, { text: '  ' }).status, 400);
  assert.equal(call('POST', base, { text: 'change it' }).status, 202);
  assert.deepEqual(sent, [['change it', t.key, t.file]]);
  assert.equal(call('POST', `/api/knowledge/${t.key}/2000-01-01-gone.md/chat`, { text: 'x' }).status, 404);
});
