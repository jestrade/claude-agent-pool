import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

const PATH = /^\/api\/tasks\/([^/]+)\/chat$/;

/** The conversation with the Director about one failed task. */
export function taskChatRoutes({ pool, chat }: AppContext): Route[] {
  return [
    {
      method: 'GET',
      path: PATH,
      handle({ res, match }) {
        const id = decodeURIComponent(match![1]!);
        if (!pool.scheduler.tasks.has(id)) return json(res, 404, { error: 'Unknown task' });
        json(res, 200, { messages: pool.store.chat(200, id) });
      },
    },
    {
      method: 'POST',
      path: PATH,
      handle({ res, match, body }) {
        const id = decodeURIComponent(match![1]!);
        const task = pool.scheduler.tasks.get(id);
        if (!task) return json(res, 404, { error: 'Unknown task' });
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'Empty message' });
        if (task.status !== 'failed') {
          return json(res, 409, { error: 'Only a failed task can be discussed with the Director' });
        }
        chat.send(text, null, id);
        json(res, 202, { ok: true });
      },
    },
  ];
}
