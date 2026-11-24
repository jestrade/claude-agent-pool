import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The Gmail settings: what is saved in data/gmail.json (never the password),
 * the environment variables that win over it, and the validation of each field.
 * The app password comes only from GMAIL_APP_PASSWORD: it is never saved,
 * logged or returned.
 */

export interface GmailConfig {
  /** The Gmail account that sends, and signs in with the app password. */
  user: string;
  /** Who receives the notifications (the account itself unless set). */
  to: string;
  appPassword: string;
  host: string;
  port: number;
}
/** What data/gmail.json holds. Never the password. */
export interface GmailSaved { user?: string; to?: string }
export type GmailField = keyof GmailSaved;
export interface GmailStatus {
  user: string;
  /** The recipient as set; empty means the account itself. */
  to: string;
  /** Whether GMAIL_APP_PASSWORD is set. Never the password itself. */
  passwordConfigured: boolean;
  fromEnv: Record<GmailField, boolean>;
  configured: boolean;
  /** What is still needed before an email can be sent. */
  missing: string[];
}

const FIELDS: GmailField[] = ['user', 'to'];
export const ENV_VARS: Record<GmailField | 'appPassword', string> = {
  user: 'GMAIL_USER',
  to: 'AGENTS_POOL_EMAIL_TO',
  appPassword: 'GMAIL_APP_PASSWORD',
};
export const SMTP_HOST = 'smtp.gmail.com';
export const SMTP_PORT = 465;
export const EMAIL_ERROR = 'Use a full email address, e.g. you@gmail.com';
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export function isEmail(value: string): boolean {
  return value.length <= 254 && EMAIL.test(value);
}

/** Google shows an app password in four groups of four letters; the spaces are not part of it. */
export function normalizePassword(raw: string): string {
  return String(raw).replace(/\s+/g, '');
}

/** Effective settings: each environment variable wins over the saved value. */
export function resolveConfig(saved: GmailSaved, env: NodeJS.ProcessEnv = process.env) {
  const fromEnv = {} as Record<GmailField, boolean>;
  const values = {} as Record<GmailField, string>;
  for (const f of FIELDS) {
    const e = env[ENV_VARS[f]]?.trim();
    fromEnv[f] = Boolean(e);
    values[f] = e || saved[f] || '';
  }
  return { ...values, appPassword: normalizePassword(env[ENV_VARS.appPassword] ?? ''), fromEnv };
}

/** A bad value in the settings form, with the field it belongs to. */
export class GmailSettingsError extends Error {
  readonly field: GmailField;
  constructor(message: string, field: GmailField) {
    super(message);
    this.field = field;
  }
}

/** The saved settings (data/gmail.json) plus the environment overrides. */
export class GmailSettings {
  private readonly file: string;
  private readonly env: NodeJS.ProcessEnv;
  private saved: GmailSaved;

  constructor(file: string, env: NodeJS.ProcessEnv = process.env) {
    this.file = file;
    this.env = env;
    this.saved = this.load();
  }

  private load(): GmailSaved {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      const out: GmailSaved = {};
      for (const f of FIELDS) if (typeof raw[f] === 'string' && raw[f]) out[f] = raw[f] as string;
      return out;
    } catch {
      return {}; // Missing or corrupt: start empty.
    }
  }

  /** The config to send with, or null when something is missing. */
  config(): GmailConfig | null {
    const { user, to, appPassword } = resolveConfig(this.saved, this.env);
    return user && appPassword ? { user, to: to || user, appPassword, host: SMTP_HOST, port: SMTP_PORT } : null;
  }

  /** What the board may see. It never holds the password. */
  publicStatus(): GmailStatus {
    const { user, to, appPassword, fromEnv } = resolveConfig(this.saved, this.env);
    const missing: string[] = [];
    if (!user) missing.push('Gmail address');
    if (!appPassword) missing.push(`App password (set ${ENV_VARS.appPassword})`);
    return { user, to, passwordConfigured: Boolean(appPassword), fromEnv, configured: missing.length === 0, missing };
  }

  /** Saves the fields given. An empty string clears that field; an absent one keeps it. */
  save(input: GmailSaved): GmailStatus {
    const next: GmailSaved = { ...this.saved };
    for (const f of FIELDS) {
      const raw = input[f];
      if (raw === undefined || raw === null) continue;
      const value = String(raw).trim();
      if (!value) {
        delete next[f];
        continue;
      }
      if (!isEmail(value)) throw new GmailSettingsError(EMAIL_ERROR, f);
      next[f] = value;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify({ user: next.user, to: next.to }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(this.file, 0o600);
    this.saved = next;
    return this.publicStatus();
  }
}
