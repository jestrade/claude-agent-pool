import { checkAccount, sendWhatsApp } from '../../../integrations/whatsapp/client.ts';
import { TEST_MESSAGE } from '../../../integrations/whatsapp/messages.ts';
import { SettingsError } from '../../../integrations/whatsapp/settings.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function whatsappRoutes({ whatsapp }: AppContext): Route[] {
  return [
    { method: 'GET', path: '/api/whatsapp', handle: ({ res }) => json(res, 200, whatsapp.publicStatus()) },
    {
      method: 'POST',
      path: '/api/whatsapp',
      handle({ res, body }) {
        try {
          const field = (k: string) => (typeof body[k] === 'string' ? body[k] : undefined);
          return json(res, 200, whatsapp.save({ phoneNumberId: field('phoneNumberId'), to: field('to'), template: field('template'), language: field('language') }));
        } catch (err) {
          if (err instanceof SettingsError) return json(res, 400, { error: err.message, field: err.field });
          throw err;
        }
      },
    },
    {
      method: 'POST',
      path: '/api/whatsapp/test',
      async handle({ res }) {
        const cfg = whatsapp.config();
        if (!cfg) return json(res, 200, { ok: false, error: `Not configured. Missing: ${whatsapp.publicStatus().missing.join(', ')}` });
        // Read the number first: a wrong ID or token is then reported as such, not as a failed message.
        const account = await checkAccount(cfg);
        if (!account.ok) return json(res, 200, account);
        json(res, 200, { ...(await sendWhatsApp(cfg, TEST_MESSAGE)), account: account.summary });
      },
    },
  ];
}
