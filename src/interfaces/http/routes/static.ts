import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { json, type Route } from '../http.ts';

const STATIC: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/office.js': ['office.js', 'text/javascript; charset=utf-8'],
  '/office-rooms.js': ['office-rooms.js', 'text/javascript; charset=utf-8'],
  '/office-dog.js': ['office-dog.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

/** The office art (public/office): only these folders and file types. */
const OFFICE_FILE = /^\/office\/(?:(characters|floors|walls|furniture)\/)?([a-z0-9][a-z0-9_-]*\.(png|json))$/i;

/** The board's files, from the public folder of the project. */
export function staticRoutes(root: string): Route[] {
  const officeDir = join(root, 'public', 'office');
  return [
    ...Object.entries(STATIC).map(([path, [file, type]]): Route => ({
      method: 'GET',
      path,
      async handle({ res }) {
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(await readFile(join(root, 'public', file)));
      },
    })),
    {
      method: 'GET',
      path: OFFICE_FILE,
      async handle({ res, match }) {
        const file = await readFile(join(officeDir, match![1] ?? '', match![2]!)).catch(() => null);
        if (!file) return json(res, 404, { error: 'Not found' });
        const type = match![3]!.toLowerCase() === 'png' ? 'image/png' : 'application/json; charset=utf-8';
        res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=3600' });
        res.end(file);
      },
    },
  ];
}
