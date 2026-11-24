import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccess, loadToken } from '../infrastructure/access.ts';
import { ClickUpSync, clickUpConfigFromEnv } from '../integrations/clickup.ts';
import type { ChatMessage } from '../infrastructure/db.ts';
import { askDirector, type DirectorAction } from '../application/director.ts';
import { deleteEntry, listProjects, readEntry, setArchived } from '../infrastructure/knowledge.ts';
import { notify } from '../integrations/notify.ts';
import { createProject, discoverRepos, projectsDirs } from '../infrastructure/projects.ts';
import { createPool } from '../application/pool/pool.ts';
import type { Step, Task } from '../domain/types.ts';
import { checkAccount, sendWhatsApp } from '../integrations/whatsapp/client.ts';
import { formatApproval, formatDone, formatFailed, TEST_MESSAGE } from '../integrations/whatsapp/messages.ts';
import { SettingsError, WhatsAppSettings } from '../integrations/whatsapp/settings.ts';
import { shouldNotifyDone, shouldNotifyFailed, shouldNotifyStep } from '../integrations/notifications.ts';
import { assertGitRepo } from '../infrastructure/workspace.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.PORT ?? 4317);
const REMOTE_HOSTS = (process.env.AGENTS_POOL_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
const TOKEN = REMOTE_HOSTS.length ? loadToken(join(ROOT, 'data', 'remote-token')) : null;
const checkAccess = createAccess({ port: PORT, allowedHosts: REMOTE_HOSTS, token: TOKEN });

const STATIC: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/office.js': ['office.js', 'text/javascript; charset=utf-8'],
  '/office-rooms.js': ['office-rooms.js', 'text/javascript; charset=utf-8'],
  '/office-dog.js': ['office-dog.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

/** The office art (public/office): only these folders and file types. */
const OFFICE_DIR = join(ROOT, 'public', 'office');
const OFFICE_FILE = /^\/office\/(?:(characters|floors|walls|furniture)\/)?([a-z0-9][a-z0-9_-]*\.(png|json))$/i;

const PROJECT_DIRS = projectsDirs(dirname(ROOT));

const DEFAULT_REJECTION = 'The user asked for it to be redone.';

const pool = createPool({
  root: ROOT,
  maxConcurrency: Number(process.env.AGENTS_POOL_CONCURRENCY ?? 3),
});
const { scheduler, store } = pool;

/** Registered projects plus the repositories found in the projects folders. */
function allProjects(): string[] {
  const registered = store.projects();
  const found = discoverRepos(PROJECT_DIRS).filter((p) => !registered.includes(p));
  return [...registered, ...found].sort((a, b) => a.localeCompare(b));
}

// ── Live events to the browser (Server-Sent Events) ─────────────────────────

const clients = new Set<ServerResponse>();

function broadcast(event: Record<string, unknown>): void {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) res.write(frame);
}

scheduler.on('step', (step: Step) => broadcast({ type: 'step', step }));
scheduler.on('task', (task: Task) => broadcast({ type: 'task', task }));
scheduler.on('activity', (step: Step, text: string) => broadcast({ type: 'activity', stepId: step.id, text }));
pool.events.on('limits', (limits) => broadcast({ type: 'limits', limits }));

// ── System and WhatsApp notifications ───────────────────────────────────────
// Only on state changes, not every time an event repeats. WhatsApp sends are
// fire-and-forget: a failure is logged and never affects the pool.

const whatsapp = new WhatsAppSettings(join(ROOT, 'data', 'whatsapp.json'));

const lastStepStatus = new Map<string, Step['status']>();
const lastTaskStatus = new Map<string, Task['status']>();
for (const s of scheduler.steps.values()) lastStepStatus.set(s.id, s.status);
for (const t of scheduler.tasks.values()) lastTaskStatus.set(t.id, t.status);

scheduler.on('step', (step: Step) => {
  const before = lastStepStatus.get(step.id);
  lastStepStatus.set(step.id, step.status);
  if (shouldNotifyStep(before, step.status)) {
    const name = pool.profiles()[step.role]?.name ?? step.title;
    notify('Agent pool', `${name} (${step.title}) is waiting for your approval`);
    const taskTitle = scheduler.tasks.get(step.taskId)?.title ?? '';
    void sendWhatsApp(whatsapp.config(), formatApproval(name, step.title, taskTitle));
  }
});
scheduler.on('task', (task: Task) => {
  const before = lastTaskStatus.get(task.id);
  lastTaskStatus.set(task.id, task.status);
  if (before !== 'active') return;
  if (task.status === 'done') notify('Task done', task.title);
  if (shouldNotifyDone(before, task.status)) void sendWhatsApp(whatsapp.config(), formatDone(task.title));
  if (task.status === 'failed') notify('Task failed', task.title);
  if (shouldNotifyFailed(before, task.status)) void sendWhatsApp(whatsapp.config(), formatFailed(task.title));
});

// ── ClickUp ─────────────────────────────────────────────────────────────────

const clickUpConfig = clickUpConfigFromEnv();
const clickUp = clickUpConfig ? new ClickUpSync(clickUpConfig, pool) : null;

// ── Director ────────────────────────────────────────────────────────────────

let directorBusy = false;
let directorQueue: Promise<void> = Promise.resolve();

function say(from: ChatMessage['from'], text: string): ChatMessage {
  const message = store.addChat(from, text);
  broadcast({ type: 'chat', message });
  return message;
}

async function perform(action: DirectorAction, activeProject: string | null): Promise<string | null> {
  switch (action.type) {
    case 'create_task':
      if (action.kind) {
        pool.createTask({
          repo: activeProject ?? '',
          prompt: action.description,
          gates: action.approve_spec ? ['spec'] : [],
          kind: action.kind,
          sources: action.sources,
        });
        return null;
      }
      if (!activeProject) return 'I did not create the task: pick a project first.';
      pool.createTask({
        repo: activeProject,
        prompt: action.description,
        gates: action.approve_spec ? ['spec'] : [],
      });
      return null;
    case 'cancel':
      pool.cancelTask(action.task);
      return null;
    case 'resume':
      pool.resumeTask(action.task);
      return null;
    case 'approve':
      await pool.approveStep(action.step);
      return null;
    case 'reject':
      pool.rejectStep(action.step, action.reason ?? DEFAULT_REJECTION);
      return null;
  }
}

/** Handles a user message. Messages are processed one at a time, in order. */
function handleChat(text: string, activeProject: string | null): void {
  say('user', text);
  directorQueue = directorQueue.then(async () => {
    directorBusy = true;
    broadcast({ type: 'director', busy: true });
    try {
      const reply = await askDirector(pool, store.chat(12), activeProject);
      let note: string | null = null;
      if (reply.action) {
        try {
          note = await perform(reply.action, activeProject);
        } catch (err) {
          note = `I could not do it: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      say('director', [reply.text, note].filter(Boolean).join('\n\n') || 'Done.');
    } catch (err) {
      say('director', `I could not reply: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      directorBusy = false;
      broadcast({ type: 'director', busy: false });
    }
  });
}

// ── HTTP ────────────────────────────────────────────────────────────────────

function snapshot() {
  return {
    tasks: [...scheduler.tasks.values()],
    steps: [...scheduler.steps.values()],
    roles: [...pool.roles.values()].map((r) => ({
      name: r.name,
      title: r.title,
      skills: (r.availableSkills ?? []).map((s) => s.split(':').pop()),
      missingSkills: r.skills.filter((s) => !(r.availableSkills ?? []).some((a) => a.endsWith(`:${s.split(':').pop()}`))),
    })),
    profiles: pool.profiles(),
    chat: store.chat(),
    projects: allProjects(),
    projectsDir: PROJECT_DIRS[0],
    limits: pool.limits,
    maxConcurrency: pool.maxConcurrency,
    directorBusy,
    clickUp: clickUp?.status ?? { enabled: false },
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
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

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const { pathname } = url;

  if (req.method === 'GET') {
    const asset = STATIC[pathname];
    if (asset) {
      res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store' });
      res.end(await readFile(join(ROOT, 'public', asset[0])));
      return;
    }
    const office = OFFICE_FILE.exec(pathname);
    if (office) {
      const file = await readFile(join(OFFICE_DIR, office[1] ?? '', office[2]!)).catch(() => null);
      if (!file) return json(res, 404, { error: 'Not found' });
      const type = office[3]!.toLowerCase() === 'png' ? 'image/png' : 'application/json; charset=utf-8';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=3600' });
      res.end(file);
      return;
    }
    if (pathname === '/api/knowledge') return json(res, 200, { projects: listProjects(pool.knowledgeDir) });
    const entry = /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)$/.exec(pathname);
    if (entry) {
      const markdown = readEntry(pool.knowledgeDir, entry[1]!, entry[2]!);
      return markdown === null ? json(res, 404, { error: 'Not found' }) : json(res, 200, { markdown });
    }
    if (pathname === '/api/projects') return json(res, 200, { projects: allProjects() });
    if (pathname === '/api/state') return json(res, 200, snapshot());
    if (pathname === '/api/whatsapp') return json(res, 200, whatsapp.publicStatus());
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    return json(res, 404, { error: 'Not found' });
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const body = await readJson(req);

  if (pathname === '/api/whatsapp') {
    try {
      const field = (k: string) => (typeof body[k] === 'string' ? body[k] : undefined);
      return json(res, 200, whatsapp.save({ phoneNumberId: field('phoneNumberId'), to: field('to'), template: field('template'), language: field('language') }));
    } catch (err) {
      if (err instanceof SettingsError) return json(res, 400, { error: err.message, field: err.field });
      throw err;
    }
  }

  if (pathname === '/api/whatsapp/test') {
    const cfg = whatsapp.config();
    if (!cfg) return json(res, 200, { ok: false, error: `Not configured. Missing: ${whatsapp.publicStatus().missing.join(', ')}` });
    // Read the number first: a wrong ID or token is then reported as such, not as a failed message.
    const account = await checkAccount(cfg);
    if (!account.ok) return json(res, 200, account);
    return json(res, 200, { ...(await sendWhatsApp(cfg, TEST_MESSAGE)), account: account.summary });
  }

  if (pathname === '/api/chat/clear') {
    if (directorBusy) return json(res, 409, { error: 'The Director is answering. Try again in a moment.' });
    store.clearChat();
    broadcast({ type: 'chat-cleared' });
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/chat') {
    const text = String(body.text ?? '').trim();
    if (!text) return json(res, 400, { error: 'Empty message' });
    const project = typeof body.project === 'string' && allProjects().includes(body.project) ? body.project : null;
    if (project) store.addProject(project);
    handleChat(text, project);
    return json(res, 202, { ok: true });
  }

  if (pathname === '/api/projects') {
    const path = assertGitRepo(String(body.path ?? '').trim());
    store.addProject(path);
    broadcast({ type: 'projects', projects: allProjects() });
    return json(res, 200, { path });
  }

  if (pathname === '/api/projects/create') {
    const path = createProject(PROJECT_DIRS[0]!, String(body.name ?? '').trim());
    store.addProject(path);
    broadcast({ type: 'projects', projects: allProjects() });
    return json(res, 200, { path });
  }

  const kbAction = /^\/api\/knowledge\/([a-z0-9-]+)\/([a-z0-9._-]+\.md)\/(archive|restore|delete)$/.exec(pathname);
  if (kbAction) {
    const [, key, file, action] = kbAction;
    const done = action === 'delete' ? deleteEntry(pool.knowledgeDir, key!, file!) : setArchived(pool.knowledgeDir, key!, file!, action === 'archive');
    if (!done) return json(res, 404, { error: 'Not found' });
    return json(res, 200, { projects: listProjects(pool.knowledgeDir) });
  }

  const agent = /^\/api\/agents\/([a-z_]+)$/.exec(pathname);
  if (agent) {
    const role = agent[1]!;
    if (!pool.roles.has(role)) return json(res, 404, { error: 'Unknown agent' });
    const name = String(body.name ?? '').trim().slice(0, 40);
    const avatar = String(body.avatar ?? '').trim().slice(0, 80);
    if (!name || !avatar) return json(res, 400, { error: 'The name or the character is missing' });
    store.setProfile(role, { name, avatar, description: String(body.description ?? '').trim().slice(0, 240) });
    broadcast({ type: 'profiles', profiles: pool.profiles() });
    return json(res, 200, { ok: true });
  }

  const taskAction = /^\/api\/tasks\/([^/]+)\/(cancel|resume|archive|unarchive)$/.exec(pathname);
  if (taskAction) {
    const id = decodeURIComponent(taskAction[1]!);
    if (taskAction[2] === 'cancel') pool.cancelTask(id);
    else if (taskAction[2] === 'resume') pool.resumeTask(id);
    else pool.archiveTask(id, taskAction[2] === 'archive');
    return json(res, 200, { ok: true });
  }

  const stepAction = /^\/api\/steps\/([^/]+)\/(approve|reject)$/.exec(pathname);
  if (stepAction) {
    const id = decodeURIComponent(stepAction[1]!);
    if (stepAction[2] === 'approve') await pool.approveStep(id);
    else pool.rejectStep(id, String(body.feedback ?? '').trim() || DEFAULT_REJECTION);
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'Not found' });
}

const server = createServer((req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return json(res, access.status, { error: access.message });
  if (access.setCookie) res.setHeader('set-cookie', access.setCookie);
  if (access.redirect) {
    res.writeHead(303, { location: access.redirect, 'cache-control': 'no-store' });
    res.end();
    return;
  }
  route(req, res).catch((err: unknown) => {
    if (!res.headersSent) json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    else res.end();
  });
});

// Keeps the event connections alive even without activity.
setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
}, 25_000).unref();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Agent pool at http://localhost:${PORT}`);
  if (TOKEN) console.log(`Remote access: ${REMOTE_HOSTS.map((h) => `https://${h}/?token=${TOKEN}`).join('  ')}`);
  if (clickUp) {
    clickUp.start();
    console.log(`ClickUp: watching list ${clickUpConfig!.listId} (tag "${clickUpConfig!.tag}")`);
  }
});
