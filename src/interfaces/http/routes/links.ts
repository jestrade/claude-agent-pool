import { LinksError } from '../../../infrastructure/links.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function linksRoutes({ links }: AppContext): Route[] {
  return [
    { method: 'GET', path: '/api/links', handle: ({ res }) => json(res, 200, links.get()) },
    {
      method: 'POST',
      path: '/api/links',
      handle({ res, body }) {
        try {
          json(res, 200, links.save(body));
        } catch (err) {
          if (err instanceof LinksError) return json(res, 400, { error: err.message });
          throw err;
        }
      },
    },
  ];
}
