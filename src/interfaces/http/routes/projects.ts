import { createProject } from '../../../infrastructure/projects.ts';
import { assertGitRepo } from '../../../infrastructure/workspace.ts';
import type { AppContext } from '../context.ts';
import { json, type Route } from '../http.ts';

export function projectRoutes({ pool, hub, projectDirs, allProjects }: AppContext): Route[] {
  const register = (path: string) => {
    pool.store.addProject(path);
    hub.broadcast({ type: 'projects', projects: allProjects() });
  };
  return [
    { method: 'GET', path: '/api/projects', handle: ({ res }) => json(res, 200, { projects: allProjects() }) },
    {
      method: 'POST',
      path: '/api/projects',
      handle({ res, body }) {
        const path = assertGitRepo(String(body.path ?? '').trim());
        register(path);
        json(res, 200, { path });
      },
    },
    {
      method: 'POST',
      path: '/api/projects/create',
      handle({ res, body }) {
        const path = createProject(projectDirs[0]!, String(body.name ?? '').trim());
        register(path);
        json(res, 200, { path });
      },
    },
  ];
}
