import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  formatApproval, formatDone, formatFailed, isE164, normalizeNumber, resolveConfig, sendWhatsApp, SettingsError,
  shouldNotifyDone, shouldNotifyFailed, shouldNotifyStep, WhatsAppSettings, type WhatsAppConfig,
} from '../src/whatsapp.ts';

const TOKEN = 'sekret-token-123';
const CFG: WhatsAppConfig = { accountSid: 'AC123', authToken: TOKEN, from: '+14155238886', to: '+34600111222' };

function recorder(response: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return response();
  }) as unknown as typeof fetch;
  return { calls, fn };
}

/** Runs fn with console.error captured. */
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

const tempFile = () => join(mkdtempSync(join(tmpdir(), 'wa-')), 'data', 'whatsapp.json');

test('WhatsApp: the request to Twilio has the documented shape', async () => {
  const { calls, fn } = recorder(() => new Response('{"sid":"SM1"}', { status: 201 }));
  assert.deepEqual(await sendWhatsApp(CFG, 'Hello', fn), { ok: true });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
  assert.equal(init.method, 'POST');
  const headers = init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Basic ${Buffer.from(`AC123:${TOKEN}`).toString('base64')}`);
  assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(String(init.body));
  assert.equal(form.get('From'), 'whatsapp:+14155238886');
  assert.equal(form.get('To'), 'whatsapp:+34600111222');
  assert.equal(form.get('Body'), 'Hello');
  assert.match(String(init.body), /To=whatsapp%3A%2B34600111222/, 'the + is URL-encoded');
});

test('WhatsApp: the whatsapp: prefix is not duplicated', async () => {
  const { calls, fn } = recorder(() => new Response('{}', { status: 201 }));
  await sendWhatsApp({ ...CFG, from: 'whatsapp:+14155238886', to: 'whatsapp:+34600111222' }, 'x', fn);
  const form = new URLSearchParams(String(calls[0]!.init.body));
  assert.equal(form.get('From'), 'whatsapp:+14155238886');
  assert.equal(form.get('To'), 'whatsapp:+34600111222');
});

test('WhatsApp: message formatting names the agent, step and task, collapsed and capped', () => {
  const approval = formatApproval('Ada', 'Specification', 'Add login');
  assert.equal(approval, 'Agent pool: Ada (Specification) needs your approval. Task: Add login');
  assert.equal(formatDone('Add login'), 'Agent pool: task done: Add login');
  const multi = formatDone('Line one\n\n  line   two');
  assert.equal(multi, 'Agent pool: task done: Line one line two');
  assert.ok(formatApproval('A', 'B', 'x'.repeat(2000)).length <= 300);
  assert.ok(formatDone('y'.repeat(2000)).length <= 300);
});

test('WhatsApp: only a new approval and a finished running task trigger a message', () => {
  assert.equal(shouldNotifyStep('running', 'awaiting_approval'), true);
  assert.equal(shouldNotifyStep(undefined, 'awaiting_approval'), true);
  assert.equal(shouldNotifyStep('awaiting_approval', 'awaiting_approval'), false, 'a repeated event does not resend');
  assert.equal(shouldNotifyStep('running', 'done'), false);
  assert.equal(shouldNotifyDone('active', 'done'), true);
  assert.equal(shouldNotifyDone('done', 'done'), false);
  assert.equal(shouldNotifyDone(undefined, 'done'), false);
  for (const s of ['failed', 'cancelled', 'interrupted', 'active'] as const) assert.equal(shouldNotifyDone('active', s), false, s);
});

test('WhatsApp: an incomplete config makes no request and does not throw', async () => {
  const { calls, fn } = recorder(() => new Response('{}', { status: 201 }));
  for (const key of ['accountSid', 'authToken', 'from', 'to'] as const) {
    const result = await sendWhatsApp({ ...CFG, [key]: '' }, 'x', fn);
    assert.equal(result.ok, false, key);
  }
  assert.equal((await sendWhatsApp(null, 'x', fn)).ok, false);
  assert.equal(calls.length, 0);
  assert.equal(new WhatsAppSettings(tempFile(), {}).config(), null);
});

test('WhatsApp: Twilio errors and network failures are returned, logged and never carry the token', async () => {
  const unauthorized = recorder(() => new Response(JSON.stringify({ code: 20003, message: 'Authenticate' }), { status: 401 }));
  const a = await captureErrors(() => sendWhatsApp(CFG, 'x', unauthorized.fn));
  assert.equal(a.result.ok, false);
  assert.match((a.result as { error: string }).error, /Twilio 401: Authenticate \(code 20003\)/);
  assert.match(a.logs, /\[whatsapp\] Twilio 401/);

  const notJson = recorder(() => new Response('<html>oops</html>', { status: 503, statusText: 'Service Unavailable' }));
  const b = await captureErrors(() => sendWhatsApp(CFG, 'x', notJson.fn));
  assert.match((b.result as { error: string }).error, /Twilio 503/);

  const throwing = recorder(() => { throw new Error(`socket hang up with ${TOKEN}`); });
  const c = await captureErrors(() => sendWhatsApp(CFG, 'x', throwing.fn));
  assert.equal(c.result.ok, false);
  assert.match((c.result as { error: string }).error, /Could not reach Twilio/);

  for (const r of [a, b, c]) {
    assert.ok(!JSON.stringify(r.result).includes(TOKEN));
    assert.ok(!r.logs.includes(TOKEN));
  }
});

test('WhatsApp: numbers are validated as E.164 after normalization', () => {
  assert.equal(isE164('+34600111222'), true);
  assert.equal(isE164('+1 (415) 523-8886'), true);
  assert.equal(isE164('whatsapp:+14155238886'), true);
  assert.equal(normalizeNumber('whatsapp:+1 (415) 523-8886'), '+14155238886');
  for (const bad of ['600111222', '+123', '+1234567890123456', 'abc', '']) assert.equal(isE164(bad), false, bad);

  const settings = new WhatsAppSettings(tempFile(), {});
  assert.throws(() => settings.save({ to: '600111222' }), (err: unknown) => err instanceof SettingsError && err.field === 'to');
  assert.throws(() => settings.save({ from: 'nope' }), SettingsError);
  assert.throws(() => settings.save({ accountSid: 'AC/../x' }), SettingsError);
});

test('WhatsApp: settings persist, and empty clears a field', () => {
  const file = tempFile();
  const first = new WhatsAppSettings(file, { TWILIO_AUTH_TOKEN: TOKEN });
  const status = first.save({ accountSid: ' AC123 ', from: 'whatsapp:+14155238886', to: '+34 600 111 222' });
  assert.equal(status.configured, true);
  assert.equal(status.to, '+34600111222');
  assert.equal(status.from, 'whatsapp:+14155238886');
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const again = new WhatsAppSettings(file, { TWILIO_AUTH_TOKEN: TOKEN });
  assert.deepEqual(again.config(), CFG, 'saved values survive a restart');
  again.save({ to: '' });
  assert.equal(again.config(), null);
  assert.equal(again.publicStatus().accountSid, 'AC123', 'absent fields are kept');
  assert.deepEqual(again.publicStatus().missing, ['Your WhatsApp number']);

  writeFileSync(file, '{not json');
  assert.equal(new WhatsAppSettings(file, {}).publicStatus().accountSid, '', 'a corrupt file is tolerated');
});

test('WhatsApp: the Auth Token is never saved or exposed', () => {
  const file = tempFile();
  const settings = new WhatsAppSettings(file, { TWILIO_AUTH_TOKEN: TOKEN });
  const status = settings.save({ accountSid: 'AC123', from: '+14155238886', to: '+34600111222', authToken: 'typed' } as never);
  assert.equal(status.tokenConfigured, true);
  assert.ok(!JSON.stringify(status).includes(TOKEN));
  assert.ok(!Object.keys(status).some((k) => /token/i.test(k) && k !== 'tokenConfigured'));
  const onDisk = readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes(TOKEN));
  assert.ok(!onDisk.includes('typed'));
  assert.ok(!/token/i.test(onDisk));
  assert.equal(new WhatsAppSettings(file, {}).publicStatus().tokenConfigured, false);
});

test('WhatsApp: environment variables win over saved values', () => {
  const file = tempFile();
  new WhatsAppSettings(file, {}).save({ accountSid: 'ACsaved', from: '+10000000000', to: '+34600111222' });
  const env = { TWILIO_ACCOUNT_SID: 'ACenv', TWILIO_WHATSAPP_FROM: 'whatsapp:+14155238886', AGENTS_POOL_WHATSAPP_TO: '+447700900123', TWILIO_AUTH_TOKEN: TOKEN };
  const settings = new WhatsAppSettings(file, env);
  assert.deepEqual(settings.config(), { accountSid: 'ACenv', authToken: TOKEN, from: '+14155238886', to: '+447700900123' });
  assert.deepEqual(settings.publicStatus().fromEnv, { accountSid: true, from: true, to: true });
  const partial = resolveConfig({ accountSid: 'ACsaved', to: '+34600111222' }, { AGENTS_POOL_WHATSAPP_TO: '+447700900123' });
  assert.deepEqual(partial.fromEnv, { accountSid: false, from: false, to: true });
  assert.equal(partial.accountSid, 'ACsaved');
  assert.equal(partial.to, '+447700900123');
});

test('a task that just failed is sent; cancelled and interrupted are not', () => {
  assert.equal(formatFailed('Add login'), 'Agent pool: task failed: Add login');
  assert.equal(shouldNotifyFailed('active', 'failed'), true);
  assert.equal(shouldNotifyFailed('failed', 'failed'), false);
  for (const s of ['done', 'cancelled', 'interrupted'] as const) assert.equal(shouldNotifyFailed('active', s), false, s);
});
