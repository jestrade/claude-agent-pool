import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectorChat } from '../application/director-chat.ts';
import { createPool } from '../application/pool/pool.ts';
import { createAccess, loadToken } from '../infrastructure/access.ts';
import { memoryGuardFromEnv } from '../infrastructure/memory-guard.ts';
import { discoverRepos, projectsDirs } from '../infrastructure/projects.ts';
import { BigQuerySource, billingConfigFromEnv } from '../integrations/billing/bigquery.ts';
import { TranscriptUsageSource } from '../integrations/claude-usage/transcripts.ts';
import { ClickUpSync, clickUpConfigFromEnv } from '../integrations/clickup.ts';
import { watchNotifications } from '../integrations/notifications.ts';
import { gmailChannel } from '../integrations/gmail/channel.ts';
import { GmailSettings } from '../integrations/gmail/settings.ts';
import { LinksStore } from '../infrastructure/links.ts';
import { macosChannel } from '../integrations/notify.ts';
import { whatsappChannel } from '../integrations/whatsapp/channel.ts';
import { WhatsAppSettings } from '../integrations/whatsapp/settings.ts';
import type { AppContext } from './http/context.ts';
import { createEventHub, forwardPoolEvents } from './http/events.ts';
import { dispatch, json } from './http/http.ts';
import { billingRoutes } from './http/routes/billing.ts';
import { claudeUsageRoutes } from './http/routes/claude-usage.ts';
import { chatRoutes } from './http/routes/chat.ts';
import { knowledgeRoutes } from './http/routes/knowledge.ts';
import { projectRoutes } from './http/routes/projects.ts';
import { stateRoutes } from './http/routes/state.ts';
import { telemetryRoutes } from './http/routes/telemetry.ts';
import { staticRoutes } from './http/routes/static.ts';
import { taskChatRoutes } from './http/routes/task-chat.ts';
import { taskRoutes } from './http/routes/tasks.ts';
import { gmailRoutes } from './http/routes/gmail.ts';
import { linksRoutes } from './http/routes/links.ts';
import { whatsappRoutes } from './http/routes/whatsapp.ts';

// ── Configuration ───────────────────────────────────────────────────────────

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.PORT ?? 4317);
const REMOTE_HOSTS = (process.env.AGENTS_POOL_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
const TOKEN = REMOTE_HOSTS.length ? loadToken(join(ROOT, 'data', 'remote-token')) : null;
const checkAccess = createAccess({ port: PORT, allowedHosts: REMOTE_HOSTS, token: TOKEN });
const PROJECT_DIRS = projectsDirs(dirname(ROOT));

// ── Composition ─────────────────────────────────────────────────────────────

const pool = createPool({
  root: ROOT,
  maxConcurrency: Number(process.env.AGENTS_POOL_CONCURRENCY ?? 2),
  canStart: memoryGuardFromEnv(),
});
const hub = createEventHub();
forwardPoolEvents(pool, hub);

const whatsapp = new WhatsAppSettings(join(ROOT, 'data', 'whatsapp.json'));
const gmail = new GmailSettings(join(ROOT, 'data', 'gmail.json'));
watchNotifications({
  scheduler: pool.scheduler,
  nameOf: (role) => pool.profiles()[role]?.name,
  channels: [macosChannel, whatsappChannel(whatsapp), gmailChannel(gmail)],
});

const clickUpConfig = clickUpConfigFromEnv();
const clickUp = clickUpConfig ? new ClickUpSync(clickUpConfig, pool) : null;

const billingConfig = billingConfigFromEnv();

const ctx: AppContext = {
  pool,
  hub,
  chat: createDirectorChat(pool, (event) => hub.broadcast(event)),
  whatsapp,
  gmail,
  links: new LinksStore(join(ROOT, 'data', 'links.json')),
  clickUp,
  billing: billingConfig ? new BigQuerySource(billingConfig) : null,
  claudeUsage: new TranscriptUsageSource(),
  projectDirs: PROJECT_DIRS,
  allProjects() {
    const registered = pool.store.projects();
    const found = discoverRepos(PROJECT_DIRS).filter((p) => !registered.includes(p));
    return [...registered, ...found].sort((a, b) => a.localeCompare(b));
  },
};

const routes = [
  ...staticRoutes(ROOT),
  ...stateRoutes(ctx),
  ...knowledgeRoutes(ctx),
  ...projectRoutes(ctx),
  ...whatsappRoutes(ctx),
  ...gmailRoutes(ctx),
  ...linksRoutes(ctx),
  ...billingRoutes(ctx),
  ...claudeUsageRoutes(ctx),
  ...telemetryRoutes(ctx),
  ...chatRoutes(ctx),
  ...taskRoutes(ctx),
  ...taskChatRoutes(ctx),
];

// ── HTTP ────────────────────────────────────────────────────────────────────

const server = createServer((req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return json(res, access.status, { error: access.message });
  if (access.setCookie) res.setHeader('set-cookie', access.setCookie);
  if (access.redirect) {
    res.writeHead(303, { location: access.redirect, 'cache-control': 'no-store' });
    res.end();
    return;
  }
  dispatch(routes, req, res).catch((err: unknown) => {
    if (!res.headersSent) json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    else res.end();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Agent pool at http://localhost:${PORT}`);
  if (TOKEN) console.log(`Remote access: ${REMOTE_HOSTS.map((h) => `https://${h}/?token=${TOKEN}`).join('  ')}`);
  if (clickUp) {
    clickUp.start();
    console.log(`ClickUp: watching list ${clickUpConfig!.listId} (tag "${clickUpConfig!.tag}")`);
  }
});
