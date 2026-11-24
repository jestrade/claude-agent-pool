import { deleteEntry, listProjects, readEntry, setArchived } from '../../../infrastructure/knowledge.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function knowledgeRoutes({ pool }: AppContext): Route[] {
  const dir = pool.knowledgeDir;
  return [
    { method: 'GET', path: '/api/knowledge', handle: ({ res }) => json(res, 200, { projects: listProjects(dir) }) },
    {
      method: 'GET',
      path: /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)$/,
      handle({ res, match }) {
        const markdown = readEntry(dir, match![1]!, match![2]!);
        return markdown === null ? json(res, 404, { error: 'Not found' }) : json(res, 200, { markdown });
      },
    },
    {
      method: 'POST',
      path: /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)\/(archive|restore|delete)$/,
      handle({ res, match }) {
        const [, key, file, action] = match!;
        const done = action === 'delete' ? deleteEntry(dir, key!, file!) : setArchived(dir, key!, file!, action === 'archive');
        if (!done) return json(res, 404, { error: 'Not found' });
        json(res, 200, { projects: listProjects(dir) });
      },
    },
  ];
}
