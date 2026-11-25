import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

const DEFAULT_MONTHS = 6;
const MAX_MONTHS = 24;

/** `?months=` as a whole number from 1 to 24; anything else that is not a number falls back to the default. */
function monthsFrom(url: string | undefined): number {
  const raw = new URL(url ?? '/', 'http://localhost').searchParams.get('months');
  const n = raw === null || raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MONTHS;
  return Math.min(MAX_MONTHS, Math.max(1, Math.trunc(n)));
}

export function billingRoutes({ billing }: AppContext): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/billing',
      async handle({ req, res }) {
        if (!billing) return json(res, 200, { configured: false, projects: [] });
        try {
          return json(res, 200, { configured: true, projects: await billing.costs(monthsFrom(req.url)) });
        } catch (err) {
          return json(res, 502, { configured: true, projects: [], error: err instanceof Error ? err.message : String(err) });
        }
      },
    },
  ];
}
