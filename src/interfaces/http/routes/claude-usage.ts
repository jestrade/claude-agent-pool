import { buildReport } from '../../../integrations/claude-usage/source.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 3650;
const DAY_MS = 86_400_000;

/** `?days=` as a whole number from 0 to 3650; 0 means everything. Anything that is not a number falls back to the default. */
function daysFrom(url: string | undefined): number {
  const raw = new URL(url ?? '/', 'http://localhost').searchParams.get('days');
  const n = raw === null || raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_DAYS;
  return Math.min(MAX_DAYS, Math.max(0, Math.trunc(n)));
}

export function claudeUsageRoutes({ claudeUsage }: Pick<AppContext, 'claudeUsage'>, now: () => number = Date.now): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/claude-usage',
      async handle({ req, res }) {
        const days = daysFrom(req.url);
        try {
          const { sessions, skipped } = await claudeUsage.sessions(days === 0 ? 0 : now() - days * DAY_MS);
          return json(res, 200, { days, ...buildReport(sessions, skipped) });
        } catch (err) {
          return json(res, 502, { error: err instanceof Error ? err.message : String(err) });
        }
      },
    },
  ];
}
