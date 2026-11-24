import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkAccount, messagePayload, sendWhatsApp } from '../src/integrations/whatsapp/client.ts';
import { formatApproval, formatDone, formatFailed } from '../src/integrations/whatsapp/messages.ts';
import { isE164, normalizeNumber, resolveConfig, SettingsError, WhatsAppSettings, type WhatsAppConfig } from '../src/integrations/whatsapp/settings.ts';
import { shouldNotifyDone, shouldNotifyFailed, shouldNotifyStep } from '../src/integrations/notifications.ts';

const TOKEN = 'EAAG-sekret-token-123';
const CFG: WhatsAppConfig = {
  phoneNumberId: '123456789012345', accessToken: TOKEN, to: '+34600111222', template: '', language: 'en_US', apiVersion: 'v25.0',
};
const TEMPLATE_CFG: WhatsAppConfig = { ...CFG, template: 'agent_pool_update' };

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

test('WhatsApp: free text goes to the Graph API messages endpoint with a bearer token', async () => {
  const { calls, fn } = recorder(() => new Response('{"messages":[{"id":"wamid.1"}]}', { status: 200 }));
  assert.deepEqual(await sendWhatsApp(CFG, 'Hello', fn), { ok: true });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, 'https://graph.facebook.com/v25.0/123456789012345/messages');
  assert.equal(init.method, 'POST');
  const headers = init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(String(init.body)), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '+34600111222',
    type: 'text', text: { preview_url: false, body: 'Hello' },
  });
  assert.ok(!url.includes(TOKEN), 'the token is never in the URL');
});

test('WhatsApp: with a template the text is its one body variable, on one line', async () => {
  const { calls, fn } = recorder(() => new Response('{}', { status: 200 }));
  await sendWhatsApp(TEMPLATE_CFG, 'Line one\n\n   line   two', fn);
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '+34600111222', type: 'template',
    template: {
      name: 'agent_pool_update',
      language: { code: 'en_US' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Line one line two' }] }],
    },
  });
  assert.equal((messagePayload({ ...TEMPLATE_CFG, language: 'es' }, 'x') as { template: { language: { code: string } } }).template.language.code, 'es');
});

test('WhatsApp: the API version can be set by environment, and a bad value is ignored', () => {
  assert.equal(resolveConfig({}, { WHATSAPP_API_VERSION: 'v24.0' }).apiVersion, 'v24.0');
  assert.equal(resolveConfig({}, { WHATSAPP_API_VERSION: '../evil' }).apiVersion, 'v25.0');
});

