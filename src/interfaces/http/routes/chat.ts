import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function chatRoutes({ pool, hub, chat, allProjects }: AppContext): Route[] {
  return [
    {
      method: 'POST',
      path: '/api/chat/clear',
      handle({ res }) {
        if (chat.busy) return json(res, 409, { error: 'The Director is answering. Try again in a moment.' });
        pool.store.clearChat();
        hub.broadcast({ type: 'chat-cleared' });
        json(res, 200, { ok: true });
      },
    },
    {
      method: 'POST',
      path: '/api/chat',
      handle({ res, body }) {
        const text = String(body.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'Empty message' });
        const project = typeof body.project === 'string' && allProjects().includes(body.project) ? body.project : null;
        if (project) pool.store.addProject(project);
        chat.send(text, project);
        json(res, 202, { ok: true });
      },
    },
  ];
}
