import { DEFAULT_LANGUAGE, type WhatsAppConfig } from './settings.ts';
import { clean } from './messages.ts';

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

export type SendResult = { ok: true } | { ok: false; error: string };
export type AccountResult = { ok: true; summary: string } | { ok: false; error: string };
const MAX_BODY = 1000;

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
