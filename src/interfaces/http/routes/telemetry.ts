import { buildTelemetry } from '../../../application/telemetry.ts';
import { listProjects } from '../../../infrastructure/knowledge.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function telemetryRoutes({ pool }: Pick<AppContext, 'pool'>): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/telemetry',
      handle({ req, res }) {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const from = params.get('from') ?? undefined;
        const to = params.get('to') ?? undefined;
        if ((from && !DAY.test(from)) || (to && !DAY.test(to))) return json(res, 400, { error: 'Dates must look like 2026-11-26.' });
        if (from && to && from > to) return json(res, 400, { error: 'The start date is after the end date.' });
        json(res, 200, buildTelemetry({
          tasks: [...pool.scheduler.tasks.values()],
          steps: [...pool.scheduler.steps.values()],
          projects: listProjects(pool.knowledgeDir),
        }, { from, to }));
      },
    },
  ];
}
