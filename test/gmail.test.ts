import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Scheduler } from '../src/domain/scheduler.ts';
import type { Step, Task } from '../src/domain/types.ts';
import type { NotificationChannel, NotificationEvent } from '../src/integrations/channel.ts';
import { buildMessage, sendGmail, type Connect } from '../src/integrations/gmail/client.ts';
import { formatEmail } from '../src/integrations/gmail/messages.ts';
import { GmailSettings, GmailSettingsError, normalizePassword, resolveConfig, type GmailConfig } from '../src/integrations/gmail/settings.ts';
import { watchNotifications } from '../src/integrations/notifications.ts';

const PASSWORD = 'abcdefghijklmnop';
const CFG: GmailConfig = { user: 'me@gmail.com', to: 'me@gmail.com', appPassword: PASSWORD, host: '127.0.0.1', port: 0 };

/** A fake SMTP server on a local port. It records the commands and the message it was given. */
async function smtpServer(authReply = '235 2.7.0 Accepted') {
  const commands: string[] = [];
  let message = '';
  const server = net.createServer((sock) => {
    sock.write('220 smtp.test ESMTP\r\n');
    let buffer = '';
    let inData = false;
    sock.on('data', (chunk) => {
      buffer += String(chunk);
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === '.') { inData = false; sock.write('250 2.0.0 queued\r\n'); } else message += `${line}\r\n`;
          continue;
        }
        commands.push(line);
        if (line.startsWith('EHLO')) sock.write('250-smtp.test\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH')) sock.write(`${authReply}\r\n`);
        else if (line === 'DATA') { inData = true; sock.write('354 go ahead\r\n'); }
        else if (line === 'QUIT') sock.end('221 bye\r\n');
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const connect: Connect = ({ host }) => net.connect({ host, port });
  return { commands, message: () => message, connect, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function captureErrors<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const orig = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    return { result: await fn(), logs: lines.join('\n') };
  } finally {
    console.error = orig;
  }
}

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'gm-')), 'data', 'gmail.json');

test('Gmail: an email is sent through the SMTP commands in order, signed in with the app password', async () => {
  const smtp = await smtpServer();
  try {
    assert.deepEqual(await sendGmail(CFG, { subject: 'Hello', text: 'Line one\nLine two\n' }, smtp.connect), { ok: true });
    assert.deepEqual(smtp.commands.map((c) => c.split(' ')[0]), ['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA']);
    const auth = smtp.commands.find((c) => c.startsWith('AUTH PLAIN '))!;
    assert.equal(Buffer.from(auth.slice('AUTH PLAIN '.length), 'base64').toString(), `\0me@gmail.com\0${PASSWORD}`);
    assert.ok(smtp.commands.includes('MAIL FROM:<me@gmail.com>'));
    assert.ok(smtp.commands.includes('RCPT TO:<me@gmail.com>'));
    const [headers, body] = smtp.message().split('\r\n\r\n');
    assert.match(headers!, /^To: me@gmail.com$/m);
    assert.match(headers!, /^Subject: Hello$/m);
    assert.match(headers!, /^Content-Type: text\/plain; charset=UTF-8$/m);
    assert.equal(Buffer.from(body!.replace(/\r\n/g, ''), 'base64').toString(), 'Line one\nLine two\n');
  } finally {
    await smtp.close();
  }
});

test('Gmail: a subject with non-ASCII characters is encoded, and a long body is wrapped', () => {
  const message = buildMessage(CFG, { subject: 'Tarea lista ✓', text: 'ñ'.repeat(200) }, new Date('2026-01-02T03:04:05Z'));
  const subject = message.match(/^Subject: (.*)$/m)![1]!;
  assert.match(subject, /^=\?UTF-8\?B\?.+\?=$/);
  assert.equal(Buffer.from(subject.slice('=?UTF-8?B?'.length, -2), 'base64').toString(), 'Tarea lista ✓');
  assert.match(message, /^Date: Fri, 02 Jan 2026 03:04:05 GMT$/m);
  const lines = message.split('\r\n\r\n')[1]!.split('\r\n');
  assert.ok(lines.length > 1 && lines.every((l) => l.length <= 76));
});

