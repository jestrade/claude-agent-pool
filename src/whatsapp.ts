import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Step, Task } from './types.ts';

/**
 * WhatsApp messages through Twilio, for when the board is not in view: a step
 * waiting for approval and a finished task. Like notify(), a message that
 * could not be sent never affects the pool.
 *
 * The Auth Token comes only from TWILIO_AUTH_TOKEN. It is never saved, logged
 * or returned. The other settings are saved in data/whatsapp.json, and the
 * environment variables win over them.
 */

export interface WhatsAppConfig { accountSid: string; authToken: string; from: string; to: string }
/** What data/whatsapp.json holds. Never a token. */
export interface WhatsAppSaved { accountSid?: string; from?: string; to?: string }
type Field = keyof WhatsAppSaved;
export interface WhatsAppStatus {
  accountSid: string;
  from: string;
  to: string;
  /** Whether TWILIO_AUTH_TOKEN is set. Never the token itself. */
  tokenConfigured: boolean;
  fromEnv: Record<Field, boolean>;
  configured: boolean;
  /** What is still needed before a message can be sent. */
  missing: string[];
}
export type SendResult = { ok: true } | { ok: false; error: string };

const FIELDS: Field[] = ['accountSid', 'from', 'to'];
export const ENV_VARS: Record<Field | 'authToken', string> = {
  accountSid: 'TWILIO_ACCOUNT_SID',
  from: 'TWILIO_WHATSAPP_FROM',
  to: 'AGENTS_POOL_WHATSAPP_TO',
  authToken: 'TWILIO_AUTH_TOKEN',
};
const LABELS: Record<Field | 'authToken', string> = {
  accountSid: 'Account SID',
  from: 'Sender',
  to: 'Your WhatsApp number',
  authToken: 'Auth Token (set TWILIO_AUTH_TOKEN)',
};

const E164 = /^\+\d{8,15}$/;
const SID = /^[A-Za-z0-9]{1,64}$/;
const MAX_BODY = 1000;
const MAX_TEXT = 300;
export const NUMBER_ERROR = 'Use international format: + then 8 to 15 digits, e.g. +34600111222';

/** Strips spaces, dashes, dots, parentheses and a leading "whatsapp:". */
export function normalizeNumber(raw: string): string {
  return String(raw).trim().replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');
}

export function isE164(n: string): boolean {
  return E164.test(normalizeNumber(n));
}

const withPrefix = (n: string) => `whatsapp:${normalizeNumber(n)}`;
const clean = (s: string) => String(s).replace(/\s+/g, ' ').trim();
const cap = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

export function formatApproval(agent: string, step: string, task: string): string {
  const head = `Agent pool: ${clean(agent)} (${clean(step)}) needs your approval.`;
  return cap(task ? `${head} Task: ${clean(task)}` : head);
}

export function formatDone(task: string): string {
  return cap(`Agent pool: task done: ${clean(task)}`);
}

export function formatFailed(task: string): string {
  return cap(`Agent pool: task failed: ${clean(task)}`);
}

export const TEST_MESSAGE = 'Agent pool: test message. WhatsApp notifications are working.';

/** A step has just started waiting for approval (not a repeat of the same status). */
export function shouldNotifyStep(before: Step['status'] | undefined, status: Step['status']): boolean {
  return status === 'awaiting_approval' && before !== 'awaiting_approval';
}

/** A running task has just failed. Cancelled (by the user) and interrupted (server stop) do not count. */
export function shouldNotifyFailed(before: Task['status'] | undefined, status: Task['status']): boolean {
  return before === 'active' && status === 'failed';
}

/** A running task has just finished well. Failed, cancelled and interrupted do not count. */
export function shouldNotifyDone(before: Task['status'] | undefined, status: Task['status']): boolean {
  return before === 'active' && status === 'done';
}

/** Effective settings: each environment variable wins over the saved value. */
export function resolveConfig(saved: WhatsAppSaved, env: NodeJS.ProcessEnv = process.env) {
  const fromEnv = {} as Record<Field, boolean>;
  const values = {} as Record<Field, string>;
  for (const f of FIELDS) {
    const e = env[ENV_VARS[f]]?.trim();
    fromEnv[f] = Boolean(e);
    values[f] = e || saved[f] || '';
  }
  values.from = values.from && normalizeNumber(values.from);
  values.to = values.to && normalizeNumber(values.to);
  const authToken = env[ENV_VARS.authToken]?.trim() ?? '';
  return { ...values, authToken, fromEnv };
}

