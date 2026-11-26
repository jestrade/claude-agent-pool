import { documentThread } from '../../../application/director-chat.ts';
import { executePlan, executionsOf } from '../../../application/plan-execution.ts';
import { deleteEntry, listProjects, readEntry, setArchived, type ProjectSummary } from '../../../infrastructure/knowledge.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

const EXECUTE_ERRORS = {
  'not-found': 'Not found',
  'not-a-plan': 'This document is not a plan',
  archived: 'This plan is archived: restore it first',
  'no-repository': 'This plan has no repository to work in',
};

export function knowledgeRoutes({ pool, chat }: AppContext): Route[] {
  const dir = pool.knowledgeDir;
  /** The documents of every project; each plan also lists the tasks that executed it. */
  const projects = () =>
    listProjects(dir).map((p): ProjectSummary => ({
      ...p,
      entries: p.entries.map((e) => (e.kind === 'plan' ? { ...e, executions: executionsOf(pool, `${p.key}/${e.file}`) } : e)),
    }));
  return [
    { method: 'GET', path: '/api/knowledge', handle: ({ res }) => json(res, 200, { projects: projects() }) },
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
        json(res, 200, { projects: projects() });
      },
    },
    {
      // Starts the implementation of an approved plan as a code task.
      method: 'POST',
      path: /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)\/execute$/,
      handle({ res, match }) {
        const result = executePlan(pool, match![1]!, match![2]!);
        if ('task' in result) return json(res, 200, { task: result.task });
        json(res, result.error === 'not-found' ? 404 : 409, { error: EXECUTE_ERRORS[result.error] });
      },
    },
  ];
}
