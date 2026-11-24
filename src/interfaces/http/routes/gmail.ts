import { sendGmail } from '../../../integrations/gmail/client.ts';
import { TEST_EMAIL } from '../../../integrations/gmail/messages.ts';
import { GmailSettingsError } from '../../../integrations/gmail/settings.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function gmailRoutes({ gmail }: AppContext): Route[] {
  return [
    { method: 'GET', path: '/api/gmail', handle: ({ res }) => json(res, 200, gmail.publicStatus()) },
    {
      method: 'POST',
      path: '/api/gmail',
      handle({ res, body }) {
        try {
          const field = (k: string) => (typeof body[k] === 'string' ? body[k] : undefined);
          return json(res, 200, gmail.save({ user: field('user'), to: field('to') }));
        } catch (err) {
          if (err instanceof GmailSettingsError) return json(res, 400, { error: err.message, field: err.field });
          throw err;
        }
      },
    },
    {
      method: 'POST',
      path: '/api/gmail/test',
      async handle({ res }) {
        const cfg = gmail.config();
        if (!cfg) return json(res, 200, { ok: false, error: `Not configured. Missing: ${gmail.publicStatus().missing.join(', ')}` });
        json(res, 200, { ...(await sendGmail(cfg, TEST_EMAIL)), to: cfg.to });
      },
    },
  ];
}
