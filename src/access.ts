import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const COOKIE = 'pool_token';

export interface AccessConfig {
  port: number;
  /** Extra host names (without port) the server answers to, e.g. the Tailscale name. */
  allowedHosts: string[];
  /** Secret that remote requests must present. Required when allowedHosts is not empty. */
  token: string | null;
}

export type Verdict =
  | { ok: true; setCookie?: string; redirect?: string }
  | { ok: false; status: 401 | 403; message: string };

interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of String(header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/**
 * Decides whether a request may use the server.
 * - Direct local requests (localhost) are accepted as before.
 * - Requests for an allowed remote host (reached through Tailscale) must carry the token,
 *   as a cookie. A `?token=` in the URL sets the cookie once and redirects to a clean URL.
 * - Anything else, and any cross-site Origin, is refused.
 */
export function createAccess(config: AccessConfig) {
  const local = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);
  const remote = new Set(config.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
  if (remote.size && !config.token) throw new Error('A token is required to allow remote hosts');

  return function check(req: RequestLike): Verdict {
    const host = String(req.headers.host ?? '').toLowerCase();
    const isLocal = local.has(host);
    const isRemote = remote.has(host.replace(/:\d+$/, ''));
    if (!isLocal && !isRemote) return { ok: false, status: 403, message: 'Host not allowed' };

    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(String(origin)).host.toLowerCase();
      } catch {
        /* falls through to refusal */
      }
      if (originHost !== host) return { ok: false, status: 403, message: 'Origin not allowed' };
    }
    if (isLocal) return { ok: true };

    const token = config.token!;
    const secure = String(req.headers['x-forwarded-proto'] ?? '') === 'https';
    const attrs = `Path=/; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 24 * 90}${secure ? '; Secure' : ''}`;

    const url = new URL(req.url ?? '/', `http://${host}`);
    const offered = url.searchParams.get('token');
    if (offered !== null) {
      if (!same(offered, token)) return { ok: false, status: 401, message: 'Invalid token' };
      url.searchParams.delete('token');
      return {
        ok: true,
        setCookie: `${COOKIE}=${encodeURIComponent(token)}; ${attrs}`,
        redirect: url.pathname + url.search,
      };
    }
    const cookie = cookieValue(req.headers.cookie as string | undefined, COOKIE);
    if (cookie && same(cookie, token)) return { ok: true };
    return { ok: false, status: 401, message: 'Open the access link printed by "npm run remote"' };
  };
}

/** The token from AGENTS_POOL_TOKEN, or one generated once and kept in a private file. */
export function loadToken(file: string, env: string | undefined = process.env.AGENTS_POOL_TOKEN): string {
  if (env && env.length >= 16) return env;
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= 16) return saved;
  } catch {
    /* first run */
  }
  const token = randomBytes(24).toString('base64url');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}
