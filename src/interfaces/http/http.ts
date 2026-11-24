import type { IncomingMessage, ServerResponse } from 'node:http';

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function readJson(req: IncomingMessage): Promise<any> {
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new Error('Expected application/json');
  }
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 200_000) throw new Error('Message too long');
  }
  return JSON.parse(raw || '{}');
}

export interface RouteInput {
  req: IncomingMessage;
  res: ServerResponse;
  /** The groups captured by a RegExp path; null for an exact path. */
  match: RegExpExecArray | null;
  /** The parsed JSON body of a POST; undefined for a GET. */
  body: any;
}

/** One endpoint: the paths a route answers are data, not a chain of conditions. */
export interface Route {
  method: 'GET' | 'POST';
  /** An exact path, or a RegExp that matches the whole path. */
  path: string | RegExp;
  handle(input: RouteInput): void | Promise<void>;
}

/** Finds the route for the request and runs it. */
export async function dispatch(routes: Route[], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname } = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const body = req.method === 'POST' ? await readJson(req) : undefined;
  for (const route of routes) {
    if (route.method !== req.method) continue;
    let match: RegExpExecArray | null = null;
    if (typeof route.path === 'string') {
      if (pathname !== route.path) continue;
    } else {
      match = route.path.exec(pathname);
      if (!match) continue;
    }
    return route.handle({ req, res, match, body });
  }
  return json(res, 404, { error: 'Not found' });
}
