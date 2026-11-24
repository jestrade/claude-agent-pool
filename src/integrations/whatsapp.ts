import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Step, Task } from '../domain/types.ts';

/**
 * WhatsApp messages through the Meta WhatsApp Business Cloud API, for when the
 * board is not in view: a step waiting for approval, and a task that finished
 * or failed. Like notify(), a message that could not be sent never affects the
 * pool.
 *
 * The access token comes only from WHATSAPP_ACCESS_TOKEN. It is never saved,
 * logged or returned. The other settings are saved in data/whatsapp.json, and
 * the environment variables win over them.
 *
 * Meta lets a business start a conversation only with an approved message
 * template; free text is delivered only within 24 hours of the user's last
 * message to the number. So the notification goes as a template (with the text
 * as its one variable) when a template is configured, and as free text when not.
 */

export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  /** Approved template with one body variable; empty sends free text. */
  template: string;
  language: string;
  apiVersion: string;
}
/** What data/whatsapp.json holds. Never a token. */
export interface WhatsAppSaved { phoneNumberId?: string; to?: string; template?: string; language?: string }
type Field = keyof WhatsAppSaved;
export interface WhatsAppStatus {
  phoneNumberId: string;
  to: string;
  template: string;
  language: string;
  /** Whether WHATSAPP_ACCESS_TOKEN is set. Never the token itself. */
  tokenConfigured: boolean;
  fromEnv: Record<Field, boolean>;
  configured: boolean;
  /** What is still needed before a message can be sent. */
  missing: string[];
}
export type SendResult = { ok: true } | { ok: false; error: string };
export type AccountResult = { ok: true; summary: string } | { ok: false; error: string };

const FIELDS: Field[] = ['phoneNumberId', 'to', 'template', 'language'];
export const ENV_VARS: Record<Field | 'accessToken', string> = {
  phoneNumberId: 'WHATSAPP_PHONE_NUMBER_ID',
  to: 'AGENTS_POOL_WHATSAPP_TO',
  template: 'WHATSAPP_TEMPLATE',
  language: 'WHATSAPP_TEMPLATE_LANGUAGE',
  accessToken: 'WHATSAPP_ACCESS_TOKEN',
};
const LABELS: Record<Field | 'accessToken', string> = {
  phoneNumberId: 'Phone number ID',
  to: 'Your WhatsApp number',
  template: 'Template',
  language: 'Template language',
  accessToken: 'Access token (set WHATSAPP_ACCESS_TOKEN)',
};

export const DEFAULT_API_VERSION = 'v25.0';
export const DEFAULT_LANGUAGE = 'en_US';
const E164 = /^\+\d{8,15}$/;
const PHONE_ID = /^\d{5,25}$/;
const TEMPLATE = /^[a-z0-9_]{1,512}$/;
const LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
const VERSION = /^v\d{1,2}\.\d{1,2}$/;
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
  values.to = values.to && normalizeNumber(values.to);
  const accessToken = env[ENV_VARS.accessToken]?.trim() ?? '';
  const version = env.WHATSAPP_API_VERSION?.trim() ?? '';
  const apiVersion = VERSION.test(version) ? version : DEFAULT_API_VERSION;
  return { ...values, accessToken, apiVersion, fromEnv };
}

const graph = (cfg: WhatsAppConfig, path: string) =>
  `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}${path}`;

/** What to tell the user about the errors people actually run into. */
const HINTS: Record<number, string> = {
  190: 'The access token is invalid or expired. Create a new one (a system user token does not expire).',
  131030: 'The number is not in the allowed recipients list. With the test number, add and verify it in the API Setup page.',
  131047: 'More than 24 hours since you last wrote to this number. Set an approved template so the message can start the conversation.',
  132000: 'The template must have exactly one variable in its body, {{1}}.',
  132001: 'That template does not exist in that language. Check its name and language.',
};

async function metaError(res: Response, scrub: (s: string) => string): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: { message?: unknown; code?: unknown; error_subcode?: unknown; error_data?: { details?: unknown } } } | null;
  const e = data?.error;
  const detail = typeof e?.message === 'string' ? e.message : res.statusText || 'request failed';
  const extra = typeof e?.error_data?.details === 'string' && e.error_data.details !== detail ? ` ${e.error_data.details}` : '';
  const code = e?.code != null ? ` (code ${String(e.code)}${e.error_subcode != null ? `/${String(e.error_subcode)}` : ''})` : '';
  const hint = typeof e?.code === 'number' && HINTS[e.code] ? ` ${HINTS[e.code]}` : '';
  return scrub(`Meta ${res.status}: ${detail}${extra}${code}${hint}`);
}

const usable = (cfg: WhatsAppConfig | null): cfg is WhatsAppConfig => Boolean(cfg && cfg.phoneNumberId && cfg.accessToken && cfg.to);

