import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The WhatsApp settings: what is saved in data/whatsapp.json (never a token),
 * the environment variables that win over it, and the validation of each field.
 * The access token comes only from WHATSAPP_ACCESS_TOKEN: it is never saved,
 * logged or returned.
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
export type { Field as WhatsAppField };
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
export const NUMBER_ERROR = 'Use international format: + then 8 to 15 digits, e.g. +34600111222';

/** Strips spaces, dashes, dots, parentheses and a leading "whatsapp:". */
export function normalizeNumber(raw: string): string {
  return String(raw).trim().replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');
}

export function isE164(n: string): boolean {
  return E164.test(normalizeNumber(n));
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