/** Sends one message. Never throws, and an incomplete config makes no request. */
export async function sendWhatsApp(cfg: WhatsAppConfig | null, body: string, fetchFn: typeof fetch = fetch): Promise<SendResult> {
  if (!cfg || !cfg.accountSid || !cfg.authToken || !cfg.from || !cfg.to) return { ok: false, error: 'not configured' };
  const scrub = (s: string) => (cfg.authToken ? s.split(cfg.authToken).join('***') : s);
  try {
    const sid = cfg.accountSid;
    const res = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${cfg.authToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ From: withPrefix(cfg.from), To: withPrefix(cfg.to), Body: body.slice(0, MAX_BODY) }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true };
    const data = (await res.json().catch(() => null)) as { message?: unknown; code?: unknown } | null;
    const detail = typeof data?.message === 'string' ? data.message : res.statusText || 'request failed';
    const code = data?.code != null ? ` (code ${String(data.code)})` : '';
    const error = scrub(`Twilio ${res.status}: ${detail}${code}`);
    console.error(`[whatsapp] ${error}`);
    return { ok: false, error };
  } catch (err) {
    const error = scrub(`Could not reach Twilio: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`[whatsapp] ${error}`);
    return { ok: false, error };
  }
}

/** A bad value in the settings form, with the field it belongs to. */
export class SettingsError extends Error {
  readonly field: Field;
  constructor(message: string, field: Field) {
    super(message);
    this.field = field;
  }
}

/** The saved settings (data/whatsapp.json) plus the environment overrides. */
export class WhatsAppSettings {
  private readonly file: string;
  private readonly env: NodeJS.ProcessEnv;
  private saved: WhatsAppSaved;

  constructor(file: string, env: NodeJS.ProcessEnv = process.env) {
    this.file = file;
    this.env = env;
    this.saved = this.load();
  }

  private load(): WhatsAppSaved {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      const out: WhatsAppSaved = {};
      for (const f of FIELDS) if (typeof raw[f] === 'string' && raw[f]) out[f] = raw[f] as string;
      return out;
    } catch {
      return {}; // Missing or corrupt: start empty.
    }
  }

  /** The config to send with, or null when something is missing. */
  config(): WhatsAppConfig | null {
    const { accountSid, from, to, authToken } = resolveConfig(this.saved, this.env);
    return accountSid && from && to && authToken ? { accountSid, from, to, authToken } : null;
  }

  /** What the board may see. It never holds the token. */
  publicStatus(): WhatsAppStatus {
    const { accountSid, from, to, authToken, fromEnv } = resolveConfig(this.saved, this.env);
    const present = { accountSid, from, to, authToken };
    const missing = (['accountSid', 'from', 'to', 'authToken'] as const).filter((k) => !present[k]).map((k) => LABELS[k]);
    return {
      accountSid,
      from: from && withPrefix(from),
      to,
      tokenConfigured: Boolean(authToken),
      fromEnv,
      configured: missing.length === 0,
      missing,
    };
  }

  /** Saves the fields given. An empty string clears that field; an absent one keeps it. */
  save(input: WhatsAppSaved): WhatsAppStatus {
    const next: WhatsAppSaved = { ...this.saved };
    for (const f of FIELDS) {
      const raw = input[f];
      if (raw === undefined || raw === null) continue;
      const value = f === 'accountSid' ? String(raw).trim() : normalizeNumber(String(raw));
      if (!value) {
        delete next[f];
        continue;
      }
      if (f === 'accountSid' && !SID.test(value)) throw new SettingsError('The Account SID has only letters and digits, e.g. AC0123…', f);
      if (f === 'to' && !E164.test(value)) throw new SettingsError(NUMBER_ERROR, f);
      if (f === 'from' && !E164.test(value)) throw new SettingsError(`Sender: ${NUMBER_ERROR.replace('Use', 'use')}`, f);
      next[f] = value;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const data = JSON.stringify({ accountSid: next.accountSid, from: next.from, to: next.to }, null, 2);
    writeFileSync(this.file, `${data}\n`, { mode: 0o600 });
    chmodSync(this.file, 0o600);
    this.saved = next;
    return this.publicStatus();
  }
}