/** The JSON body of the message: a template with the text as its variable, or free text. */
export function messagePayload(cfg: WhatsAppConfig, text: string) {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: cfg.to };
  if (cfg.template) {
    return {
      ...base,
      type: 'template',
      template: {
        name: cfg.template,
        language: { code: cfg.language || DEFAULT_LANGUAGE },
        components: [{ type: 'body', parameters: [{ type: 'text', text: clean(text).slice(0, MAX_BODY) }] }],
      },
    };
  }
  return { ...base, type: 'text', text: { preview_url: false, body: text.slice(0, MAX_BODY) } };
}

/** Sends one message. Never throws, and an incomplete config makes no request. */
export async function sendWhatsApp(cfg: WhatsAppConfig | null, text: string, fetchFn: typeof fetch = fetch): Promise<SendResult> {
  if (!usable(cfg)) return { ok: false, error: 'not configured' };
  const scrub = (s: string) => (cfg.accessToken ? s.split(cfg.accessToken).join('***') : s);
  try {
    const res = await fetchFn(graph(cfg, '/messages'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(messagePayload(cfg, text)),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true };
    const error = await metaError(res, scrub);
    console.error(`[whatsapp] ${error}`);
    return { ok: false, error };
  } catch (err) {
    const error = scrub(`Could not reach Meta: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`[whatsapp] ${error}`);
    return { ok: false, error };
  }
}

/** Reads the sending number (WhatsApp Account Number API) to check the ID and the token before a test. */
export async function checkAccount(cfg: WhatsAppConfig | null, fetchFn: typeof fetch = fetch): Promise<AccountResult> {
  if (!usable(cfg)) return { ok: false, error: 'not configured' };
  const scrub = (s: string) => (cfg.accessToken ? s.split(cfg.accessToken).join('***') : s);
  try {
    const res = await fetchFn(graph(cfg, '?fields=display_phone_number,verified_name,status,quality_rating'), {
      headers: { Authorization: `Bearer ${cfg.accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, error: await metaError(res, scrub) };
    const d = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const parts = [d.verified_name, d.display_phone_number].filter((x): x is string => typeof x === 'string' && x !== '');
    const state = [d.status, d.quality_rating && d.quality_rating !== 'NA' ? `quality ${String(d.quality_rating)}` : ''].filter((x) => typeof x === 'string' && x).join(', ');
    return { ok: true, summary: `${parts.join(' ') || 'number found'}${state ? ` (${state})` : ''}` };
  } catch (err) {
    return { ok: false, error: scrub(`Could not reach Meta: ${err instanceof Error ? err.message : String(err)}`) };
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

const CHECKS: Record<Field, [RegExp, string]> = {
  phoneNumberId: [PHONE_ID, 'The phone number ID is only digits (not the phone number itself), e.g. 123456789012345'],
  to: [E164, NUMBER_ERROR],
  template: [TEMPLATE, 'A template name has lowercase letters, digits and underscores, e.g. agent_pool_update'],
  language: [LANGUAGE, 'Use a language code like en_US or es'],
};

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
      for (const f of FIELDS) if (typeof raw[f] === 'string' && raw[f]) out[f] = raw[f] as string; // fields of the old provider are ignored
      return out;
    } catch {
      return {}; // Missing or corrupt: start empty.
    }
  }

  /** The config to send with, or null when something is missing. */
  config(): WhatsAppConfig | null {
    const { phoneNumberId, to, template, language, accessToken, apiVersion } = resolveConfig(this.saved, this.env);
    return phoneNumberId && to && accessToken
      ? { phoneNumberId, to, template, language: language || DEFAULT_LANGUAGE, accessToken, apiVersion }
      : null;
  }

  /** What the board may see. It never holds the token. */
  publicStatus(): WhatsAppStatus {
    const { phoneNumberId, to, template, language, accessToken, fromEnv } = resolveConfig(this.saved, this.env);
    const present = { phoneNumberId, to, accessToken };
    const missing = (['phoneNumberId', 'to', 'accessToken'] as const).filter((k) => !present[k]).map((k) => LABELS[k]);
    return {
      phoneNumberId,
      to,
      template,
      language: language || DEFAULT_LANGUAGE,
      tokenConfigured: Boolean(accessToken),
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
      const value = f === 'to' ? normalizeNumber(String(raw)) : String(raw).trim();
      if (!value) {
        delete next[f];
        continue;
      }
      const [pattern, message] = CHECKS[f];
      if (!pattern.test(value)) throw new SettingsError(message, f);
      next[f] = value;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const data = JSON.stringify(
      { phoneNumberId: next.phoneNumberId, to: next.to, template: next.template, language: next.language },
      null,
      2,
    );
    writeFileSync(this.file, `${data}\n`, { mode: 0o600 });
    chmodSync(this.file, 0o600);
    this.saved = next;
    return this.publicStatus();
  }
}
