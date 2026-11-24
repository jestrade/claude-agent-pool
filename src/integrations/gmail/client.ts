import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import tls from 'node:tls';
import type { Email } from './messages.ts';
import type { GmailConfig } from './settings.ts';

/**
 * Email through Gmail's SMTP server (smtp.gmail.com, implicit TLS on port 465),
 * signed in with an app password. Like notify(), an email that could not be
 * sent never affects the pool.
 *
 * Node has no SMTP client, and the pool has no dependencies, so this speaks the
 * few commands it needs: EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA, QUIT. The
 * body goes as base64, which needs no line-length or dot-stuffing care.
 *
 * The app password comes only from GMAIL_APP_PASSWORD. It is never saved,
 * logged or returned.
 */

export type SendResult = { ok: true } | { ok: false; error: string };
export type Connect = (opts: { host: string; port: number }) => Socket;
const TIMEOUT_MS = 15_000;

const defaultConnect: Connect = ({ host, port }) => tls.connect({ host, port, servername: host });

/** What to tell the user about the errors people actually run into. */
const HINTS: Record<number, string> = {
  534: 'Gmail wants an app password. Turn on 2-Step Verification and create one in your Google Account (Security → App passwords).',
  535: 'Gmail rejected the address or the app password. Use an app password (not your normal one) from the same account, and check GMAIL_APP_PASSWORD.',
  550: 'The server refused the message. Check the recipient address and Gmail\'s daily sending limit.',
  421: 'Gmail is temporarily unavailable or limiting you. Try again later.',
};

class SmtpError extends Error {
  readonly code: number;
  constructor(code: number, text: string) {
    super(`SMTP ${text.replace(/\s+/g, ' ').trim()}`);
    this.code = code;
  }
}

const usable = (cfg: GmailConfig | null): cfg is GmailConfig => Boolean(cfg && cfg.user && cfg.to && cfg.appPassword);

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const wrap = (s: string) => s.replace(/.{1,76}/g, '$&\r\n').trimEnd();
/** A header value that is plain ASCII goes as is; anything else as an RFC 2047 encoded word. */
const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

/** The RFC 5322 message: headers, then the body as base64 (text only, or text and HTML as alternatives). */
export function buildMessage(cfg: GmailConfig, email: Email, now: Date = new Date()): string {
  const domain = cfg.user.split('@')[1] ?? 'localhost';
  const boundary = `=_pool_${randomUUID()}`;
  const part = (type: string, body: string) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', wrap(b64(body))];
  const common = [
    `From: Agent pool <${cfg.user}>`,
    `To: ${cfg.to}`,
    `Subject: ${header(email.subject.replace(/\s+/g, ' ').trim())}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  if (email.html === undefined) return [...common, ...part('text/plain', email.text)].join('\r\n');
  return [
    ...common,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    ...part('text/plain', email.text),
    `--${boundary}`,
    ...part('text/html', email.html),
    `--${boundary}--`,
  ].join('\r\n');
}

interface Reply { code: number; text: string }

/** The server's replies, one at a time. A multi-line reply (250-… then 250 …) is one reply. */
async function* replies(socket: Socket): AsyncGenerator<Reply> {
  let buffer = '';
  let lines: string[] = [];
  for await (const chunk of socket) {
    buffer += String(chunk);
    for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      lines.push(line);
      if (/^\d{3}( |$)/.test(line)) {
        yield { code: Number(line.slice(0, 3)), text: lines.join(' ') };
        lines = [];
      }
    }
  }
  throw new Error('the mail server closed the connection');
}

/** Sends one email. Never throws, and an incomplete config makes no connection. */
export async function sendGmail(cfg: GmailConfig | null, email: Email, connect: Connect = defaultConnect): Promise<SendResult> {
  if (!usable(cfg)) return { ok: false, error: 'not configured' };
  const scrub = (s: string) => (cfg.appPassword ? s.split(cfg.appPassword).join('***') : s);
  let socket: Socket | undefined;
  try {
    const conn = connect({ host: cfg.host, port: cfg.port });
    socket = conn;
    conn.setTimeout(TIMEOUT_MS, () => conn.destroy(new Error('timed out talking to the mail server')));
    const it = replies(conn);
    const read = async (...codes: number[]) => {
      const { value } = await it.next();
      if (!codes.includes(value.code)) throw new SmtpError(value.code, value.text);
    };
    const command = async (line: string, ...codes: number[]) => {
      conn.write(`${line}\r\n`);
      await read(...codes);
    };
    await read(220);
    await command('EHLO localhost', 250);
    await command(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.appPassword}`)}`, 235);
    await command(`MAIL FROM:<${cfg.user}>`, 250);
    await command(`RCPT TO:<${cfg.to}>`, 250, 251);
    await command('DATA', 354);
    conn.write(`${buildMessage(cfg, email)}\r\n.\r\n`);
    await read(250);
    conn.write('QUIT\r\n');
    return { ok: true };
  } catch (err) {
    const hint = err instanceof SmtpError && HINTS[err.code] ? ` ${HINTS[err.code]}` : '';
    const error = scrub(`${err instanceof Error ? err.message : String(err)}${hint}`);
    console.error(`[gmail] ${error}`);
    return { ok: false, error };
  } finally {
    socket?.destroy();
  }
}
