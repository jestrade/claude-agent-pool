import { DEFAULT_REJECTION } from '../../../application/director-chat.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

/** Tasks, their steps and the agents' profiles. */
export function taskRoutes({ pool, hub }: AppContext): Route[] {
  return [
    {
      method: 'POST',
      path: /^\/api\/agents\/([a-z_]+)$/,
      handle({ res, match, body }) {
        const role = match![1]!;
        if (!pool.roles.has(role)) return json(res, 404, { error: 'Unknown agent' });
        const name = String(body.name ?? '').trim().slice(0, 40);
        const avatar = String(body.avatar ?? '').trim().slice(0, 80);
        if (!name || !avatar) return json(res, 400, { error: 'The name or the character is missing' });
        pool.store.setProfile(role, { name, avatar, description: String(body.description ?? '').trim().slice(0, 240) });
        hub.broadcast({ type: 'profiles', profiles: pool.profiles() });
        json(res, 200, { ok: true });
      },
    },
    {
      method: 'POST',
      path: /^\/api\/tasks\/([^/]+)\/(cancel|resume|reprocess|archive|unarchive|delete)$/,
      handle({ res, match }) {
        const id = decodeURIComponent(match![1]!);
        const action = match![2]!;
        if (action === 'reprocess') return json(res, 200, { ok: true, assignedTo: pool.reprocessTask(id) });
        if (action === 'cancel') pool.cancelTask(id);
        else if (action === 'resume') pool.resumeTask(id);
        else if (action === 'delete') pool.deleteTask(id);
        else pool.archiveTask(id, action === 'archive');
        json(res, 200, { ok: true });
      },
    },
    {
      method: 'POST',
      path: /^\/api\/steps\/([^/]+)\/(approve|reject)$/,
      async handle({ res, match, body }) {
        const id = decodeURIComponent(match![1]!);
        if (match![2] === 'approve') await pool.approveStep(id);
        else pool.rejectStep(id, String(body.feedback ?? '').trim() || DEFAULT_REJECTION);
        json(res, 200, { ok: true });
      },
    },
  ];
}