test('Gmail: a failed task email carries an HTML version, escaped, with the text as fallback', () => {
  const email = formatEmail({ kind: 'failed', task: 'Fix <b>login</b> & "co"' });
  assert.ok(email.html?.includes('Fix &lt;b&gt;login&lt;/b&gt; &amp; &quot;co&quot;'));
  assert.ok(!email.html?.includes('<b>login</b>'));
  assert.equal(formatEmail({ kind: 'done', task: 'x' }).html, undefined);
  assert.match(email.text, /Reason:\nNo reason was recorded\./);
  const rich = formatEmail({
    kind: 'failed',
    task: 'Add login',
    detail: { prompt: 'Add a login page', reason: 'tests failed: 3 red', step: { title: 'Tests', role: 'Tester', attempt: 2, round: 1 }, branch: 'task/login', workdir: '/w/1', priority: 2 },
  });
  for (const part of [rich.text, rich.html!]) {
    for (const needle of ['Add login', 'Add a login page', 'tests failed: 3 red', 'Tests (Tester, round 1, attempt 2)', 'task/login']) assert.ok(part.includes(needle), needle);
  }
  assert.match(rich.text, /Suggested next steps:\n1\./);
  assert.match(rich.text, /already failed 2 attempts/);
  const message = buildMessage(CFG, email);
  assert.match(message, /^Content-Type: multipart\/alternative; boundary="(.+)"$/m);
  const types = [...message.matchAll(/^Content-Type: (text\/\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(types, ['text/plain', 'text/html']);
});

test('Gmail: a subject cannot inject headers', () => {
  const message = buildMessage(CFG, { subject: 'Hi\r\nBcc: someone@else.com', text: 'x' });
  assert.ok(!/^Bcc:/m.test(message));
});

test('Gmail: a rejected password is explained and never echoed', async () => {
  const smtp = await smtpServer(`535 5.7.8 Username and Password not accepted ${PASSWORD}`);
  try {
    const { result, logs } = await captureErrors(() => sendGmail(CFG, { subject: 'x', text: 'y' }, smtp.connect));
    assert.equal(result.ok, false);
    const error = result.ok ? '' : result.error;
    assert.match(error, /SMTP 535/);
    assert.match(error, /app password/i);
    assert.ok(!error.includes(PASSWORD) && !logs.includes(PASSWORD));
    assert.match(logs, /\[gmail\]/);
    assert.ok(!smtp.commands.includes('DATA'), 'nothing is sent after a failed sign-in');
  } finally {
    await smtp.close();
  }
});

test('Gmail: an unreachable server is returned and logged, never thrown', async () => {
  const smtp = await smtpServer();
  await smtp.close();
  const { result } = await captureErrors(() => sendGmail(CFG, { subject: 'x', text: 'y' }, smtp.connect));
  assert.equal(result.ok, false);
});

test('Gmail: an incomplete config makes no connection and does not throw', async () => {
  const connect: Connect = () => { throw new Error('must not connect'); };
  assert.deepEqual(await sendGmail(null, { subject: 'x', text: 'y' }, connect), { ok: false, error: 'not configured' });
  assert.deepEqual(await sendGmail({ ...CFG, appPassword: '' }, { subject: 'x', text: 'y' }, connect), { ok: false, error: 'not configured' });
});

test('Gmail: an email names the agent, step and task, on one line in the subject', () => {
  const approval = formatEmail({ kind: 'approval', agent: 'Code\nReviewer', step: 'review', task: 'Add login' });
  assert.equal(approval.subject, 'Agent pool: Code Reviewer needs your approval');
  assert.match(approval.text, /Code Reviewer \(review\) is waiting for your approval\./);
  assert.match(approval.text, /Task: Add login/);
  assert.equal(formatEmail({ kind: 'done', task: 'Add\nlogin' }).subject, 'Agent pool: task done: Add login');
  assert.equal(formatEmail({ kind: 'failed', task: 'Add login' }).subject, 'Agent pool: task failed: Add login');
  assert.ok(formatEmail({ kind: 'done', task: 'x'.repeat(500) }).subject.length <= 120);
});

test('Gmail: settings persist, an empty value clears, and the file is private', () => {
  const file = tempFile();
  const settings = new GmailSettings(file, {});
  assert.equal(settings.publicStatus().configured, false);
  settings.save({ user: ' me@gmail.com ', to: 'phone@example.com' });
  const again = new GmailSettings(file, {});
  assert.equal(again.publicStatus().user, 'me@gmail.com');
  assert.equal(again.publicStatus().to, 'phone@example.com');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  again.save({ to: '' });
  assert.equal(again.publicStatus().to, '');
  assert.equal(again.publicStatus().user, 'me@gmail.com');
});

test('Gmail: a bad address is rejected with its field', () => {
  const settings = new GmailSettings(tempFile(), {});
  for (const bad of ['me', 'me@', 'me@gmail', 'a b@gmail.com', 'me@gmail.com\nBcc: x@y.com']) {
    assert.throws(() => settings.save({ user: bad }), (err: unknown) => err instanceof GmailSettingsError && err.field === 'user');
  }
});

test('Gmail: the app password is never saved or exposed, and its spaces are ignored', () => {
  const file = tempFile();
  const env = { GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' };
  const settings = new GmailSettings(file, env);
  settings.save({ user: 'me@gmail.com' });
  assert.ok(!readFileSync(file, 'utf8').includes('abcd'));
  const status = settings.publicStatus();
  assert.equal(status.passwordConfigured, true);
  assert.ok(!JSON.stringify(status).includes('abcd'));
  assert.equal(settings.config()?.appPassword, PASSWORD);
  assert.equal(normalizePassword(' abcd efgh\tijkl mnop '), PASSWORD);
});

test('Gmail: the recipient is the account itself unless set, and nothing is sent without the password', () => {
  const settings = new GmailSettings(tempFile(), {});
  settings.save({ user: 'me@gmail.com' });
  assert.equal(settings.config(), null);
  assert.deepEqual(settings.publicStatus().missing, ['App password (set GMAIL_APP_PASSWORD)']);
  const withPassword = new GmailSettings(tempFile(), { GMAIL_USER: 'me@gmail.com', GMAIL_APP_PASSWORD: PASSWORD });
  assert.equal(withPassword.config()?.to, 'me@gmail.com');
  assert.equal(withPassword.config()?.host, 'smtp.gmail.com');
  assert.equal(withPassword.config()?.port, 465);
});

test('Gmail: environment variables win over saved values', () => {
  const resolved = resolveConfig({ user: 'saved@gmail.com', to: 'saved@example.com' }, { GMAIL_USER: 'env@gmail.com' });
  assert.equal(resolved.user, 'env@gmail.com');
  assert.equal(resolved.to, 'saved@example.com');
  assert.deepEqual(resolved.fromEnv, { user: true, to: false });
});

// ── The fan-out to every channel ────────────────────────────────────────────

function fakeScheduler() {
  const emitter = new EventEmitter();
  const scheduler = Object.assign(emitter, { steps: new Map<string, Step>(), tasks: new Map<string, Task>() });
  return { scheduler: scheduler as unknown as Scheduler, emitter };
}
const step = (status: Step['status']) => ({ id: 's1', taskId: 't1', role: 'reviewer', title: 'review', status }) as Step;
const task = (status: Task['status']) => ({ id: 't1', title: 'Add login', status }) as Task;

test('Notifications: each event reaches every channel once, and a failing channel does not stop the others', () => {
  const { scheduler, emitter } = fakeScheduler();
  (scheduler.tasks as Map<string, Task>).set('t1', task('active'));
  const seen: NotificationEvent[] = [];
  const broken: NotificationChannel = { notify() { throw new Error('boom'); } };
  const good: NotificationChannel = { notify: (e) => seen.push(e) };
  watchNotifications({ scheduler, nameOf: () => 'Code Reviewer', channels: [broken, good] });

  const orig = console.error;
  console.error = () => {};
  try {
    emitter.emit('step', step('awaiting_approval'));
    emitter.emit('step', step('awaiting_approval')); // a repeat is not news
    emitter.emit('task', task('done'));
    emitter.emit('task', task('done'));
  } finally {
    console.error = orig;
  }
  assert.deepEqual(seen, [
    { kind: 'approval', agent: 'Code Reviewer', step: 'review', task: 'Add login' },
    { kind: 'done', task: 'Add login' },
  ]);
});

test('Notifications: a failed task is sent; a cancelled one is not', () => {
  const { scheduler, emitter } = fakeScheduler();
  const seen: NotificationEvent[] = [];
  watchNotifications({ scheduler, nameOf: () => undefined, channels: [{ notify: (e) => seen.push(e) }] });
  const failedStep = { ...step('failed'), error: 'exit 1', attempt: 2, round: 0 } as Step;
  scheduler.steps.set('s1', failedStep);
  emitter.emit('task', task('active'));
  emitter.emit('task', { ...task('failed'), prompt: 'Add a login page', error: null, branch: 'task/login', workdir: '/w/1', priority: 2 } as Task);
  emitter.emit('task', task('active'));
  emitter.emit('task', task('cancelled'));
  assert.deepEqual(seen, [{
    kind: 'failed',
    task: 'Add login',
    detail: { prompt: 'Add a login page', reason: 'exit 1', step: { title: 'review', role: 'reviewer', attempt: 2, round: 0 }, branch: 'task/login', workdir: '/w/1', priority: 2 },
  }]);
});
