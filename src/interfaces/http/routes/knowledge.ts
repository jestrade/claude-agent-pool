import { documentThread } from '../../../application/director-chat.ts';
import { deleteEntry, listProjects, readEntry, setArchived } from '../../../infrastructure/knowledge.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function knowledgeRoutes({ pool, chat }: AppContext): Route[] {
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
      // The conversation with the Director about one document.
      method: 'GET',
      path: /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)\/chat$/,
      handle({ res, match }) {
        const [, key, file] = match!;
        if (readEntry(dir, key!, file!) === null) return json(res, 404, { error: 'Not found' });
        json(res, 200, { messages: pool.store.chat(200, documentThread(key!, file!)) });
      },
    },
    {
      method: 'POST',
      path: /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)\/chat$/,
      handle({ res, match, body }) {
        const [, key, file] = match!;
        if (readEntry(dir, key!, file!) === null) return json(res, 404, { error: 'Not found' });
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'Empty message' });
        chat.sendAboutDocument(text, key!, file!);
        json(res, 202, { ok: true });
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
