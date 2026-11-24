import { json, type Route } from '../http.ts';
import type { AppContext } from '../context.ts';

/** Everything the board needs to draw itself. */
function snapshot({ pool, chat, clickUp, projectDirs, allProjects }: AppContext) {
  return {
    tasks: [...pool.scheduler.tasks.values()],
    steps: [...pool.scheduler.steps.values()],
    roles: [...pool.roles.values()].map((r) => ({
      name: r.name,
      title: r.title,
      skills: (r.availableSkills ?? []).map((s) => s.split(':').pop()),
      missingSkills: r.skills.filter((s) => !(r.availableSkills ?? []).some((a) => a.endsWith(`:${s.split(':').pop()}`))),
    })),
    profiles: pool.profiles(),
    chat: pool.store.chat(),
    projects: allProjects(),
    projectsDir: projectDirs[0],
    limits: pool.limits,
    maxConcurrency: pool.maxConcurrency,
    directorBusy: chat.busy,
    clickUp: clickUp?.status ?? { enabled: false },
  };
}

export function stateRoutes(ctx: AppContext): Route[] {
  return [
    { method: 'GET', path: '/api/state', handle: ({ res }) => json(res, 200, snapshot(ctx)) },
    { method: 'GET', path: '/api/events', handle: ({ req, res }) => ctx.hub.connect(req, res) },
  ];
}