test('WhatsApp: the sending number is read with the Account Number API before a test', async () => {
  const ok = recorder(() => new Response(JSON.stringify({ id: '1', display_phone_number: '+1 555-0100', verified_name: "Jasper's", status: 'CONNECTED', quality_rating: 'GREEN' }), { status: 200 }));
  const result = await checkAccount(CFG, ok.fn);
  assert.deepEqual(result, { ok: true, summary: "Jasper's +1 555-0100 (CONNECTED, quality GREEN)" });
  assert.match(ok.calls[0]!.url, /^https:\/\/graph\.facebook\.com\/v25\.0\/123456789012345\?fields=display_phone_number,verified_name,status,quality_rating$/);
  assert.equal((ok.calls[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);

  const bad = recorder(() => new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token', code: 190 } }), { status: 401 }));
  const failed = await captureErrors(() => checkAccount(CFG, bad.fn));
  assert.equal(failed.result.ok, false);
  assert.match((failed.result as { error: string }).error, /Meta 401: Invalid OAuth access token \(code 190\).*expired/);
  assert.equal((await checkAccount(null, ok.fn)).ok, false);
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
  for (const key of ['phoneNumberId', 'accessToken', 'to'] as const) {
    const result = await sendWhatsApp({ ...CFG, [key]: '' }, 'x', fn);
    assert.equal(result.ok, false, key);
  }
  assert.equal((await sendWhatsApp(null, 'x', fn)).ok, false);
  assert.equal(calls.length, 0);
  assert.equal(new WhatsAppSettings(tempFile(), {}).config(), null);
});

test('WhatsApp: Meta errors and network failures are returned, logged, explained and never carry the token', async () => {
  const outside = recorder(() => new Response(JSON.stringify({ error: { message: 'Re-engagement message', code: 131047, error_data: { details: 'Message failed to send because more than 24 hours have passed.' } } }), { status: 400 }));
  const a = await captureErrors(() => sendWhatsApp(CFG, 'x', outside.fn));
  assert.equal(a.result.ok, false);
  assert.match((a.result as { error: string }).error, /Meta 400: Re-engagement message .*24 hours.*\(code 131047\).*template/);
  assert.match(a.logs, /\[whatsapp\] Meta 400/);

  const notJson = recorder(() => new Response('<html>oops</html>', { status: 503, statusText: 'Service Unavailable' }));
  const b = await captureErrors(() => sendWhatsApp(CFG, 'x', notJson.fn));
  assert.match((b.result as { error: string }).error, /Meta 503/);

  const echoing = recorder(() => new Response(JSON.stringify({ error: { message: `bad token ${TOKEN}`, code: 190 } }), { status: 401 }));
  const d = await captureErrors(() => sendWhatsApp(CFG, 'x', echoing.fn));

  const throwing = recorder(() => { throw new Error(`socket hang up with ${TOKEN}`); });
  const c = await captureErrors(() => sendWhatsApp(CFG, 'x', throwing.fn));
  assert.equal(c.result.ok, false);
  assert.match((c.result as { error: string }).error, /Could not reach Meta/);

  for (const r of [a, b, c, d]) {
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
  assert.throws(() => settings.save({ phoneNumberId: '+34600111222' }), (err: unknown) => err instanceof SettingsError && err.field === 'phoneNumberId');
  assert.throws(() => settings.save({ phoneNumberId: '../x' }), SettingsError);
  assert.throws(() => settings.save({ template: 'Has Spaces' }), (err: unknown) => err instanceof SettingsError && err.field === 'template');
  assert.throws(() => settings.save({ language: 'english' }), SettingsError);
});

test('WhatsApp: settings persist, and empty clears a field', () => {
  const file = tempFile();
  const first = new WhatsAppSettings(file, { WHATSAPP_ACCESS_TOKEN: TOKEN });
  const status = first.save({ phoneNumberId: ' 123456789012345 ', to: '+34 600 111 222' });
  assert.equal(status.configured, true);
  assert.equal(status.to, '+34600111222');
  assert.equal(status.language, 'en_US', 'the default language is shown');
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const again = new WhatsAppSettings(file, { WHATSAPP_ACCESS_TOKEN: TOKEN });
  assert.deepEqual(again.config(), CFG, 'saved values survive a restart');
  again.save({ template: 'agent_pool_update', language: 'es' });
  assert.deepEqual({ ...again.config()! }, { ...TEMPLATE_CFG, language: 'es' });
  again.save({ to: '' });
  assert.equal(again.config(), null);
  assert.equal(again.publicStatus().phoneNumberId, '123456789012345', 'absent fields are kept');
  assert.deepEqual(again.publicStatus().missing, ['Your WhatsApp number']);

  writeFileSync(file, '{not json');
  assert.equal(new WhatsAppSettings(file, {}).publicStatus().phoneNumberId, '', 'a corrupt file is tolerated');
});

test('WhatsApp: a file saved for the old provider is read without its fields, and rewritten without them', () => {
  const file = tempFile();
  new WhatsAppSettings(file, {}).save({ to: '+34600111222' });
  writeFileSync(file, JSON.stringify({ accountSid: 'ACold', from: 'whatsapp:+14155238886', to: '+34600111222' }));
  const settings = new WhatsAppSettings(file, { WHATSAPP_ACCESS_TOKEN: TOKEN });
  assert.equal(settings.publicStatus().to, '+34600111222');
  assert.deepEqual(settings.publicStatus().missing, ['Phone number ID']);
  settings.save({ phoneNumberId: '123456789012345' });
  assert.ok(!/ACold|accountSid|from/.test(readFileSync(file, 'utf8')));
});

test('WhatsApp: the access token is never saved or exposed', () => {
  const file = tempFile();
  const settings = new WhatsAppSettings(file, { WHATSAPP_ACCESS_TOKEN: TOKEN });
  const status = settings.save({ phoneNumberId: '123456789012345', to: '+34600111222', accessToken: 'typed' } as never);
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
  new WhatsAppSettings(file, {}).save({ phoneNumberId: '111111', to: '+34600111222', template: 'saved_template' });
  const env = {
    WHATSAPP_PHONE_NUMBER_ID: '123456789012345', AGENTS_POOL_WHATSAPP_TO: '+447700900123',
    WHATSAPP_TEMPLATE: 'agent_pool_update', WHATSAPP_TEMPLATE_LANGUAGE: 'es', WHATSAPP_ACCESS_TOKEN: TOKEN,
  };
  const settings = new WhatsAppSettings(file, env);
  assert.deepEqual(settings.config(), { phoneNumberId: '123456789012345', accessToken: TOKEN, to: '+447700900123', template: 'agent_pool_update', language: 'es', apiVersion: 'v25.0' });
  assert.deepEqual(settings.publicStatus().fromEnv, { phoneNumberId: true, to: true, template: true, language: true });
  const partial = resolveConfig({ phoneNumberId: '111111', to: '+34600111222' }, { AGENTS_POOL_WHATSAPP_TO: '+447700900123' });
  assert.deepEqual(partial.fromEnv, { phoneNumberId: false, to: true, template: false, language: false });
  assert.equal(partial.phoneNumberId, '111111');
  assert.equal(partial.to, '+447700900123');
});

test('a task that just failed is sent; cancelled and interrupted are not', () => {
  assert.equal(formatFailed('Add login'), 'Agent pool: task failed: Add login');
  assert.equal(shouldNotifyFailed('active', 'failed'), true);
  assert.equal(shouldNotifyFailed('failed', 'failed'), false);
  for (const s of ['done', 'cancelled', 'interrupted'] as const) assert.equal(shouldNotifyFailed('active', s), false, s);
});
