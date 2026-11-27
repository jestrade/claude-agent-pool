import { characterList, mountOffice, portrait } from './office.js';
import { ROOMS, roomOfRole } from './office-rooms.js';
import { renderMarkdown } from './markdown.js';

const state = {
  tasks: new Map(),
  steps: new Map(),
  roles: [],
  profiles: {},
  chat: [],
  /** Conversations with the Director about failed tasks, by task id (see threadOf). */
  taskChats: new Map(),
  projects: [],
  limits: null,
  maxConcurrency: 0,
  directorBusy: false,
  clickUp: null,
  whatsapp: null,
  gmail: null,
};
let openStepId = null;
let openChatTaskId = null;

const $ = (id) => document.getElementById(id);

/** Creates an element. Text always goes in as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

// The order agents are listed in: the Director first, then the flow's order.
const ROLE_ORDER = [
  'director', 'prioritizer', 'analyst', 'researcher', 'architect', 'designer', 'developer',
  'tester', 'reviewer', 'security', 'documenter', 'integrator', 'dashboard', 'publisher',
  'pmo', 'process', 'metrics',
];
// Roles that read rather than type while they work, in the office.
const READERS = new Set(['prioritizer', 'analyst', 'researcher', 'architect', 'designer', 'reviewer', 'security']);

const STATUS = {
  waiting: 'Waiting',
  queued: 'Queued',
  running: 'Working',
  awaiting_approval: 'Needs your approval',
  done: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
};
const TASK_STATUS = {
  active: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted',
};
const RESUMABLE = ['failed', 'cancelled', 'interrupted'];
// PARTS: the parallel parts of the development, when the Architect split it.
const GRAPH = [
  ['triage'], ['spec'], ['research'], ['tech_design', 'visual_design'], ['process', 'metrics'], 'PARTS', ['dev'],
  ['tests', 'review', 'security'], ['docs'], ['integration'],
];
const LIVE = ['running', 'awaiting_approval', 'waiting', 'queued'];

const money = (n) => `$${n.toFixed(n < 1 ? 3 : 2)}`;
const baseName = (p) => p.split('/').filter(Boolean).pop() ?? p;
const profileOf = (role) => state.profiles[role] ?? { name: role, avatar: 'char_01', description: '' };
const roleTitle = (role) => state.roles.find((r) => r.name === role)?.title ?? role;
const agentName = (step) => roleTitle(step.role);

function elapsed(from, to = Date.now()) {
  const s = Math.max(0, Math.round((to - from) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Who a step is waiting for. A skipped step does not unblock: look at what it depended on. */
function waitingOn(step) {
  const pending = new Map();
  const visit = (ids) => {
    for (const id of ids) {
      const dep = state.steps.get(id);
      if (!dep || dep.status === 'done') continue;
      if (dep.status === 'skipped') visit(dep.dependsOn);
      else pending.set(dep.id, dep);
    }
  };
  visit(step.dependsOn);
  return [...pending.values()];
}

function stepStateText(step) {
  if (step.status === 'waiting') {
    const blockers = waitingOn(step).map((s) => (s.part ? `${agentName(s)} (part ${s.key.split('_')[1]})` : agentName(s)));
    return blockers.length ? `Waiting for ${blockers.join(' and ')}` : STATUS.waiting;
  }
  if (step.status === 'queued') return 'Queued (no free slot)';
  if (step.status === 'running' && step.parts?.length && step.round === 0) return 'Integrating parts';
  if (step.status === 'running' && step.startedAt) return `Working · ${elapsed(step.startedAt)}`;
  if (step.status === 'awaiting_approval' && step.key === 'integration') return 'Ready to publish';
  if (step.status === 'done' && step.verdict) return step.verdict === 'approved' ? 'Approved' : 'Rejected';
  return STATUS[step.status];
}

const liveText = (step, withModel) =>
  stepStateText(step) + (withModel && step.status === 'running' ? ` · ${step.model}` : '');

// ── Office and characters ───────────────────────────────────────────────────
// Pixel-art characters (pixel-agents): every agent has a desk in the office.

/** A character's still portrait. */
function avatar(id, size = 40) {
  const el = portrait(id, size);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

const recentResult = new Map(); // role → { kind: 'done' | 'error', at }
const voiceState = { speaking: false, listening: false };

function topStepOf(roleName) {
  return [...state.steps.values()]
    .filter((s) => s.role === roleName && state.tasks.get(s.taskId)?.status === 'active' && LIVE.includes(s.status))
    .sort((a, b) => LIVE.indexOf(a.status) - LIVE.indexOf(b.status))[0];
}

/** What each agent does in the office, from the pool's state. */
function officeViewFor(roleName) {
  const profile = profileOf(roleName);
  const view = { character: profile.avatar, name: roleTitle(roleName), mode: 'idle', bubble: null };
  if (roleName === 'director') {
    if (voiceState.speaking) view.mode = 'speaking';
    else if (voiceState.listening) view.mode = 'listening';
    else if (state.directorBusy) Object.assign(view, { mode: 'work', thinking: true });
  } else {
    const top = topStepOf(roleName);
    if (top?.status === 'running') Object.assign(view, { mode: 'work', reading: READERS.has(roleName) });
    else if (top?.status === 'awaiting_approval') view.mode = 'approval';
    else if (top) view.mode = 'waiting';
  }
  const recent = recentResult.get(roleName);
  if (recent && Date.now() - recent.at < 6000) view.bubble = recent.kind;
  return view;
}

let office = null;
function updateOffice() {
  if (!office) return;
  const views = Object.fromEntries(state.roles.map((r) => [r.name, officeViewFor(r.name)]));
  office.update(views);
  renderRoomTabs(views);
}

// ── Office rooms (tabs) ─────────────────────────────────────────────────────

let activeRoom = ROOMS[0].id;
try {
  const saved = localStorage.getItem('office-room');
  if (ROOMS.some((r) => r.id === saved)) activeRoom = saved;
} catch { /* no storage */ }

/** One tab per room, with how many of its agents are busy, so activity in the other room is not missed. */
function renderRoomTabs(views = {}) {
  const busy = (room) => Object.entries(views)
    .filter(([role, v]) => roomOfRole(role) === room && ['work', 'approval', 'waiting'].includes(v.mode)).length;
  $('office-tabs').replaceChildren(...ROOMS.map((room) => {
    const n = busy(room);
    return h('button', {
      class: `tab${room.id === activeRoom ? ' on' : ''}`, type: 'button', role: 'tab',
      'aria-selected': String(room.id === activeRoom),
      onclick: () => {
        activeRoom = room.id;
        try { localStorage.setItem('office-room', activeRoom); } catch { /* no storage */ }
        office?.setRoom(activeRoom);
        renderRoomTabs(views);
      },
    }, room.label, n ? h('span', { class: 'count' }, String(n)) : null);
  }));
}

// ── Header ──────────────────────────────────────────────────────────────────

function renderMeters() {
  const steps = [...state.steps.values()];
  const running = steps.filter((s) => s.status === 'running').length;
  const startOfDay = new Date().setHours(0, 0, 0, 0);
  const today = steps
    .filter((s) => (state.tasks.get(s.taskId)?.createdAt ?? 0) >= startOfDay)
    .reduce((sum, s) => sum + s.costUsd, 0);
  const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
  const meter = (label, value) => h('span', { class: 'meter' }, `${label} `, h('b', {}, value));
  $('meters').replaceChildren(...[
    meter('Active agents', `${running} of ${state.maxConcurrency}`),
    meter('Equivalent cost today', money(today)),
    meter('Plan limit, 5h', pct(state.limits?.fiveHour)),
    meter('7 days', pct(state.limits?.sevenDay)),
    state.clickUp?.enabled
      ? h('span', { class: 'meter', title: state.clickUp.error || `List ${state.clickUp.listId}` }, 'ClickUp ',
          h('b', { class: state.clickUp.error ? 'warn' : '' }, state.clickUp.error ? 'error' : 'connected'))
      : null,
    state.whatsapp
      ? h('span', { class: 'meter', title: state.whatsapp.configured ? 'WhatsApp notifications are on' : 'WhatsApp notifications are not configured' },
          'WhatsApp ', h('b', {}, state.whatsapp.configured ? 'on' : 'off'))
      : null,
    state.gmail
      ? h('span', { class: 'meter', title: state.gmail.configured ? 'Gmail notifications are on' : 'Gmail notifications are not configured' },
          'Gmail ', h('b', {}, state.gmail.configured ? 'on' : 'off'))
      : null,
  ].filter(Boolean));
}

// ── Agents ──────────────────────────────────────────────────────────────────

function renderAgents() {
  const cards = state.roles.map((role) => {
    const profile = profileOf(role.name);
    const isDirector = role.name === 'director';
    const live = isDirector ? [] : [...state.steps.values()]
      .filter((s) => s.role === role.name && state.tasks.get(s.taskId)?.status === 'active' && LIVE.includes(s.status))
      .sort((a, b) => LIVE.indexOf(a.status) - LIVE.indexOf(b.status));
    const top = live[0];
    const status = isDirector ? (state.directorBusy ? 'running' : null) : top?.status ?? null;
    return h('div', { class: `agent ${status ? `s-${status}` : ''}` },
      h('div', { class: 'agent-head' },
        h('button', {
          class: 'avatar-button', type: 'button', title: `Change the ${role.title}'s name and character`,
          'aria-label': `Edit the ${role.title}`, onclick: () => openProfile(role.name),
        }, avatar(profile.avatar, 26)),
        h('div', { class: 'agent-id' },
          h('div', { class: 'agent-name' }, role.title)),
        h('span', { class: 'badge' }, status ? STATUS[status] : 'Free')),
      h('div', { class: 'agent-desc' }, profile.description),
      role.skills?.length || role.missingSkills?.length
        ? h('div', { class: 'agent-skills', title: 'Role skills (defined in roles/)' },
            (role.skills ?? []).map((s) => h('span', { class: 'chip' }, s)),
            (role.missingSkills ?? []).map((s) => h('span', { class: 'chip missing', title: 'Not installed' }, s)))
        : null,
      isDirector && state.directorBusy ? h('div', { class: 'agent-line' }, 'Replying in the chat') : null,
      live.map((step) => h('div', { class: 'agent-line' },
        h('div', { class: 'what' }, state.tasks.get(step.taskId).title),
        h('div', { 'data-live': step.id, 'data-model': '1' }, liveText(step, true)),
        step.status === 'running' && step.lastActivity ? h('div', {}, step.lastActivity) : null)));
  });
  $('agents').replaceChildren(...cards);
}

// ── Tasks ───────────────────────────────────────────────────────────────────

function renderNode(step) {
  return h('button', {
    class: `node s-${step.status}`,
    type: 'button',
    title: step.modelReason,
    onclick: () => openDetail(step.id),
  },
    h('div', { class: 'node-title' },
      avatar(profileOf(step.role).avatar, 16),
      h('span', {}, `${agentName(step)} · ${step.title}`)),
    h('div', { class: 'node-state', 'data-live': step.id }, stepStateText(step)),
    step.status === 'skipped' ? null : h('div', { class: 'node-foot' },
      h('span', { class: 'chip' }, step.model),
      step.round ? h('span', { class: 'chip' }, `round ${step.round}`) : null,
      step.costUsd ? h('span', { class: 'chip' }, money(step.costUsd)) : null));
}

/** Ids of the tasks the user collapsed; kept here so live re-renders do not reopen them. */
const collapsedTasks = new Set();

function renderTask(task) {
  const steps = [...state.steps.values()].filter((s) => s.taskId === task.id);
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const cost = steps.reduce((sum, s) => sum + s.costUsd, 0);
  const columns = [];
  for (const keys of GRAPH) {
    const nodes = keys === 'PARTS'
      ? steps.filter((s) => s.part).sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
      : keys.map((k) => byKey.get(k)).filter((s) => s && s.status !== 'skipped');
    if (!nodes.length) continue;
    if (columns.length) columns.push(h('div', { class: 'arrow', 'aria-hidden': 'true' }, '→'));
    columns.push(h('div', { class: 'col' }, nodes.map(renderNode)));
  }
  const skipped = steps.filter((s) => s.status === 'skipped').map(agentName);
  const meta = [task.kind === 'dashboard' || task.kind === 'advisory' ? task.kind : task.kind === 'plan' ? `plan · ${baseName(task.repo)}` : `${baseName(task.repo)}`, `priority ${task.priority}`, `equivalent cost ${money(cost)}`];
  if (task.branch) meta.push(`branch ${task.branch}`);
  if (task.kind && task.kind !== 'code' && task.sources?.length) meta.push(`files: ${task.sources.join(', ')}`);
  if (task.documentPath) meta.push(`document ${task.documentPath}`);
  const collapsed = collapsedTasks.has(task.id);
  return h('article', { class: collapsed ? 'task collapsed' : 'task', id: `task-${task.id}` },
    h('div', { class: 'task-head' },
      h('div', {},
        h('button', {
          class: 'task-title', type: 'button', 'aria-expanded': String(!collapsed),
          title: collapsed ? 'Expand the task' : 'Collapse the task',
          onclick: () => { collapsedTasks.has(task.id) ? collapsedTasks.delete(task.id) : collapsedTasks.add(task.id); renderTasks(); },
        }, h('span', { class: 'task-chevron', 'aria-hidden': 'true' }, collapsed ? '▸' : '▾'), task.title),
        h('div', { class: 'task-meta' }, meta.join(' · '))),
      h('div', { class: 'task-actions' },
        task.prUrl ? h('a', { class: 'chip', href: task.prUrl, target: '_blank', rel: 'noopener' }, 'Pull request') : null,
        task.artifactUrl ? h('a', { class: 'chip', href: task.artifactUrl, target: '_blank', rel: 'noopener' }, 'Dashboard') : null,
        task.knowledgeEntry ? h('button', { class: 'chip', type: 'button', title: 'Open the approved document', onclick: () => openKnowledge(task.knowledgeEntry) }, task.kind === 'plan' ? 'Plan' : 'Document') : null,
        task.planEntry ? h('button', { class: 'chip', type: 'button', title: 'Open the plan this task executes', onclick: () => openKnowledge(task.planEntry) }, 'Plan') : null,
        task.source ? h('a', { class: 'chip', href: task.source.url, target: '_blank', rel: 'noopener' }, 'ClickUp') : null,
        task.status === 'active'
          ? h('button', { class: 'danger small-btn', type: 'button', onclick: () => taskAction(task, 'cancel') }, 'Cancel')
          : null,
        actionsMenu(taskMenuItems(task)),
        !task.archivedAt && task.status !== 'active'
            ? h('button', { class: 'ghost small-btn', type: 'button', title: 'Move to the history', onclick: () => taskAction(task, 'archive') }, 'Archive')
            : null,
        h('span', { class: `badge s-${task.status}` }, TASK_STATUS[task.status]))),
    task.status === 'done' && !task.prUrl && !task.artifactUrl && (task.kind ?? 'code') === 'code'
      ? h('div', { class: 'task-meta' }, task.branch ? `Changes on branch ${task.branch}, in ${task.workdir}` : `Changes in ${task.workdir}`)
      : null,
    task.error ? h('div', { class: 'task-error' }, task.error) : null,
    h('div', { class: 'graph' }, columns),
    skipped.length ? h('div', { class: 'task-meta skipped' }, `Not needed for this task: ${skipped.join(', ')}`) : null,
    task.prompt?.trim() ? h('div', { class: 'task-prompt' }, task.prompt) : null);
}

/** The entries of a task's Actions menu; each applies only in certain states. */
function taskMenuItems(task) {
  const failed = task.status === 'failed';
  return [
    RESUMABLE.includes(task.status) && { label: 'Resume', run: () => taskAction(task, 'resume') },
    failed && { label: 'Reprocess', title: 'Send it back to the right agent, using the failure comments', run: () => taskAction(task, 'reprocess') },
    failed && { label: 'Talk to Director', title: 'Decide what to do next by talking it through with the Director', run: () => openTaskChat(task.id) },
    task.archivedAt && { label: 'Restore', run: () => taskAction(task, 'unarchive') },
  ].filter(Boolean);
}

/** A dropdown button labelled "Actions"; renders nothing when there are no entries. */
function actionsMenu(items) {
  if (!items.length) return null;
  const root = h('details', { class: 'actions-menu' },
    h('summary', { class: 'ghost small-btn' }, 'Actions'),
    h('div', { class: 'actions-list', role: 'menu' },
      items.map((item) => {
        const button = h('button', { class: item.danger ? 'ghost danger' : 'ghost', type: 'button', role: 'menuitem', title: item.title ?? '' }, item.label);
        if (item.disabled) button.disabled = true;
        // An item that shows feedback in its own label (keepOpen) leaves the menu open until it calls closeMenuOf.
        button.addEventListener('click', () => {
          if (!item.keepOpen) root.open = false;
          item.run(button);
        });
        return button;
      })));
  return root;
}

/** Closes the Actions menu a menu item belongs to. */
const closeMenuOf = (button) => { const menu = button.closest('details'); if (menu) menu.open = false; };

// Close any open Actions menu when clicking elsewhere.
document.addEventListener('pointerdown', (e) => {
  for (const m of document.querySelectorAll('.actions-menu[open]')) if (!m.contains(e.target)) m.open = false;
});

async function taskAction(task, action) {
  if (action === 'cancel' && !confirm(`Cancel "${task.title}"? Agents still working will stop.`)) return;
  try {
    await post(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, {});
  } catch (err) {
    alert(err.message);
  }
}

const PAGE_SIZE = 10;
const tasksView = { history: false, page: { board: 0, history: 0 } };

/** One page of a list; the page is clamped, so deleting the last item of the last page lands on the new last page. */
function paginate(items, page, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const index = Math.min(Math.max(page, 0), pages - 1);
  return { items: items.slice(index * size, (index + 1) * size), index, pages };
}

function pager(view, { index, pages }) {
  if (pages < 2) return null;
  const go = (n) => () => { tasksView.page[view] = n; renderTasks(); };
  return h('nav', { class: 'pager', 'aria-label': 'Pages' },
    h('button', { class: 'ghost small-btn', type: 'button', disabled: index === 0, onclick: go(index - 1) }, 'Previous'),
    h('span', { class: 'task-meta' }, `Page ${index + 1} of ${pages}`),
    h('button', { class: 'ghost small-btn', type: 'button', disabled: index === pages - 1, onclick: go(index + 1) }, 'Next'));
}
const finished = (t) => t.status !== 'active' && !t.archivedAt;

function renderTasks() {
  const all = [...state.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  const current = all.filter((t) => !t.archivedAt);
  const archived = all.filter((t) => t.archivedAt).sort((a, b) => b.archivedAt - a.archivedAt);
  const done = current.filter(finished);
  const view = tasksView.history ? 'history' : 'board';
  const page = paginate(tasksView.history ? archived : current, tasksView.page[view]);
  tasksView.page[view] = page.index;
  const shown = page.items;

  const tab = (history, label) => h('button', {
    class: `tab${tasksView.history === history ? ' on' : ''}`, type: 'button', 'aria-pressed': String(tasksView.history === history),
    onclick: () => { tasksView.history = history; renderTasks(); },
  }, label);
  const toolbar = h('div', { class: 'tasks-bar' },
    h('div', { class: 'tabs' }, tab(false, `Board (${current.length})`), tab(true, `History (${archived.length})`)),
    !tasksView.history && done.length
      ? h('button', { class: 'ghost small-btn', type: 'button', onclick: archiveFinished }, `Archive ${done.length} finished`)
      : null);

  const empty = tasksView.history
    ? 'Nothing archived yet. Finished tasks you archive show up here.'
    : 'No tasks yet. Ask the Director for one.';
  $('tasks').replaceChildren(
    toolbar,
    ...(shown.length ? shown.map(tasksView.history ? renderArchived : renderTask) : [h('div', { class: 'empty' }, empty)]),
    ...[pager(view, page)].filter(Boolean),
  );
  $('tasks-count').textContent = current.length ? String(current.length) : '';
}

/** An archived task: one line, expandable to the full task. */
function renderArchived(task) {
  const steps = [...state.steps.values()].filter((s) => s.taskId === task.id);
  const cost = steps.reduce((sum, s) => sum + s.costUsd, 0);
  return h('details', { class: 'archived' },
    h('summary', {},
      h('span', { class: `badge s-${task.status}` }, TASK_STATUS[task.status]),
      h('span', { class: 'archived-title' }, task.title),
      h('span', { class: 'task-meta' }, `${baseName(task.repo)} · ${money(cost)} · archived ${new Date(task.archivedAt).toLocaleString()}`)),
    renderTask(task),
    h('div', { class: 'archived-foot' }, deleteButton(task)));
}

/** Deletes an archived task for good; asks for a second click, in place, before doing it. */
function deleteButton(task) {
  const button = h('button', { class: 'danger small-btn', type: 'button', title: 'Delete this task for good' }, 'Delete');
  let armed = false;
  button.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      button.textContent = 'Click again to delete';
      setTimeout(() => { armed = false; button.textContent = 'Delete'; }, 4000);
      return;
    }
    button.disabled = true;
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/delete`, {});
    } catch (err) {
      button.disabled = false;
      alert(err.message);
    }
  });
  return button;
}

async function archiveFinished() {
  const done = [...state.tasks.values()].filter(finished);
  try {
    await Promise.all(done.map((t) => post(`/api/tasks/${encodeURIComponent(t.id)}/archive`, {})));
  } catch (err) {
    alert(err.message);
  }
}

function renderBoard() {
  renderMeters();
  renderAgents();
  renderTasks();
}

// ── Step detail ─────────────────────────────────────────────────────────────

function openDetail(stepId) {
  openStepId = stepId;
  renderDetail();
  if (!$('detail').open) $('detail').showModal();
}

function renderDetail() {
  const step = state.steps.get(openStepId);
  if (!step) return;
  const task = state.tasks.get(step.taskId);
  const body = [
    h('div', { class: 'detail-head' },
      h('h3', {}, `${agentName(step)} · ${step.title}`),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('detail').close() }, 'Close')),
    h('div', { class: 'detail-meta' }, `${task.title}`),
    h('div', { class: 'detail-meta' },
      `${stepStateText(step)} · model ${step.modelReason} · effort ${step.effort} · equivalent cost ${money(step.costUsd)}`),
    step.error ? h('div', { class: 'task-error' }, step.error) : null,
    h('div', { class: 'output' }, step.output || (step.status === 'running' ? step.lastActivity || 'Working…' : 'No result yet.')),
  ];
  if (step.status === 'awaiting_approval') {
    const publishing = step.key === 'integration';
    const feedback = h('textarea', {
      rows: 2,
      placeholder: publishing ? 'If something must change before publishing, explain it here' : 'If you reject it, explain what must change',
    });
    const act = async (action, button) => {
      button.disabled = true;
      try {
        await post(`/api/steps/${encodeURIComponent(step.id)}/${action}`, { feedback: feedback.value });
        $('detail').close();
      } catch (err) {
        alert(err.message);
        button.disabled = false;
      }
    };
    body.push(h('div', { class: 'approval' },
      publishing
        ? h('div', { class: 'detail-meta' }, task.kind === 'dashboard'
            ? 'Approving publishes the page as a Claude artifact. It is private to you until you share it from claude.ai.'
            : task.kind === 'advisory'
              ? 'Approving saves the final document as proposal.md in the task folder. Nothing is published outside.'
              : task.kind === 'plan'
                ? "Approving saves the plan to the project's knowledge base. Nothing is published outside; you run it with Execute plan."
              : `Approving pushes branch ${task.branch} and opens a pull request against ${task.baseBranch ?? 'the base branch'}.`)
        : null,
      feedback,
      h('div', { class: 'approval-buttons' },
        h('button', { class: 'danger', type: 'button', onclick: (e) => act('reject', e.currentTarget) },
          publishing ? 'Request changes' : 'Reject and redo'),
        h('button', { type: 'button', onclick: (e) => act('approve', e.currentTarget) },
          publishing ? (task.kind === 'dashboard' ? 'Publish artifact' : task.kind === 'advisory' ? 'Approve and save document' : task.kind === 'plan' ? 'Approve and save plan' : 'Push and open pull request') : 'Approve'))));
  }
  $('detail-body').replaceChildren(...body.filter(Boolean));
}

// ── Talking to the Director about a failed task ─────────────────────────────

/** A task's conversation: what was said and the lines shown only here, in order, plus whether the Director is answering. */
function threadOf(taskId) {
  if (!state.taskChats.has(taskId)) state.taskChats.set(taskId, { items: [], busy: false });
  return state.taskChats.get(taskId);
}

async function openTaskChat(taskId) {
  openChatTaskId = taskId;
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/chat`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
    threadOf(taskId).items = data.messages.map((message) => ({ message }));
  } catch (err) {
    alert(err.message);
    return;
  }
  renderTaskChat();
  if (!$('task-chat-dialog').open) $('task-chat-dialog').showModal();
}

function renderTaskChat() {
  const task = state.tasks.get(openChatTaskId);
  if (!task) return;
  const thread = threadOf(task.id);
  const canTalk = task.status === 'failed';
  const bubble = ({ message, note }) => note
    ? h('div', { class: 'msg note' }, note)
    : message.from === 'director'
      ? h('div', { class: 'msg-row' }, avatar(profileOf('director').avatar, 20), h('div', { class: 'msg director' }, message.text))
      : h('div', { class: 'msg user' }, message.text);
  const decide = async (action) => {
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, {});
      $('task-chat-dialog').close();
    } catch (err) {
      alert(err.message);
    }
  };
  const input = h('textarea', { rows: 2, placeholder: 'Ask the Director about this failure', disabled: !canTalk });
  const send = async () => {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      await post(`/api/tasks/${encodeURIComponent(task.id)}/chat`, { text });
    } catch (err) {
      input.value = text;
      alert(err.message);
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  const box = h('div', { class: 'task-thread' },
    thread.items.length ? thread.items.map(bubble) : h('div', { class: 'empty' }, 'Ask why it failed or what to do next. The Director can rewrite the specification once you agree; you decide how to continue with the buttons below.'));
  // replaceChildren renders a null argument as the text "null", so absent parts are dropped first.
  $('task-chat-body').replaceChildren(...[
    h('div', { class: 'detail-head' },
      h('h3', {}, `Director · ${task.title}`),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('task-chat-dialog').close() }, 'Close')),
    task.error ? h('div', { class: 'task-error' }, task.error) : null,
    box,
    thread.busy ? h('div', { class: 'detail-meta' }, 'The Director is answering…') : null,
    canTalk ? null : h('div', { class: 'detail-meta' }, 'This task is no longer failed, so the conversation is closed.'),
    h('div', { class: 'task-chat-form' }, input,
      h('button', { type: 'button', disabled: !canTalk, onclick: send }, 'Send')),
    h('div', { class: 'task-chat-actions' },
      h('button', { class: 'ghost', type: 'button', disabled: !canTalk, title: 'Send it back to the right agent, using the failure comments', onclick: () => decide('reprocess') }, 'Reprocess'),
      h('button', { class: 'ghost', type: 'button', disabled: !canTalk, onclick: () => decide('resume') }, 'Resume'))].filter(Boolean));
  box.scrollTop = box.scrollHeight;
}

/** Applies a live change to a task's conversation and redraws it if it is the one open. */
function changeThread(taskId, change) {
  change(threadOf(taskId));
  if (openChatTaskId === taskId && $('task-chat-dialog').open) renderTaskChat();
  if (openDoc?.chatOpen && docThreadKey(openDoc) === taskId) renderDocumentChat();
}

$('detail').addEventListener('close', () => { openStepId = null; });

// ── Agent editor ────────────────────────────────────────────────────────────

function openProfile(roleName) {
  const role = state.roles.find((r) => r.name === roleName);
  const profile = profileOf(roleName);
  let chosen = profile.avatar;

  const name = h('input', { type: 'text', maxlength: 40, value: profile.name, required: true, id: 'profile-name' });
  const description = h('textarea', { rows: 2, maxlength: 240, id: 'profile-desc' }, profile.description);
  const grid = h('div', { class: 'avatar-grid', role: 'radiogroup', 'aria-label': 'Character' }, h('div', { class: 'empty' }, 'Loading characters…'));
  let options = [];
  const drawGrid = () => grid.replaceChildren(...options.map((opt) => h('button', {
    class: `avatar-option${opt.id === chosen ? ' selected' : ''}`, type: 'button', role: 'radio',
    'aria-checked': opt.id === chosen ? 'true' : 'false', 'aria-label': opt.name, title: opt.name,
    onclick: () => { chosen = opt.id; drawGrid(); },
  }, portrait(opt.id, 28, true), h('span', { class: 'avatar-name' }, opt.name))));
  characterList().then((ids) => {
    options = ids.map((id, i) => ({ id, name: `Character ${i + 1}` }));
    drawGrid();
  });

  const form = h('form', {
    class: 'profile-form',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await post(`/api/agents/${roleName}`, { name: name.value, avatar: chosen, description: description.value });
        $('profile').close();
      } catch (err) {
        alert(err.message);
      }
    },
  },
    h('div', { class: 'detail-head' },
      h('h3', {}, `Edit ${profile.name}`),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('profile').close() }, 'Close')),
    h('div', { class: 'detail-meta' }, `Role: ${role.title}. These changes are cosmetic; they do not change the agent's instructions.`),
    h('label', { for: 'profile-name' }, 'Name'), name,
    h('label', { for: 'profile-desc' }, 'Role description'), description,
    h('div', { class: 'avatar-label' },
      h('span', {}, 'Character'),
      h('span', { class: 'hint' }, 'Characters from ',
        h('a', { href: 'https://github.com/pixel-agents-hq/pixel-agents', target: '_blank', rel: 'noopener noreferrer' }, 'pixel-agents'),
        ' (MIT), based on ',
        h('a', { href: 'https://jik-a-4.itch.io/metrocity-free-topdown-character-pack', target: '_blank', rel: 'noopener noreferrer' }, 'Metro City'),
        ' by JIK-A-4')),
    grid,
    h('div', { class: 'approval-buttons' }, h('button', { type: 'submit' }, 'Save')));
  $('profile-body').replaceChildren(form);
  if (!$('profile').open) $('profile').showModal();
}

// ── Knowledge base ──────────────────────────────────────────────────────────

let knowledge = [];

async function loadKnowledge() {
  try {
    const res = await fetch('/api/knowledge');
    knowledge = (await res.json()).projects ?? [];
  } catch {
    knowledge = [];
  }
  renderKnowledge();
}

/** The tasks that were started from a plan, newest first (read from the live task list, so statuses stay current). */
function executionsOfPlan(key, file) {
  return [...state.tasks.values()].filter((t) => t.planEntry === `${key}/${file}`).sort((a, b) => b.createdAt - a.createdAt);
}

/** Shows a task's card on the Tasks tab. */
function showTask(taskId) {
  showTab('tasks');
  renderBoard();
  $(`task-${taskId}`)?.scrollIntoView({ block: 'center' });
}

/**
 * Execute plan (plans only), Archive / Restore and Delete for a document, as menu entries. Delete asks for a second click, in place, before it
 * removes anything: `run` receives the button so it can show "Confirm delete" on it.
 */
function knowledgeItems(project, entry, onDone = () => {}) {
  const run = async (action) => {
    try {
      knowledge = (await post(`/api/knowledge/${encodeURIComponent(project.key)}/${encodeURIComponent(entry.file)}/${action}`, {})).projects;
      renderKnowledge();
      onDone();
    } catch (err) {
      alert(err.message);
    }
  };
  let armed = null;
  let armedExecute = null;
  const executions = executionsOfPlan(project.key, entry.file);
  const execute = {
    label: executions.length ? 'Execute again' : 'Execute plan',
    title: project.path ? 'Start a code task that implements this approved plan' : 'This plan has no repository',
    disabled: !project.path, keepOpen: true,
    async run(button) {
      const label = button.textContent;
      if (executions.length && !armedExecute) {
        button.textContent = 'Click again to confirm';
        armedExecute = setTimeout(() => {
          armedExecute = null;
          button.textContent = label;
          closeMenuOf(button);
        }, 4000);
        return;
      }
      clearTimeout(armedExecute);
      armedExecute = null;
      button.disabled = true; // a second click while the task is being created would start a second pipeline
      try {
        const { task } = await post(`/api/knowledge/${encodeURIComponent(project.key)}/${encodeURIComponent(entry.file)}/execute`, {});
        state.tasks.set(task.id, task);
        $('knowledge-dialog').close();
        showTask(task.id);
      } catch (err) {
        button.disabled = false;
        alert(err.message);
        closeMenuOf(button);
      }
    },
  };
  return [
    ...(entry.kind === 'plan' && !entry.archived ? [execute] : []),
    {
      label: entry.archived ? 'Restore' : 'Archive',
      title: entry.archived ? 'Bring it back to the project' : 'Hide it and stop sharing it with the agents',
      run: () => run(entry.archived ? 'restore' : 'archive'),
    },
    {
      label: 'Delete', title: 'Delete this document for good', danger: true, keepOpen: true,
      run(button) {
        if (armed) {
          clearTimeout(armed);
          armed = null;
          run('delete');
          return;
        }
        button.textContent = 'Confirm delete';
        armed = setTimeout(() => {
          armed = null;
          button.textContent = 'Delete';
          closeMenuOf(button);
        }, 4000);
      },
    },
  ];
}

/** The same entries as plain buttons, for the document lists. */
function knowledgeButtons(project, entry, onDone = () => {}) {
  return knowledgeItems(project, entry, onDone).filter((item) => item.label !== 'Execute plan' && item.label !== 'Execute again').map((item) => {
    const button = h('button', { class: `${item.danger ? 'danger' : 'ghost'} small-btn`, type: 'button', title: item.title }, item.label);
    button.addEventListener('click', () => item.run(button));
    return button;
  });
}

function renderKnowledgeEntry(project, entry) {
  return h('article', { class: `kb-entry${entry.archived ? ' archived' : ''}` },
    h('div', { class: 'kb-head' },
      h('button', { class: 'kb-title', type: 'button', onclick: () => openKnowledge(`${project.key}/${entry.file}`) }, entry.title),
      entry.kind === 'plan' ? h('span', { class: 'chip' }, 'Plan') : null,
      h('span', { class: 'kb-date' }, entry.date),
      h('span', { class: 'kb-actions' }, knowledgeButtons(project, entry))),
    entry.goals.length
      ? h('div', { class: 'kb-block' }, h('div', { class: 'kb-label' }, 'Goals'),
          h('ul', {}, entry.goals.slice(0, 4).map((g) => h('li', {}, g))))
      : null,
    entry.decisions.length
      ? h('div', { class: 'kb-block' }, h('div', { class: 'kb-label' }, `Decisions (${entry.decisions.length})`),
          h('ul', {}, entry.decisions.slice(0, 6).map((d) => h('li', {}, d.title, d.decision ? h('span', { class: 'kb-why' }, ` — ${d.decision}`) : null))))
      : null);
}

function renderKnowledge() {
  const active = (p) => p.entries.filter((e) => !e.archived);
  const total = knowledge.reduce((n, p) => n + active(p).length, 0);
  $('knowledge-count').textContent = total ? String(total) : '';
  $('knowledge').replaceChildren(
    ...(knowledge.length
      ? knowledge.map((project, i) => {
          const archived = project.entries.filter((e) => e.archived);
          return h('details', { class: 'kb-project', open: i === 0 },
            h('summary', {}, h('strong', {}, project.name), ` · ${active(project).length} document${active(project).length === 1 ? '' : 's'}`,
              project.path ? h('span', { class: 'kb-path', title: project.path }, ` ${project.path}`) : null),
            ...active(project).map((entry) => renderKnowledgeEntry(project, entry)),
            archived.length
              ? h('details', { class: 'kb-archive' },
                  h('summary', {}, `Archived (${archived.length})`),
                  ...archived.map((entry) => renderKnowledgeEntry(project, entry)))
              : null);
        })
      : [h('div', { class: 'empty' }, 'Approved advisory documents and plans are kept here, by project: the goals set and why each decision was taken.')]),
  );
}

/** Copy, export and hand-off actions for an open document, as menu entries. Everything runs in the browser; nothing is uploaded. */
function documentExportItems(markdown, title) {
  // The result is shown on the entry itself for two seconds, then the menu closes.
  const flash = (button, text) => {
    const original = button.textContent;
    button.textContent = text;
    setTimeout(() => { button.textContent = original; closeMenuOf(button); }, 2000);
  };
  const html = () => renderMarkdown(markdown);

  return [
    {
      label: 'Open in Docs', title: 'Copies the formatted document, then opens a new Google Doc: paste it with Cmd/Ctrl+V', keepOpen: true,
      async run(button) {
        // Google Docs has no import-by-URL, so the formatted text goes on the clipboard and the new doc is opened for pasting.
        const win = window.open('https://docs.new', '_blank', 'noopener');
        try {
          const body = html();
          await navigator.clipboard.write([new ClipboardItem({
            'text/html': new Blob([body], { type: 'text/html' }),
            'text/plain': new Blob([markdown], { type: 'text/plain' }),
          })]);
          flash(button, 'Copied: paste in Docs');
        } catch {
          flash(button, win ? 'Open, then paste .md' : 'Pop-up blocked');
        }
      },
    },
    {
      label: 'Download PDF', title: 'Print dialog: choose "Save as PDF"',
      run() {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
        frame.srcdoc = `<!doctype html><meta charset="utf-8"><title>${title.replace(/[<&]/g, ' ')}</title>
          <style>body{font:12pt/1.5 system-ui,sans-serif;max-width:46em;margin:0 auto;color:#111}
          pre,code{font-family:ui-monospace,monospace;font-size:10pt}pre{white-space:pre-wrap;background:#f4f4f4;padding:8px}
          table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}</style>${html()}`;
        frame.onload = () => {
          frame.contentWindow.focus();
          frame.contentWindow.print();
          setTimeout(() => frame.remove(), 60000);
        };
        document.body.append(frame);
      },
    },
    {
      label: 'Copy .md', title: 'Copy the document as Markdown', keepOpen: true,
      async run(button) {
        try {
          await navigator.clipboard.writeText(markdown);
          flash(button, 'Copied');
        } catch {
          flash(button, 'Copy failed');
        }
      },
    },
  ];
}

/** The document open in the knowledge dialog: its place, text and whether the chat with the Director is shown. */
let openDoc = null;

/** The key of a document's conversation: the server keys threads of documents like this. */
const docThreadKey = (doc) => `doc:${doc.key}/${doc.file}`;

async function loadDocument(key, file) {
  try {
    const res = await fetch(`/api/knowledge/${encodeURIComponent(key)}/${encodeURIComponent(file)}`);
    if (res.ok) return (await res.json()).markdown;
  } catch { /* the caller shows it */ }
  return null;
}

async function openKnowledge(ref) {
  const [key, file] = ref.split('/');
  $('knowledge-body').replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
  if (!$('knowledge-dialog').open) $('knowledge-dialog').showModal();
  openDoc = { key, file, markdown: await loadDocument(key, file), chatOpen: false, input: null };
  renderDocument();
}

/** "Executed by:" followed by one button per task started from the open plan; nothing when there is none. */
function executionsLine(key, file) {
  const runs = executionsOfPlan(key, file);
  if (!runs.length) return null;
  return h('div', { class: 'detail-meta' }, 'Executed by: ',
    ...runs.map((t) => h('button', { class: 'chip', type: 'button', title: t.title, onclick: () => { $('knowledge-dialog').close(); showTask(t.id); } },
      `${t.id} · ${TASK_STATUS[t.status]}`)));
}

function renderDocument() {
  if (!openDoc) return;
  const { key, file, markdown } = openDoc;
  const project = knowledge.find((p) => p.key === key);
  const entry = project?.entries.find((e) => e.file === file);
  const article = h('article', { class: 'markdown' });
  // The renderer escapes the text and emits only its own tags.
  if (markdown === null) article.textContent = 'This document could not be loaded.';
  else article.innerHTML = renderMarkdown(markdown);
  $('knowledge-body').classList.toggle('with-chat', openDoc.chatOpen);
  $('knowledge-body').replaceChildren(...[
    h('div', { class: 'detail-head' },
      h('div', { class: 'kb-label' }, project ? `${project.name} · ${file.slice(0, 10)}${entry?.archived ? ' · archived' : ''}` : file),
      h('div', { class: 'kb-actions' },
        markdown !== null ? h('button', {
          class: openDoc.chatOpen ? 'small-btn' : 'ghost small-btn', type: 'button',
          title: 'Talk it over with the Director and change the document if needed',
          onclick: toggleDocumentChat,
        }, 'Chat with Director') : null,
        actionsMenu(((own) => [
          ...own.filter((item) => /^Execute/.test(item.label)),
          ...(markdown !== null ? documentExportItems(markdown, entry?.title ?? file) : []),
          ...own.filter((item) => !/^Execute/.test(item.label)),
        ])(project && entry ? knowledgeItems(project, entry, () => $('knowledge-dialog').close()) : [])))),
    ...(entry?.kind === 'plan' ? [executionsLine(key, file)] : []),
    h('div', { class: 'doc-scroll' }, article),
    openDoc.chatOpen ? h('section', { class: 'doc-chat', id: 'doc-chat' }) : null,
  ].filter(Boolean));
  if (openDoc.chatOpen) renderDocumentChat();
}

async function toggleDocumentChat() {
  if (openDoc.chatOpen) {
    openDoc.chatOpen = false;
    renderDocument();
    return;
  }
  const { key, file } = openDoc;
  try {
    const res = await fetch(`/api/knowledge/${encodeURIComponent(key)}/${encodeURIComponent(file)}/chat`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
    threadOf(docThreadKey(openDoc)).items = data.messages.map((message) => ({ message }));
  } catch (err) {
    alert(err.message);
    return;
  }
  openDoc.chatOpen = true;
  renderDocument();
}

/** The conversation with the Director about the open document. The text box is kept between redraws so typing is not lost. */
function renderDocumentChat() {
  const panel = $('doc-chat');
  if (!panel || !openDoc) return;
  const thread = threadOf(docThreadKey(openDoc));
  const { key, file } = openDoc;
  if (!openDoc.input) {
    const input = h('textarea', { rows: 2, placeholder: 'Ask about this document, or tell the Director what to change' });
    const send = async () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      try {
        await post(`/api/knowledge/${encodeURIComponent(key)}/${encodeURIComponent(file)}/chat`, { text });
      } catch (err) {
        input.value = text;
        alert(err.message);
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    openDoc.input = input;
    openDoc.send = send;
  }
  const bubble = ({ message, note }) => note
    ? h('div', { class: 'msg note' }, note)
    : message.from === 'director'
      ? h('div', { class: 'msg-row' }, avatar(profileOf('director').avatar, 20), h('div', { class: 'msg director' }, message.text))
      : h('div', { class: 'msg user' }, message.text);
  const box = h('div', { class: 'task-thread' },
    thread.items.length ? thread.items.map(bubble) : h('div', { class: 'empty' }, 'Ask about the goals and decisions, or ask for a change. The Director rewrites the document once you agree.'));
  panel.replaceChildren(...[
    box,
    thread.busy ? h('div', { class: 'detail-meta' }, 'The Director is answering…') : null,
    h('div', { class: 'task-chat-form' }, openDoc.input, h('button', { type: 'button', onclick: openDoc.send }, 'Send')),
  ].filter(Boolean));
  box.scrollTop = box.scrollHeight;
}

/** The Director rewrote the open document: show the new text and refresh the lists built from it. */
async function documentUpdated(key, file) {
  loadKnowledge();
  if (!openDoc || openDoc.key !== key || openDoc.file !== file) return;
  const markdown = await loadDocument(key, file);
  if (markdown === null || !openDoc) return;
  openDoc.markdown = markdown;
  renderDocument();
}

$('knowledge-dialog').addEventListener('close', () => { openDoc = null; });

// ── Billing ─────────────────────────────────────────────────────────────────

const billing = { loaded: false, loading: false, months: 6, data: null, error: null };

/** Loads the costs when the tab is first shown, and again on Refresh: the query takes a few seconds, so it is not run at startup. */
async function loadBilling(force = false) {
  if (billing.loading || (billing.loaded && !force)) return;
  billing.loading = true;
  billing.error = null;
  renderBilling();
  try {
    const res = await fetch(`/api/billing?months=${billing.months}`);
    billing.data = await res.json();
    billing.loaded = res.ok;
    billing.error = res.ok ? null : billing.data.error || 'Could not load the costs.';
  } catch {
    billing.error = 'Could not reach the server.';
  }
  billing.loading = false;
  renderBilling();
}

function formatCurrency(amount, currency) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function renderBilling() {
  const root = $('billing');
  const controls = h('div', { class: 'billing-controls' },
    h('label', {}, 'Last ',
      h('select', {
        'aria-label': 'Months to show',
        disabled: billing.loading,
        onchange: (e) => { billing.months = Number(e.target.value); loadBilling(true); },
      }, [1, 3, 6, 12].map((n) => h('option', { value: n, selected: n === billing.months }, `${n} month${n === 1 ? '' : 's'}`))),
    ),
    h('button', { class: 'ghost small-btn', type: 'button', disabled: billing.loading, onclick: () => loadBilling(true) }, billing.loading ? 'Loading…' : 'Refresh'));

  if (billing.data && billing.data.configured === false) {
    return root.replaceChildren(h('div', { class: 'empty' },
      'Billing is not set up. Set BILLING_TABLE (project.dataset.table) and BILLING_LOCATION, then restart the server. See the README, section Billing.'));
  }
  if (billing.error) {
    return root.replaceChildren(controls, h('div', { class: 'form-error', role: 'alert' }, billing.error));
  }
  if (!billing.data) return root.replaceChildren(controls, h('div', { class: 'empty' }, 'Loading…'));

  const projects = billing.data.projects;
  if (!projects.length) {
    return root.replaceChildren(controls, h('div', { class: 'empty' },
      'The export has no costs for this period yet. Google writes the first rows a few hours after the export is turned on.'));
  }

  const months = [...new Set(projects.flatMap((p) => p.months.map((m) => m.month)))].sort();
  const cell = (p, month) => p.months.find((m) => m.month === month)?.cost;
  const cellText = (v, currency) => (v === undefined ? '–' : formatCurrency(v, currency));
  const currencies = [...new Set(projects.map((p) => p.currency))];

  const table = h('table', { class: 'billing-table' },
    h('thead', {}, h('tr', {},
      h('th', { scope: 'col' }, 'Project'),
      months.map((m) => h('th', { scope: 'col', class: 'num' }, m)),
      h('th', { scope: 'col', class: 'num' }, 'Total'))),
    h('tbody', {}, projects.map((p) => h('tr', {},
      h('th', { scope: 'row' }, p.projectId, currencies.length > 1 ? h('span', { class: 'kb-path' }, ` ${p.currency}`) : null),
      months.map((m) => h('td', { class: 'num' }, cellText(cell(p, m), p.currency))),
      h('td', { class: 'num total' }, formatCurrency(p.total, p.currency))))),
    h('tfoot', {}, currencies.map((currency) => {
      const own = projects.filter((p) => p.currency === currency);
      return h('tr', {},
        h('th', { scope: 'row' }, currencies.length > 1 ? `All projects (${currency})` : 'All projects'),
        months.map((m) => h('td', { class: 'num' }, formatCurrency(own.reduce((n, p) => n + (cell(p, m) ?? 0), 0), currency))),
        h('td', { class: 'num total' }, formatCurrency(own.reduce((n, p) => n + p.total, 0), currency)));
    })));

  root.replaceChildren(controls, h('div', { class: 'billing-scroll' }, table),
    h('p', { class: 'kb-path' }, 'Net of credits, by usage month. Includes every Google Cloud project on the billing account, not only Firebase ones.'));
}

// ── Claude usage ────────────────────────────────────────────────────────────

const usage = { loaded: false, loading: false, days: 30, data: null, error: null };

/** Loads the consumption when the tab is first shown, and again on Refresh: reading the transcripts takes a moment the first time. */
async function loadUsage(force = false) {
  if (usage.loading || (usage.loaded && !force)) return;
  usage.loading = true;
  usage.error = null;
  renderUsage();
  try {
    const res = await fetch(`/api/claude-usage?days=${usage.days}`);
    usage.data = await res.json();
    usage.loaded = res.ok;
    usage.error = res.ok ? null : usage.data.error || 'Could not load the usage.';
  } catch {
    usage.error = 'Could not reach the server.';
  }
  usage.loading = false;
  renderUsage();
}

const usd = (n) => formatCurrency(n, 'USD');
const compact = (n) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const modelLabel = (id) => id.replace(/^claude-/, '');
const shareOf = (part, whole) => (whole > 0 ? part / whole : 0);

/** A cell with the number and a thin bar showing its share of the whole. */
function shareCell(value, whole) {
  const pct = Math.round(shareOf(value, whole) * 100);
  return h('td', { class: 'num' },
    h('span', { class: 'usage-share', title: `${pct}%` }, h('span', { style: `width:${pct}%` })), usd(value));
}

function usageTile(label, value, note) {
  return h('div', { class: 'usage-tile' }, h('div', { class: 'usage-tile-label' }, label),
    h('div', { class: 'usage-tile-value' }, value), note ? h('div', { class: 'kb-path' }, note) : null);
}


// Charts. Colors follow the model, not its rank: a model keeps its slot while the page lives,
// so changing the period never repaints the survivors. Slots beyond eight fold into grey.
const USAGE_SLOTS = 8;
const usageSlots = new Map();
const modelColor = (model) => {
  if (!usageSlots.has(model)) usageSlots.set(model, usageSlots.size);
  const slot = usageSlots.get(model);
  return slot < USAGE_SLOTS ? [`var(--u${slot + 1})`, `var(--u${slot + 1}-ink)`] : ['var(--u-other)', 'var(--u-other-ink)'];
};

const SVG_NS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, v);
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

/** One tooltip for every chart. Names come from the transcripts, so they go in as text, never as HTML. */
const usageTip = h('div', { class: 'usage-tip', role: 'tooltip', hidden: true });
function showTip(e, title, rows) {
  usageTip.replaceChildren(
    h('div', { class: 'usage-tip-title' }, title),
    ...rows.map((r) => h('div', { class: 'usage-tip-row' },
      h('span', { class: 'usage-key', style: `background:${r.color}` }), h('strong', {}, r.value), h('span', {}, r.name))));
  usageTip.hidden = false;
  const box = e.currentTarget.getBoundingClientRect();
  const x = e.clientX || box.left + box.width / 2;
  const y = e.clientY || box.top;
  const w = usageTip.offsetWidth;
  usageTip.style.left = `${Math.max(4, Math.min(x + 12, window.innerWidth - w - 4))}px`;
  usageTip.style.top = `${Math.max(4, y - usageTip.offsetHeight - 10)}px`;
}
const hideTip = () => { usageTip.hidden = true; };
const hover = (el, title, rows) => {
  for (const ev of ['pointermove', 'focus']) el.addEventListener(ev, (e) => showTip(e, title, rows));
  for (const ev of ['pointerleave', 'blur']) el.addEventListener(ev, hideTip);
};

function usageLegend(models) {
  return h('ul', { class: 'usage-legend' }, models.map((m) =>
    h('li', {}, h('span', { class: 'usage-key', style: `background:${modelColor(m.model)[0]}` }), modelLabel(m.model))));
}

function niceStep(v) {
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

/** Every calendar day from the first to the last, so a quiet day shows as a gap and not as a squeezed axis. */
function fillDays(days) {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const [y, m, d] = days[0].day.split('-').map(Number);
  const out = [];
  for (let at = new Date(y, m - 1, d); ; at.setDate(at.getDate() + 1)) {
    const key = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
    out.push(byDay.get(key) ?? { day: key, cost: 0, sessions: 0, models: {} });
    if (key >= days.at(-1).day) return out;
  }
}

/** Cost per day, stacked by model. */
function dayChart(data, width) {
  const days = fillDays(data.byDay);
  const order = data.byModel.map((m) => m.model);
  const H = 230, left = 46, right = 8, top = 22, bottom = 24;
  const W = Math.max(320, width), plotW = W - left - right, plotH = H - top - bottom;
  const peak = Math.max(...days.map((x) => x.cost), 0.01);
  const step = niceStep(peak / 4);
  const max = Math.ceil(peak / step) * step;
  const y = (v) => top + plotH - (v / max) * plotH;
  const slot = plotW / days.length;
  const barW = Math.min(24, Math.max(2, slot * 0.72));
  const svg = sv('svg', { class: 'usage-svg', viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': 'Cost per day, stacked by model' });

  for (let v = 0; v <= max + step / 2; v += step) {
    svg.append(sv('line', { class: 'usage-grid', x1: left, x2: W - right, y1: y(v), y2: y(v) }),
      sv('text', { class: 'usage-axis', x: left - 6, y: y(v) + 4, 'text-anchor': 'end' }, `$${compact(v)}`));
  }
  const every = Math.ceil(days.length / Math.max(2, Math.floor(plotW / 56)));
  let peakDone = false;
  days.forEach((day, i) => {
    const cx = left + slot * i + slot / 2;
    if (i % every === 0) svg.append(sv('text', { class: 'usage-axis', x: cx, y: H - 6, 'text-anchor': 'middle' }, day.day.slice(5)));
    const parts = order.filter((m) => (day.models[m] ?? 0) > 0);
    const g = sv('g', { class: 'usage-col' });
    let base = y(0);
    parts.forEach((m, k) => {
      const height = Math.max(1, (day.models[m] / max) * plotH);
      const isTop = k === parts.length - 1;
      const x = cx - barW / 2;
      const r = Math.min(4, height / 2, barW / 2);
      const drawn = isTop ? height : Math.max(1, height - 2); // a 2px surface gap between stacked segments
      const yt = base - drawn;
      const d = isTop
        ? `M${x},${base}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + barW - r}Q${x + barW},${yt} ${x + barW},${yt + r}V${base}Z`
        : `M${x},${base}V${yt}H${x + barW}V${base}Z`;
      g.append(sv('path', { class: 'usage-seg', d, fill: modelColor(m)[0] }));
      base -= height;
    });
    const hit = sv('rect', { class: 'usage-hit', x: cx - slot / 2, y: top, width: slot, height: plotH + 2, tabindex: 0, role: 'img',
      'aria-label': `${day.day}: ${usd(day.cost)}, ${day.sessions} sessions` });
    hover(hit, `${day.day} · ${usd(day.cost)}`, [...parts].reverse().map((m) => ({ color: modelColor(m)[0], value: usd(day.models[m]), name: modelLabel(m) })));
    g.append(hit);
    svg.append(g);
    if (!peakDone && day.cost === peak) {
      peakDone = true; // label the extreme only
      svg.append(sv('text', { class: 'usage-peak', x: Math.min(W - right - 20, Math.max(left + 20, cx)), y: y(peak) - 6, 'text-anchor': 'middle' }, usd(peak)));
    }
  });
  return svg;
}

/** How the total splits across models: one tall bar. A block too narrow for its share prints none; the legend and tooltip carry it. */
function shareBar(data, width) {
  const total = data.totals.cost;
  return h('div', { class: 'usage-share-bar', role: 'img', 'aria-label': 'Cost share by model' }, data.byModel.map((m) => {
    const share = shareOf(m.cost, total);
    const [fill, ink] = modelColor(m.model);
    const block = h('div', { class: 'usage-block', tabindex: 0, style: `flex:${m.cost} 1 0;background:${fill};color:${ink}`,
      'aria-label': `${modelLabel(m.model)}: ${usd(m.cost)}, ${Math.round(share * 100)}%` }, share * width >= 48 ? `${Math.round(share * 100)}%` : null);
    hover(block, modelLabel(m.model), [{ color: fill, value: usd(m.cost), name: `${(share * 100).toFixed(1)}% of the total` }]);
    return block;
  }));
}

/** The biggest projects, each bar split by model. Everything after the eighth is added up in one row. */
function projectBars(data) {
  const SHOWN = 8;
  const rows = data.byProject.slice(0, SHOWN).map((p) => ({ name: p.project, title: p.path, cost: p.cost, models: p.models }));
  const rest = data.byProject.slice(SHOWN);
  if (rest.length) {
    const models = {};
    for (const p of rest) for (const [m, u] of Object.entries(p.models)) models[m] = (models[m] ?? 0) + u.cost;
    rows.push({
      name: `${rest.length} other projects`, title: '', cost: rest.reduce((n, p) => n + p.cost, 0),
      models: Object.fromEntries(Object.entries(models).map(([m, c]) => [m, { cost: c }])),
    });
  }
  const max = Math.max(...rows.map((r) => r.cost), 0.01);
  return h('div', { class: 'usage-bars' }, rows.map((r) => {
    const parts = data.byModel.map((m) => m.model).filter((m) => (r.models[m]?.cost ?? 0) > 0);
    return h('div', { class: 'usage-bar-row' },
      h('span', { class: 'usage-bar-name', title: r.title }, r.name),
      h('div', { class: 'usage-bar-lane' },
        h('div', { class: 'usage-bar-track', style: `width:${(r.cost / max) * 100}%` }, parts.map((m, k) => {
          const seg = h('span', { class: `usage-bar-seg${k === parts.length - 1 ? ' last' : ''}`, tabindex: 0,
            style: `flex:${r.models[m].cost} 1 0;background:${modelColor(m)[0]}`, 'aria-label': `${r.name}, ${modelLabel(m)}: ${usd(r.models[m].cost)}` });
          hover(seg, r.name, [{ color: modelColor(m)[0], value: usd(r.models[m].cost), name: modelLabel(m) }]);
          return seg;
        })),
        h('span', { class: 'usage-bar-value' }, usd(r.cost))));
  }));
}

function usageCard(title, note, ...body) {
  return h('section', { class: 'usage-card' }, h('h3', { class: 'usage-h' }, title), note ? h('p', { class: 'kb-path' }, note) : null, ...body);
}

function renderUsage() {
  const root = $('claude-usage');
  const controls = h('div', { class: 'billing-controls' },
    h('label', {}, 'Period ',
      h('select', {
        'aria-label': 'Period to show',
        disabled: usage.loading,
        onchange: (e) => { usage.days = Number(e.target.value); loadUsage(true); },
      }, [[7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days'], [0, 'All time']]
        .map(([n, t]) => h('option', { value: n, selected: n === usage.days }, t)))),
    h('button', { class: 'ghost small-btn', type: 'button', disabled: usage.loading, onclick: () => loadUsage(true) }, usage.loading ? 'Loading…' : 'Refresh'));

  if (usage.error) return root.replaceChildren(controls, h('div', { class: 'form-error', role: 'alert' }, usage.error));
  if (!usage.data) return root.replaceChildren(controls, h('div', { class: 'empty' }, 'Loading…'));

  const d = usage.data;
  if (!d.totals.sessions) {
    return root.replaceChildren(controls, h('div', { class: 'empty' }, 'No Claude Code sessions with cost data in this period.'));
  }
  const t = d.totals;
  const promptTokens = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  const tiles = h('div', { class: 'usage-tiles' },
    usageTile('Total cost', usd(t.cost), `${t.sessions} sessions`),
    usageTile('Avg per session', usd(t.cost / t.sessions)),
    usageTile('Output tokens', compact(t.outputTokens)),
    usageTile('Input tokens', compact(t.inputTokens), `${compact(t.cacheWriteTokens)} cache writes`),
    usageTile('Cache hit rate', `${Math.round(shareOf(t.cacheReadTokens, promptTokens) * 100)}%`, `${compact(t.cacheReadTokens)} read from cache`));

  const num = (label) => h('th', { scope: 'col', class: 'num' }, label);
  const byModel = h('table', { class: 'billing-table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Model'), num('Sessions'), num('Input'), num('Output'), num('Cache read'), num('Cache write'), num('Cost'))),
    h('tbody', {}, d.byModel.map((m) => h('tr', {},
      h('th', { scope: 'row' }, modelLabel(m.model)),
      h('td', { class: 'num' }, m.sessions),
      h('td', { class: 'num' }, compact(m.inputTokens)),
      h('td', { class: 'num' }, compact(m.outputTokens)),
      h('td', { class: 'num' }, compact(m.cacheReadTokens)),
      h('td', { class: 'num' }, compact(m.cacheWriteTokens)),
      shareCell(m.cost, t.cost)))));

  const models = d.byModel.map((m) => m.model);
  const byProject = h('table', { class: 'billing-table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Project'), num('Sessions'),
      models.map((m) => num(modelLabel(m))), num('Cost'))),
    h('tbody', {}, d.byProject.map((p) => h('tr', {},
      h('th', { scope: 'row', title: p.path }, p.project),
      h('td', { class: 'num' }, p.sessions),
      models.map((m) => h('td', { class: 'num' }, p.models[m] ? usd(p.models[m].cost) : '–')),
      shareCell(p.cost, t.cost)))),
    h('tfoot', {}, h('tr', {}, h('th', { scope: 'row' }, 'All projects'), h('td', { class: 'num' }, t.sessions),
      d.byModel.map((m) => h('td', { class: 'num' }, usd(m.cost))), h('td', { class: 'num total' }, usd(t.cost)))));

  const width = Math.max(320, (root.clientWidth || 720) - 28);
  for (const m of d.byModel) modelColor(m.model); // first sight gives the biggest spender the first slot
  const charts = h('div', { class: 'usage-charts' },
    usageCard('Cost per day', `${d.byDay[0].day} to ${d.byDay.at(-1).day}, stacked by model`, usageLegend(d.byModel), dayChart(d, width)),
    usageCard('Share by model', null, shareBar(d, width), usageLegend(d.byModel)),
    usageCard('Top projects', 'Bar length is cost; each bar is split by model', usageLegend(d.byModel), projectBars(d)));

  const top = h('table', { class: 'billing-table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Most expensive sessions'), h('th', { scope: 'col' }, 'Started'), num('Cost'))),
    h('tbody', {}, d.topSessions.map((s) => h('tr', {},
      h('th', { scope: 'row', title: s.sessionId }, s.project),
      h('td', {}, new Date(s.startedAt).toLocaleString()),
      h('td', { class: 'num' }, usd(s.cost))))));

  root.replaceChildren(controls, tiles, charts, usageTip,
    h('h3', { class: 'usage-h' }, 'By model'), h('div', { class: 'billing-scroll' }, byModel),
    h('h3', { class: 'usage-h' }, 'By project'), h('div', { class: 'billing-scroll' }, byProject),
    h('div', { class: 'billing-scroll' }, top),
    h('p', { class: 'kb-path' },
      `Read from the Claude Code transcripts on this machine, priced by Claude Code. A session counts on the day it started, and its sub-agents are included.${d.skipped ? ` ${d.skipped} transcript${d.skipped === 1 ? ' has' : 's have'} no cost data and ${d.skipped === 1 ? 'is' : 'are'} left out.` : ''}`));
}

// ── Telemetry ───────────────────────────────────────────────────────────────

const localIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return localIso(d); };

/** `preset` is a number of days, 'all' or 'custom'; the dates are only read when it is custom. */
const telemetry = { loaded: false, loading: false, preset: '30', from: daysAgo(29), to: localIso(new Date()), data: null, error: null };

function telemetryQuery() {
  if (telemetry.preset === 'all') return '';
  if (telemetry.preset === 'custom') return `?from=${telemetry.from}&to=${telemetry.to}`;
  return `?from=${daysAgo(Number(telemetry.preset) - 1)}&to=${localIso(new Date())}`;
}

async function loadTelemetry(force = false) {
  if (telemetry.loading || (telemetry.loaded && !force)) return;
  if (telemetry.preset === 'custom' && (!telemetry.from || !telemetry.to || telemetry.from > telemetry.to)) {
    telemetry.error = 'Pick a start date that is not after the end date.';
    return renderTelemetry();
  }
  telemetry.loading = true;
  telemetry.error = null;
  renderTelemetry();
  try {
    const res = await fetch(`/api/telemetry${telemetryQuery()}`);
    telemetry.data = await res.json();
    telemetry.loaded = res.ok;
    telemetry.error = res.ok ? null : telemetry.data.error || 'Could not load the telemetry.';
  } catch {
    telemetry.error = 'Could not reach the server.';
  }
  telemetry.loading = false;
  renderTelemetry();
}

const percent = (n) => `${Math.round(n * 100)}%`;
function duration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return ms > 0 ? '<1 min' : '0 min';
  if (min < 60) return `${min} min`;
  const hours = min / 60;
  return hours < 48 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} d`;
}
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const KIND_LABEL = { code: 'Code (pull request)', dashboard: 'Dashboard', advisory: 'Advisory document', plan: 'Implementation plan' };
const STATUS_ORDER = [['done', 'Completed', '--u3'], ['failed', 'Failed', '--u8'], ['active', 'Active', '--u1'], ['cancelled', 'Cancelled', '--u-other'], ['interrupted', 'Interrupted', '--u4']];

/** Tasks per day: created, completed and failed side by side. */
function telemetryDayChart(days, width) {
  const series = [['created', 'Created', '--u1'], ['done', 'Completed', '--u3'], ['failed', 'Failed', '--u8']];
  const H = 210, left = 34, right = 8, top = 16, bottom = 24;
  const W = Math.max(320, width), plotW = W - left - right, plotH = H - top - bottom;
  const peak = Math.max(...days.map((d) => Math.max(d.created, d.done, d.failed)), 1);
  const step = Math.max(1, Math.ceil(niceStep(peak / 4)));
  const max = Math.ceil(peak / step) * step;
  const y = (v) => top + plotH - (v / max) * plotH;
  const slot = plotW / days.length;
  const barW = Math.max(2, Math.min(10, (slot * 0.8) / 3));
  const svg = sv('svg', { class: 'usage-svg', viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': 'Tasks per day' });
  for (let v = 0; v <= max; v += step) {
    svg.append(sv('line', { class: 'usage-grid', x1: left, x2: W - right, y1: y(v), y2: y(v) }),
      sv('text', { class: 'usage-axis', x: left - 6, y: y(v) + 4, 'text-anchor': 'end' }, v));
  }
  const every = Math.ceil(days.length / Math.max(2, Math.floor(plotW / 56)));
  days.forEach((day, i) => {
    const cx = left + slot * i + slot / 2;
    if (i % every === 0) svg.append(sv('text', { class: 'usage-axis', x: cx, y: H - 6, 'text-anchor': 'middle' }, day.day.slice(5)));
    const g = sv('g', { class: 'usage-col' });
    series.forEach(([key, , color], k) => {
      const v = day[key];
      if (v > 0) g.append(sv('rect', { class: 'usage-seg', x: cx + (k - 1.5) * barW, y: y(v), width: barW - 1, height: y(0) - y(v), rx: 1.5, fill: `var(${color})` }));
    });
    const hit = sv('rect', { class: 'usage-hit', x: cx - slot / 2, y: top, width: slot, height: plotH + 2, tabindex: 0, role: 'img',
      'aria-label': `${day.day}: ${day.created} created, ${day.done} completed, ${day.failed} failed` });
    hover(hit, day.day, series.map(([key, name, color]) => ({ color: `var(${color})`, value: day[key], name })));
    g.append(hit);
    svg.append(g);
  });
  return svg;
}

/** When the agents work: minutes per weekday and hour. Darker is busier; the number is in the tooltip. */
function occupancyMap(occ, width) {
  const left = 34, top = 4, bottom = 20, right = 4;
  const W = Math.max(320, width);
  const cw = (W - left - right) / 24, ch = 20;
  const H = top + ch * 7 + bottom;
  const peak = Math.max(...occ.grid.flat(), 1);
  const svg = sv('svg', { class: 'usage-svg', viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': 'Agent work by weekday and hour' });
  WEEKDAYS.forEach((name, d) => svg.append(sv('text', { class: 'usage-axis', x: left - 6, y: top + d * ch + ch / 2 + 4, 'text-anchor': 'end' }, name)));
  for (let hr = 0; hr < 24; hr += 3) svg.append(sv('text', { class: 'usage-axis', x: left + hr * cw + cw / 2, y: H - 6, 'text-anchor': 'middle' }, String(hr).padStart(2, '0')));
  occ.grid.forEach((row, d) => row.forEach((mins, hr) => {
    const cell = sv('rect', { class: 'heat-cell', x: left + hr * cw + 1, y: top + d * ch + 1, width: cw - 2, height: ch - 2, rx: 3, tabindex: 0, role: 'img',
      fill: mins > 0 ? 'var(--u1)' : 'var(--line)', 'fill-opacity': mins > 0 ? 0.18 + 0.82 * (mins / peak) : 0.5,
      'aria-label': `${WEEKDAYS[d]} ${String(hr).padStart(2, '0')}:00, ${Math.round(mins)} minutes of work` });
    hover(cell, `${WEEKDAYS[d]} ${String(hr).padStart(2, '0')}:00–${String((hr + 1) % 24).padStart(2, '0')}:00`,
      [{ color: 'var(--u1)', value: duration(mins * 60000), name: 'of agent work' }]);
    svg.append(cell);
  }));
  return svg;
}

/** Horizontal bars, one row per item, with the value at the end. */
function simpleBars(rows, color) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return h('div', { class: 'usage-bars' }, rows.map((r) => h('div', { class: 'usage-bar-row' },
    h('span', { class: 'usage-bar-name', title: r.title ?? r.name }, r.name),
    h('div', { class: 'usage-bar-lane' },
      h('div', { class: 'usage-bar-track', style: `width:${(r.value / max) * 100}%` },
        h('span', { class: 'usage-bar-seg last', style: `flex:1;background:var(${color})` })),
      h('span', { class: 'usage-bar-value' }, r.label ?? r.value)))));
}

function renderTelemetry() {
  const root = $('telemetry');
  const custom = telemetry.preset === 'custom';
  const dateInput = (key, label) => h('label', {}, `${label} `, h('input', {
    type: 'date', value: telemetry[key], disabled: telemetry.loading, 'aria-label': label,
    onchange: (e) => { telemetry[key] = e.target.value; loadTelemetry(true); },
  }));
  const controls = h('div', { class: 'billing-controls' },
    h('label', {}, 'Period ',
      h('select', {
        'aria-label': 'Period to show', disabled: telemetry.loading,
        onchange: (e) => { telemetry.preset = e.target.value; loadTelemetry(true); },
      }, [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['all', 'All time'], ['custom', 'Custom range']]
        .map(([v, t]) => h('option', { value: v, selected: v === telemetry.preset }, t)))),
    custom ? dateInput('from', 'From') : null,
    custom ? dateInput('to', 'To') : null,
    h('button', { class: 'ghost small-btn', type: 'button', disabled: telemetry.loading, onclick: () => loadTelemetry(true) }, telemetry.loading ? 'Loading…' : 'Refresh'));

  if (telemetry.error) return root.replaceChildren(controls, h('div', { class: 'form-error', role: 'alert' }, telemetry.error));
  if (!telemetry.data) return root.replaceChildren(controls, h('div', { class: 'empty' }, 'Loading…'));
  const d = telemetry.data;
  const t = d.totals;
  const knowledgeDocs = d.deliverables.knowledgeTotal;
  if (!t.tasks && !knowledgeDocs) return root.replaceChildren(controls, h('div', { class: 'empty' }, 'No tasks or documents in this period.'));

  const tiles = h('div', { class: 'usage-tiles' },
    usageTile('Tasks', String(t.tasks), `${t.byStatus.active} active now`),
    usageTile('Completed', percent(t.completedRate), `${t.byStatus.done} tasks`),
    usageTile('Failed', percent(t.failedRate), `${t.byStatus.failed} tasks`),
    usageTile('Success rate', t.tasks - t.byStatus.active ? percent(t.successRate) : '–', 'of the tasks that ended'),
    usageTile('Avg time to finish', t.avgDurationMs ? duration(t.avgDurationMs) : '–', 'completed tasks'),
    usageTile('Agent work time', duration(t.workMs), `${t.reworkRounds} rework rounds`),
    usageTile('Cost', usd(t.costUsd), `${usd(t.avgCostUsd)} per task`),
    usageTile('Deliverables', String(d.deliverables.documents + d.deliverables.pullRequests + d.deliverables.dashboards),
      `${d.deliverables.documents} documents · ${d.deliverables.pullRequests} PRs · ${d.deliverables.dashboards} dashboard${d.deliverables.dashboards === 1 ? '' : 's'}`));

  const insights = d.insights.length
    ? usageCard('Insights', 'Plain readings of the numbers below', h('ul', { class: 'tel-insights' }, d.insights.map((i) => h('li', {}, i))))
    : null;

  const width = Math.max(320, (root.clientWidth || 720) - 28);
  const statusRows = STATUS_ORDER.filter(([k]) => t.byStatus[k] > 0);
  const statusBar = h('div', { class: 'usage-share-bar', role: 'img', 'aria-label': 'Tasks by status' }, statusRows.map(([k, name, color]) => {
    const n = t.byStatus[k];
    const block = h('div', { class: 'usage-block', tabindex: 0, style: `flex:${n} 1 0;background:var(${color});color:var(${color}-ink)`,
      'aria-label': `${name}: ${n}` }, (n / t.tasks) * width >= 48 ? percent(n / t.tasks) : null);
    hover(block, name, [{ color: `var(${color})`, value: n, name: `${percent(n / t.tasks)} of the tasks` }]);
    return block;
  }));
  const statusLegend = h('ul', { class: 'usage-legend' }, statusRows.map(([k, name, color]) =>
    h('li', {}, h('span', { class: 'usage-key', style: `background:var(${color})` }), `${name} (${t.byStatus[k]})`)));

  const reasons = d.failureReasons.length
    ? usageCard('Common failure reasons', 'Errors of failed steps, grouped by cause (numbers and paths ignored)',
      h('div', { class: 'tel-reasons' }, d.failureReasons.map((f) => h('div', { class: 'tel-reason', title: f.example },
        h('div', { class: 'tel-reason-head' }, h('strong', {}, `${f.count}×`), h('span', {}, f.reason)),
        h('div', { class: 'kb-path' }, `Roles: ${f.roles.join(', ')}`)))))
    : usageCard('Common failure reasons', null, h('p', { class: 'kb-path' }, 'No failures in this period.'));

  const occ = d.occupancy;
  const occNote = occ.busiestDay === null ? 'No finished agent work in this period.'
    : `Busiest: ${WEEKDAYS[occ.busiestDay]} and ${String(occ.busiestHour).padStart(2, '0')}:00. Darker cells mean more agent minutes; local time.`;

  const num = (label) => h('th', { scope: 'col', class: 'num' }, label);
  const kinds = h('table', { class: 'billing-table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Task type'), num('Tasks'), num('Completed'), num('Failed'))),
    h('tbody', {}, d.byKind.map((k) => h('tr', {}, h('th', { scope: 'row' }, KIND_LABEL[k.kind]),
      h('td', { class: 'num' }, k.tasks), h('td', { class: 'num' }, k.done), h('td', { class: 'num' }, k.failed)))));
  const roles = h('table', { class: 'billing-table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Agent role'), num('Steps'), num('Failed'), num('Work time'), num('Cost'))),
    h('tbody', {}, d.byRole.map((r) => h('tr', {}, h('th', { scope: 'row' }, r.role),
      h('td', { class: 'num' }, r.steps), h('td', { class: 'num' }, r.failed), h('td', { class: 'num' }, duration(r.workMs)), h('td', { class: 'num' }, usd(r.costUsd))))));
  const docs = d.deliverables.knowledge.length
    ? h('table', { class: 'billing-table' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Knowledge base project'), num('Documents'), num('Archived'))),
      h('tbody', {}, d.deliverables.knowledge.map((p) => h('tr', {}, h('th', { scope: 'row' }, p.project),
        h('td', { class: 'num' }, p.documents), h('td', { class: 'num' }, p.archived)))))
    : null;

  root.replaceChildren(...[controls, tiles, insights,
    h('div', { class: 'usage-charts' },
      usageCard('Tasks per day', 'Created, completed and failed; a task counts as completed or failed on the day it ended',
        h('ul', { class: 'usage-legend' }, [['Created', '--u1'], ['Completed', '--u3'], ['Failed', '--u8']]
          .map(([n, c]) => h('li', {}, h('span', { class: 'usage-key', style: `background:var(${c})` }), n))),
        d.byDay.length ? telemetryDayChart(fillTelemetryDays(d.byDay), width) : h('p', { class: 'kb-path' }, 'No tasks in this period.')),
      usageCard('Tasks by status', null, statusBar, statusLegend),
      reasons,
      usageCard('When agents are busy', occNote, occupancyMap(occ, width))),
    usageTip,
    h('h3', { class: 'usage-h' }, 'Deliverables by task type'), h('div', { class: 'billing-scroll' }, kinds),
    h('h3', { class: 'usage-h' }, 'By agent role'), h('div', { class: 'billing-scroll' }, roles),
    docs ? h('h3', { class: 'usage-h' }, 'Documents in the knowledge base') : null,
    docs ? h('div', { class: 'billing-scroll' }, docs) : null,
    h('p', { class: 'kb-path' }, 'Tasks count on the day they were created. Work time is the time steps spent running; cost is what the agents reported.')].filter(Boolean));
}

/** Every calendar day in the span, so quiet days show as gaps. */
function fillTelemetryDays(days) {
  const byDay = new Map(days.map((x) => [x.day, x]));
  const [y, m, dd] = days[0].day.split('-').map(Number);
  const out = [];
  for (let at = new Date(y, m - 1, dd); ; at.setDate(at.getDate() + 1)) {
    const key = localIso(at);
    out.push(byDay.get(key) ?? { day: key, created: 0, done: 0, failed: 0 });
    if (key >= days.at(-1).day) return out;
  }
}

// ── Projects live ───────────────────────────────────────────────────────────

// The links live in data/links.json on the server, not in the code: the board
// loads them, and "Edit links" saves the whole list back.

const LINK_SECTIONS = [
  { key: 'projects', heading: 'Projects live', cardClass: 'pl-card', boxClass: 'pl-grid', empty: 'No projects yet.', namePlaceholder: 'My app', urlPlaceholder: 'https://my-app.web.app/' },
  { key: 'profiles', heading: 'Find me online', cardClass: 'pl-profile', boxClass: 'pl-profiles', empty: 'No profiles yet.', namePlaceholder: 'GitHub', urlPlaceholder: 'https://github.com/your-username' },
];

/** The links as saved, the copy being edited (null when not editing), and the last error. */
const linksView = { saved: { projects: [], profiles: [] }, draft: null, error: '', saving: false };

const externalLink = (cls, { name, url }) =>
  h('a', { class: cls, href: url, target: '_blank', rel: 'noopener noreferrer' },
    h('span', { class: 'pl-name' }, name), h('span', { class: 'pl-url' }, url.replace(/^https?:\/\//, '')));

async function loadLinks() {
  try {
    const res = await fetch('/api/links');
    if (!res.ok) throw new Error(`Error ${res.status}`);
    linksView.saved = await res.json();
    linksView.error = '';
  } catch (err) {
    linksView.error = `Could not load the links: ${err.message}`;
  }
  renderProjectsLive();
}

function startEditingLinks() {
  linksView.draft = JSON.parse(JSON.stringify(linksView.saved));
  linksView.error = '';
  renderProjectsLive();
}

function stopEditingLinks() {
  linksView.draft = null;
  linksView.error = '';
  renderProjectsLive();
}

async function saveLinks() {
  linksView.saving = true;
  linksView.error = '';
  renderProjectsLive();
  try {
    linksView.saved = await post('/api/links', linksView.draft);
    linksView.draft = null;
  } catch (err) {
    linksView.error = err.message;
  }
  linksView.saving = false;
  renderProjectsLive();
}

/** One row of the editor: name, address and a button to remove it. */
function linkRow(section, list, index) {
  const link = list[index];
  const field = (prop, label, placeholder, type, max) => h('input', {
    type, value: link[prop], placeholder, maxlength: max, autocomplete: 'off', spellcheck: false,
    'aria-label': `${label} of ${section.heading} ${index + 1}`,
    oninput: (e) => { link[prop] = e.target.value; },
  });
  return h('div', { class: 'pl-row' },
    field('name', 'Name', section.namePlaceholder, 'text', 60),
    field('url', 'Address', section.urlPlaceholder, 'url', 500),
    h('button', {
      class: 'ghost small-btn', type: 'button', title: 'Remove this link',
      'aria-label': `Remove ${link.name || `link ${index + 1}`}`,
      onclick: () => { list.splice(index, 1); renderProjectsLive(); },
    }, 'Remove'));
}

function renderLinksEditor() {
  const draft = linksView.draft;
  return h('form', {
    class: 'pl-editor',
    onsubmit: (e) => { e.preventDefault(); saveLinks(); },
  },
    ...LINK_SECTIONS.map((section) => h('section', {},
      h('h3', { class: 'pl-heading' }, section.heading),
      ...draft[section.key].map((_, i) => linkRow(section, draft[section.key], i)),
      draft[section.key].length === 0 && h('p', { class: 'pl-empty' }, section.empty),
      h('button', {
        class: 'ghost small-btn', type: 'button',
        onclick: () => { draft[section.key].push({ name: '', url: '' }); renderProjectsLive(); },
      }, 'Add link'))),
    linksView.error && h('div', { class: 'form-error', role: 'alert' }, linksView.error),
    h('div', { class: 'approval-buttons' },
      h('button', { type: 'submit', disabled: linksView.saving }, linksView.saving ? 'Saving…' : 'Save'),
      h('button', { class: 'ghost', type: 'button', disabled: linksView.saving, onclick: stopEditingLinks }, 'Cancel')));
}

function renderProjectsLive() {
  const root = $('projects-live');
  if (linksView.draft) return root.replaceChildren(renderLinksEditor());
  const { saved } = linksView;
  const empty = saved.projects.length + saved.profiles.length === 0;
  // h() skips false, so the conditional pieces go inside it: replaceChildren would print "false".
  root.replaceChildren(h('div', {},
    h('div', { class: 'pl-toolbar' },
      h('button', { class: 'ghost small-btn', type: 'button', onclick: startEditingLinks }, 'Edit links')),
    linksView.error && h('div', { class: 'form-error', role: 'alert' }, linksView.error),
    empty && !linksView.error && h('p', { class: 'pl-empty' }, 'No links yet. Use Edit links to add your apps and profiles.'),
    ...LINK_SECTIONS.filter((s) => saved[s.key].length).flatMap((s) => [
      h('h3', { class: 'pl-heading' }, s.heading),
      h('div', { class: s.boxClass }, ...saved[s.key].map((link) => externalLink(s.cardClass, link))),
    ])));
}
loadLinks();

// ── Board tabs ──────────────────────────────────────────────────────────────

const BOARD_TABS = ['office', 'agents', 'tasks', 'knowledge', 'billing', 'claude-usage', 'telemetry', 'projects-live'];

const navToggle = $('nav-toggle');
const navMenu = $('main-tabs');
const navItems = BOARD_TABS.map((id) => $(`tab-${id}`));

function setMenuOpen(open, focusItem = null) {
  navMenu.hidden = !open;
  navToggle.setAttribute('aria-expanded', String(open));
  if (open && focusItem) focusItem.focus();
}

function showTab(name) {
  for (const id of BOARD_TABS) {
    const on = id === name;
    const tab = $(`tab-${id}`);
    tab.classList.toggle('on', on);
    if (on) { tab.setAttribute('aria-current', 'page'); $('nav-current').textContent = tab.firstChild.textContent.trim(); } else tab.removeAttribute('aria-current');
    $(`panel-${id}`).hidden = !on;
  }
  if (name === 'billing') loadBilling();
  if (name === 'claude-usage') loadUsage();
  if (name === 'telemetry') loadTelemetry(true);
}

const currentItem = () => navItems.find((t) => t.classList.contains('on')) || navItems[0];

navToggle.addEventListener('click', () => setMenuOpen(navMenu.hidden));
navToggle.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); setMenuOpen(true, currentItem()); }
});
for (const id of BOARD_TABS) {
  $(`tab-${id}`).addEventListener('click', () => { showTab(id); setMenuOpen(false); navToggle.focus(); });
}
navMenu.addEventListener('keydown', (e) => {
  const i = navItems.indexOf(document.activeElement);
  const target = { ArrowDown: navItems[(i + 1) % navItems.length], ArrowUp: navItems[(i - 1 + navItems.length) % navItems.length],
    Home: navItems[0], End: navItems[navItems.length - 1] }[e.key];
  if (target) { e.preventDefault(); target.focus(); }
});
$('main-nav').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !navMenu.hidden) { setMenuOpen(false); navToggle.focus(); }
});
document.addEventListener('pointerdown', (e) => {
  if (!navMenu.hidden && !$('main-nav').contains(e.target)) setMenuOpen(false);
});
$('main-nav').addEventListener('focusout', (e) => {
  if (!navMenu.hidden && e.relatedTarget && !$('main-nav').contains(e.relatedTarget)) setMenuOpen(false);
});
showTab('tasks');

// Phones (not iPads) have no Office tab; leave it if the viewport shrinks while it is open.
const phoneQuery = window.matchMedia('(max-width: 600px)');
const leaveOfficeOnPhone = () => { if (phoneQuery.matches && !$('panel-office').hidden) showTab('tasks'); };
phoneQuery.addEventListener('change', leaveOfficeOnPhone);
leaveOfficeOnPhone();

// ── Chat ────────────────────────────────────────────────────────────────────

const chatToggle = $('chat-toggle');
function setChatCollapsed(collapsed) {
  document.querySelector('.chat').classList.toggle('collapsed', collapsed);
  chatToggle.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed ? 'Show chat' : 'Hide chat';
  chatToggle.setAttribute('aria-label', label);
  chatToggle.title = label;
  try { localStorage.setItem('chatCollapsed', collapsed ? '1' : '0'); } catch { /* no storage */ }
}
chatToggle.addEventListener('click', () => setChatCollapsed(chatToggle.getAttribute('aria-expanded') === 'true'));
try { if (localStorage.getItem('chatCollapsed') === '1') setChatCollapsed(true); } catch { /* no storage */ }

function renderChat() {
  const box = $('messages');
  box.replaceChildren(
    ...(state.chat.length
      ? state.chat.map((m) => m.from === 'director'
          ? h('div', { class: 'msg-row' }, avatar(profileOf('director').avatar, 20), h('div', { class: 'msg director' }, m.text))
          : h('div', { class: 'msg user' }, m.text))
      : [h('div', { class: 'empty' }, 'Pick a project and tell the Director what you need.')]),
  );
  box.scrollTop = box.scrollHeight;
  $('typing').hidden = !state.directorBusy;
  $('clear-chat').disabled = !state.chat.length || state.directorBusy;
  const director = profileOf('director');
  $('director-head').replaceChildren(avatar(director.avatar, 20), h('h2', {}, 'Director'));
}

function savedProject() {
  try { return localStorage.getItem('project'); } catch { return null; }
}

function renderProjects() {
  const select = $('project');
  const current = select.value || savedProject();
  select.replaceChildren(
    h('option', { value: '' }, state.projects.length ? 'No project' : 'Create or add a project'),
    ...state.projects.map((p) => h('option', { value: p, title: p }, baseName(p))),
  );
  if (state.projects.includes(current)) select.value = current;
  syncProjectPicker?.();
}

$('project').addEventListener('change', (e) => {
  try { localStorage.setItem('project', e.target.value); } catch { /* no storage */ }
});

function selectProject(path) {
  if (!state.projects.includes(path)) state.projects.push(path);
  renderProjects();
  $('project').value = path;
  $('project').dispatchEvent(new Event('change'));
}

/**
 * Replaces a native <select> with a button and a list drawn by the page, so the option text has a size we control
 * (the browser's own list is tiny in phone emulation). The <select> stays in the DOM, hidden, as the single source of
 * truth: the picker reads it, and a pick sets its value and fires its 'change' event, so the rest of the code is unchanged.
 */
function enhanceSelect(select, labelId) {
  const trigger = h('button', { class: 'picker-trigger', type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-labelledby': labelId });
  const list = h('div', { class: 'picker-list', role: 'listbox', 'aria-labelledby': labelId, tabindex: '-1', hidden: true });
  const root = h('div', { class: 'picker' }, trigger, list);
  select.hidden = true;
  select.after(root);

  const options = () => [...list.children];
  const close = (focusTrigger) => {
    if (list.hidden) return;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focusTrigger) trigger.focus();
  };
  const sync = () => {
    trigger.textContent = select.selectedOptions[0]?.textContent ?? '';
    trigger.title = select.value;
    // A refresh while the list is open (the projects reload on open) keeps the keyboard position.
    const at = options().indexOf(document.activeElement);
    list.replaceChildren(...[...select.options].map((o) => h('button', {
      class: 'picker-option', type: 'button', role: 'option', tabindex: '-1', title: o.value,
      'aria-selected': String(o.value === select.value),
      onclick: () => {
        select.value = o.value;
        select.dispatchEvent(new Event('change'));
        close(true);
      },
    }, o.textContent)));
    if (at >= 0) options()[at]?.focus();
  };
  const open = () => {
    // Lets the owner of the select refresh its options whenever the list opens.
    select.dispatchEvent(new Event('focus'));
    sync();
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    (options().find((o) => o.getAttribute('aria-selected') === 'true') ?? options()[0])?.focus();
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  };
  const move = (delta) => {
    const items = options();
    const i = items.indexOf(document.activeElement);
    items[Math.min(Math.max(i + delta, 0), items.length - 1)]?.focus();
  };

  trigger.addEventListener('click', () => (list.hidden ? open() : close(true)));
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) open(); }
  });
  list.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Home') { e.preventDefault(); options()[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); options().at(-1)?.focus(); }
    else if (e.key === 'Escape' || e.key === 'Tab') { close(e.key === 'Escape'); }
  });
  document.addEventListener('pointerdown', (e) => { if (!root.contains(e.target)) close(false); });
  select.addEventListener('change', sync);
  sync();
  return sync;
}
const syncProjectPicker = enhanceSelect($('project'), 'project-label');

// Picks up repositories created outside the board whenever the list is opened.
$('project').addEventListener('focus', async () => {
  try {
    const { projects } = await (await fetch('/api/projects')).json();
    if (projects.join('\n') === state.projects.join('\n')) return;
    const current = $('project').value;
    state.projects = projects;
    renderProjects();
    if (projects.includes(current)) $('project').value = current;
  } catch { /* keeps the current list */ }
});

/** Dialog to create a project or add an existing repository, with errors shown inline. */
function openProjectDialog(mode) {
  const creating = mode === 'new';
  const field = h('input', {
    type: 'text', id: 'project-field', required: true, autocomplete: 'off', spellcheck: false,
    maxlength: creating ? 64 : 500,
    placeholder: creating ? 'my-new-app' : '/Users/you/code/my-repo',
  });
  const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit' }, creating ? 'Create' : 'Add');
  const form = h('form', {
    class: 'profile-form',
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        const { path } = creating
          ? await post('/api/projects/create', { name: field.value.trim() })
          : await post('/api/projects', { path: field.value.trim() });
        $('project-dialog').close();
        selectProject(path);
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        submit.disabled = false;
        field.focus();
      }
    },
  },
    h('div', { class: 'detail-head' },
      h('h3', {}, creating ? 'New project' : 'Add an existing repository'),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('project-dialog').close() }, 'Close')),
    h('div', { class: 'detail-meta' }, creating
      ? `Creates a folder in ${state.projectsDir ?? 'your projects folder'} with a local git repository (branch main, first commit). No remote is created.`
      : 'Full path of a git repository in another folder. It needs at least one commit.'),
    h('label', { for: 'project-field' }, creating ? 'Project name' : 'Repository path'), field,
    error,
    h('div', { class: 'approval-buttons' }, submit));
  $('project-body').replaceChildren(form);
  if (!$('project-dialog').open) $('project-dialog').showModal();
  field.focus();
}

// ── WhatsApp notifications ──────────────────────────────────────────────────

async function loadWhatsApp() {
  const res = await fetch('/api/whatsapp');
  if (!res.ok) throw new Error(`Error ${res.status}`);
  state.whatsapp = await res.json();
  renderMeters();
  return state.whatsapp;
}

const WA_FIELDS = [
  { key: 'phoneNumberId', label: 'Phone number ID', type: 'text', env: 'WHATSAPP_PHONE_NUMBER_ID', placeholder: '123456789012345', hint: 'The ID of the sending number (WhatsApp → API Setup), not the phone number itself.' },
  { key: 'to', label: 'Your WhatsApp number', type: 'tel', env: 'AGENTS_POOL_WHATSAPP_TO', placeholder: '+34600111222', hint: 'International format, starting with +.' },
  { key: 'template', label: 'Message template (optional)', type: 'text', env: 'WHATSAPP_TEMPLATE', placeholder: 'agent_pool_update', hint: 'An approved template with one variable, {{1}}. Without it, messages are free text and arrive only within 24 hours of your last message to the number.' },
  { key: 'language', label: 'Template language', type: 'text', env: 'WHATSAPP_TEMPLATE_LANGUAGE', placeholder: 'en_US', hint: 'The language the template was approved in.' },
];
const E164 = /^\+\d{8,15}$/;
const normalizeNumber = (v) => v.trim().replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');

async function openWhatsApp() {
  $('whatsapp-body').replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
  if (!$('whatsapp-dialog').open) $('whatsapp-dialog').showModal();
  try {
    renderWhatsApp(await loadWhatsApp());
  } catch {
    $('whatsapp-body').replaceChildren(
      h('div', { class: 'detail-head' }, h('h3', {}, 'WhatsApp notifications'),
        h('button', { class: 'ghost', type: 'button', onclick: () => $('whatsapp-dialog').close() }, 'Close')),
      h('div', { class: 'form-error', role: 'alert' }, 'Could not load the WhatsApp settings. Close and try again.'));
  }
}

function renderWhatsApp(status) {
  const inputs = {};
  const errors = {};
  const groups = WA_FIELDS.map((f) => {
    const fromEnv = status.fromEnv[f.key];
    const id = `wa-${f.key}`;
    const hintText = fromEnv ? `Set by ${f.env}. Unset it to edit here.` : f.hint;
    errors[f.key] = h('div', { class: 'form-error', id: `${id}-error`, role: 'alert', hidden: true });
    inputs[f.key] = h('input', {
      type: f.type, id, autocomplete: 'off', spellcheck: false, maxlength: 80, placeholder: f.placeholder,
      disabled: fromEnv, 'aria-describedby': hintText ? `${id}-hint` : null,
      oninput: () => onEdit(f.key),
    });
    inputs[f.key].value = status[f.key] ?? '';
    return [
      h('label', { for: id, class: 'wa-label' }, f.label, fromEnv ? h('span', { class: 'chip' }, 'From env') : null),
      inputs[f.key],
      hintText ? h('div', { class: 'hint', id: `${id}-hint` }, hintText) : null,
      errors[f.key],
    ];
  });
  const saved = () => Object.fromEntries(WA_FIELDS.map((f) => [f.key, state.whatsapp[f.key] ?? '']));
  const dirty = () => WA_FIELDS.some((f) => !status.fromEnv[f.key] && inputs[f.key].value.trim() !== saved()[f.key]);

  const statusLine = h('div', { class: 'wa-status', 'aria-live': 'polite' });
  const setStatus = (kind, text) => {
    statusLine.replaceChildren(text ? h('div', { class: kind === 'error' ? 'form-error' : kind === 'ok' ? 'form-ok' : 'hint', role: kind === 'error' ? 'alert' : null }, text) : '');
  };
  const idleStatus = () => {
    const s = state.whatsapp;
    if (dirty()) return setStatus('hint', 'Save before testing. The test uses saved settings.');
    if (s.configured) return setStatus('hint', '');
    if (!s.phoneNumberId && !s.to) return setStatus('hint', 'Not configured yet. Fill in the fields and save.');
    setStatus('hint', `Missing: ${s.missing.join(', ')}`);
  };

  const testButton = h('button', { type: 'button', class: 'ghost' }, 'Send test message');
  const saveButton = h('button', { type: 'submit' }, 'Save');
  const syncTest = () => { testButton.disabled = !state.whatsapp.configured || dirty(); };
  const clearFieldError = (key) => {
    errors[key].hidden = true;
    inputs[key].removeAttribute('aria-invalid');
    const hint = inputs[key].getAttribute('aria-describedby')?.split(' ').filter((i) => !i.endsWith('-error')).join(' ');
    if (hint) inputs[key].setAttribute('aria-describedby', hint); else inputs[key].removeAttribute('aria-describedby');
  };
  const showFieldError = (key, message) => {
    errors[key].textContent = message;
    errors[key].hidden = false;
    inputs[key].setAttribute('aria-invalid', 'true');
    const ids = [inputs[key].getAttribute('aria-describedby'), errors[key].id].filter(Boolean).join(' ');
    inputs[key].setAttribute('aria-describedby', ids);
    inputs[key].focus();
  };
  function onEdit(key) {
    clearFieldError(key);
    idleStatus();
    syncTest();
  }

  testButton.addEventListener('click', async () => {
    testButton.disabled = true;
    testButton.textContent = 'Sending…';
    setStatus('hint', 'Sending…');
    try {
      const result = await post('/api/whatsapp/test', {});
      if (result.ok) setStatus('ok', `Test message sent${result.account ? ` from ${result.account}` : ''}. Check WhatsApp on your phone.`);
      else setStatus('error', result.error || 'The test message could not be sent.');
    } catch (err) {
      setStatus('error', `Could not send the test message: ${err.message}`);
    } finally {
      testButton.textContent = 'Send test message';
      syncTest();
    }
  });

  const form = h('form', {
    class: 'profile-form',
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      const body = {};
      for (const f of WA_FIELDS) {
        if (status.fromEnv[f.key]) continue;
        clearFieldError(f.key);
        body[f.key] = inputs[f.key].value.trim();
      }
      for (const key of ['to']) {
        if (body[key] && !E164.test(normalizeNumber(body[key]))) {
          return showFieldError(key, 'Use international format: + then 8 to 15 digits, e.g. +34600111222');
        }
      }
      saveButton.disabled = true;
      saveButton.textContent = 'Saving…';
      try {
        state.whatsapp = await post('/api/whatsapp', body);
        renderMeters();
        for (const f of WA_FIELDS) inputs[f.key].value = state.whatsapp[f.key] ?? '';
        idleStatus();
        if (state.whatsapp.configured) setStatus('ok', 'Saved.');
        else statusLine.prepend(h('div', { class: 'form-ok' }, 'Saved.'));
      } catch (err) {
        const field = WA_FIELDS.find((f) => err.field === f.key);
        if (field) showFieldError(field.key, err.message);
        else setStatus('error', `Could not save: ${err.message}`);
      } finally {
        saveButton.disabled = false;
        saveButton.textContent = 'Save';
        syncTest();
      }
    },
  },
    h('div', { class: 'detail-head' },
      h('h3', {}, 'WhatsApp notifications'),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('whatsapp-dialog').close() }, 'Close')),
    h('div', { class: 'detail-meta' }, 'Get a WhatsApp message when a step needs your approval or a task is done or fails.'),
    ...groups.flat(),
    h('div', { class: 'wa-label', id: 'wa-token-label' }, 'Access token',
      h('span', { class: status.tokenConfigured ? 'badge token-set' : 'badge' }, status.tokenConfigured ? 'Set' : 'Not set')),
    h('div', { class: 'hint' }, 'Read from WHATSAPP_ACCESS_TOKEN. It is never saved or shown here.'),
    h('details', { class: 'setup' },
      h('summary', {}, 'How to set up the Meta WhatsApp Cloud API'),
      h('ol', {},
        h('li', {}, 'In Meta for Developers, create an app with the WhatsApp product (a free test number is included).'),
        h('li', {}, 'In WhatsApp → API Setup, copy the ', h('b', {}, 'Phone number ID'), ' and add your number as a recipient (a code arrives on WhatsApp).'),
        h('li', {}, 'Create a token that does not expire: a system user in Business Settings with the whatsapp_business_messaging permission. Set it as ',
          h('code', {}, 'WHATSAPP_ACCESS_TOKEN'), ' in the environment before starting the pool.'),
        h('li', {}, 'Create a message template in WhatsApp Manager whose body has one variable, for example ',
          h('code', {}, 'Agent pool update: {{1}}'), ', and enter its name here once it is approved.'),
        h('li', {}, 'Press “Send test message”: it first reads the sending number, then sends.')),
      h('p', { class: 'hint' }, 'Without a template, the pool can message you only within 24 hours of your last message to the number.')),
    statusLine,
    h('div', { class: 'approval-buttons' }, testButton, saveButton));
  $('whatsapp-body').replaceChildren(form);
  idleStatus();
  syncTest();
  (WA_FIELDS.map((f) => inputs[f.key]).find((i) => !i.disabled) ?? testButton).focus();
}

$('whatsapp-open').addEventListener('click', openWhatsApp);

// ── Gmail notifications ─────────────────────────────────────────────────────

async function loadGmail() {
  const res = await fetch('/api/gmail');
  if (!res.ok) throw new Error(`Error ${res.status}`);
  state.gmail = await res.json();
  renderMeters();
  return state.gmail;
}

const GMAIL_FIELDS = [
  { key: 'user', label: 'Gmail address', type: 'email', env: 'GMAIL_USER', placeholder: 'you@gmail.com', hint: 'The account that sends the emails and owns the app password.' },
  { key: 'to', label: 'Send to (optional)', type: 'email', env: 'AGENTS_POOL_EMAIL_TO', placeholder: 'you@gmail.com', hint: 'Leave empty to send to the Gmail address above.' },
];
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

async function openGmail() {
  $('gmail-body').replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
  if (!$('gmail-dialog').open) $('gmail-dialog').showModal();
  try {
    renderGmail(await loadGmail());
  } catch {
    $('gmail-body').replaceChildren(
      h('div', { class: 'detail-head' }, h('h3', {}, 'Gmail notifications'),
        h('button', { class: 'ghost', type: 'button', onclick: () => $('gmail-dialog').close() }, 'Close')),
      h('div', { class: 'form-error', role: 'alert' }, 'Could not load the Gmail settings. Close and try again.'));
  }
}

function renderGmail(status) {
  const inputs = {};
  const errors = {};
  const groups = GMAIL_FIELDS.map((f) => {
    const fromEnv = status.fromEnv[f.key];
    const id = `gm-${f.key}`;
    const hintText = fromEnv ? `Set by ${f.env}. Unset it to edit here.` : f.hint;
    errors[f.key] = h('div', { class: 'form-error', id: `${id}-error`, role: 'alert', hidden: true });
    inputs[f.key] = h('input', {
      type: f.type, id, autocomplete: 'off', spellcheck: false, maxlength: 254, placeholder: f.placeholder,
      disabled: fromEnv, 'aria-describedby': `${id}-hint`,
      oninput: () => { errors[f.key].hidden = true; inputs[f.key].removeAttribute('aria-invalid'); idleStatus(); syncTest(); },
    });
    inputs[f.key].value = status[f.key] ?? '';
    return [
      h('label', { for: id, class: 'wa-label' }, f.label, fromEnv ? h('span', { class: 'chip' }, 'From env') : null),
      inputs[f.key],
      h('div', { class: 'hint', id: `${id}-hint` }, hintText),
      errors[f.key],
    ];
  });
  const dirty = () => GMAIL_FIELDS.some((f) => !status.fromEnv[f.key] && inputs[f.key].value.trim() !== (state.gmail[f.key] ?? ''));

  const statusLine = h('div', { class: 'wa-status', 'aria-live': 'polite' });
  const setStatus = (kind, text) => {
    statusLine.replaceChildren(text ? h('div', { class: kind === 'error' ? 'form-error' : kind === 'ok' ? 'form-ok' : 'hint', role: kind === 'error' ? 'alert' : null }, text) : '');
  };
  const idleStatus = () => {
    const s = state.gmail;
    if (dirty()) return setStatus('hint', 'Save before testing. The test uses saved settings.');
    setStatus('hint', s.configured ? '' : `Missing: ${s.missing.join(', ')}`);
  };

  const testButton = h('button', { type: 'button', class: 'ghost' }, 'Send test email');
  const saveButton = h('button', { type: 'submit' }, 'Save');
  const syncTest = () => { testButton.disabled = !state.gmail.configured || dirty(); };

  testButton.addEventListener('click', async () => {
    testButton.disabled = true;
    testButton.textContent = 'Sending…';
    setStatus('hint', 'Sending…');
    try {
      const result = await post('/api/gmail/test', {});
      if (result.ok) setStatus('ok', `Test email sent to ${result.to}. Check the inbox (and spam).`);
      else setStatus('error', result.error || 'The test email could not be sent.');
    } catch (err) {
      setStatus('error', `Could not send the test email: ${err.message}`);
    } finally {
      testButton.textContent = 'Send test email';
      syncTest();
    }
  });

  const showFieldError = (key, message) => {
    errors[key].textContent = message;
    errors[key].hidden = false;
    inputs[key].setAttribute('aria-invalid', 'true');
    inputs[key].focus();
  };

  const form = h('form', {
    class: 'profile-form',
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      const body = {};
      for (const f of GMAIL_FIELDS) {
        if (status.fromEnv[f.key]) continue;
        errors[f.key].hidden = true;
        body[f.key] = inputs[f.key].value.trim();
        if (body[f.key] && !EMAIL_RE.test(body[f.key])) return showFieldError(f.key, 'Use a full email address, e.g. you@gmail.com');
      }
      saveButton.disabled = true;
      saveButton.textContent = 'Saving…';
      try {
        state.gmail = await post('/api/gmail', body);
        renderMeters();
        for (const f of GMAIL_FIELDS) inputs[f.key].value = state.gmail[f.key] ?? '';
        idleStatus();
        if (state.gmail.configured) setStatus('ok', 'Saved.');
        else statusLine.prepend(h('div', { class: 'form-ok' }, 'Saved.'));
      } catch (err) {
        const field = GMAIL_FIELDS.find((f) => err.field === f.key);
        if (field) showFieldError(field.key, err.message);
        else setStatus('error', `Could not save: ${err.message}`);
      } finally {
        saveButton.disabled = false;
        saveButton.textContent = 'Save';
        syncTest();
      }
    },
  },
    h('div', { class: 'detail-head' },
      h('h3', {}, 'Gmail notifications'),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('gmail-dialog').close() }, 'Close')),
    h('div', { class: 'detail-meta' }, 'Get an email when a step needs your approval or a task is done or fails.'),
    ...groups.flat(),
    h('div', { class: 'wa-label' }, 'App password',
      h('span', { class: status.passwordConfigured ? 'badge token-set' : 'badge' }, status.passwordConfigured ? 'Set' : 'Not set')),
    h('div', { class: 'hint' }, 'Read from GMAIL_APP_PASSWORD. It is never saved or shown here.'),
    h('details', { class: 'setup' },
      h('summary', {}, 'How to create a Gmail app password'),
      h('ol', {},
        h('li', {}, 'In your Google Account, turn on ', h('b', {}, '2-Step Verification'), ' (Security).'),
        h('li', {}, 'Open ', h('b', {}, 'App passwords'), ' (search for it in your Google Account) and create one named “Agent pool”.'),
        h('li', {}, 'Copy the 16 letters (spaces do not matter) and set them as ', h('code', {}, 'GMAIL_APP_PASSWORD'),
          ' in the environment before starting the pool.'),
        h('li', {}, 'Fill in your Gmail address above, save, and press “Send test email”.')),
      h('p', { class: 'hint' }, 'Emails go through smtp.gmail.com. Revoke the app password in your Google Account to stop them.')),
    statusLine,
    h('div', { class: 'approval-buttons' }, testButton, saveButton));
  $('gmail-body').replaceChildren(form);
  idleStatus();
  syncTest();
  (GMAIL_FIELDS.map((f) => inputs[f.key]).find((i) => !i.disabled) ?? testButton).focus();
}

$('gmail-open').addEventListener('click', openGmail);

$('new-project').addEventListener('click', () => openProjectDialog('new'));
$('add-project').addEventListener('click', () => openProjectDialog('add'));

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  syncClear();
  try {
    await post('/api/chat', { text, project: $('project').value || null });
  } catch (err) {
    input.value = text;
    syncClear();
    alert(err.message);
  }
});

/** The Clear button works only when there is text to clear. */
function syncClear() {
  $('clear-input').disabled = !$('input').value;
}
$('input').addEventListener('input', syncClear);
$('clear-input').addEventListener('click', () => {
  $('input').value = '';
  syncClear();
  resetDictation?.(); // text still being dictated must not come back
  $('input').focus();
});

$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

// Clearing the conversation deletes it for good, so the button asks for a second click, in place.
{
  const button = $('clear-chat');
  let armed = null;
  button.addEventListener('click', async () => {
    if (!armed) {
      button.textContent = 'Confirm clear';
      armed = setTimeout(() => {
        armed = null;
        button.textContent = 'Clear chat';
      }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    button.textContent = 'Clear chat';
    if (canSpeak) speechSynthesis.cancel();
    try {
      await post('/api/chat/clear', {});
    } catch (err) {
      alert(err.message);
    }
  });
}

// ── Voice ───────────────────────────────────────────────────────────────────
// Dictation and read-aloud with the browser's own speech features. Dictation
// uses the browser's language; replies are read with an English voice, since
// the Director answers in English.

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const canSpeak = 'speechSynthesis' in window;
const DICTATION_LANGS = ['en-US', 'es-ES'];
let dictationLang = DICTATION_LANGS.includes(navigator.language) ? navigator.language
  : navigator.language?.toLowerCase().startsWith('es') ? 'es-ES' : 'en-US';
try {
  const saved = localStorage.getItem('dictation-lang');
  if (DICTATION_LANGS.includes(saved)) dictationLang = saved;
} catch { /* no storage */ }
$('dictation-lang').value = dictationLang;
$('dictation-lang').addEventListener('change', (e) => {
  dictationLang = e.target.value;
  try { localStorage.setItem('dictation-lang', dictationLang); } catch { /* no storage */ }
});
const HINT = $('hint').textContent;
let recognition = null;
/** While dictating: forgets what was dictated so far (set by toggleMic). */
let resetDictation = null;
let speakReplies = false;
try { speakReplies = localStorage.getItem('speak') === '1'; } catch { /* no storage */ }

/** Reads a text aloud, when spoken replies are on. */
function speak(text) {
  if (!speakReplies || !canSpeak || !text) return;
  const clean = text.replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim();
  const utterance = new SpeechSynthesisUtterance(clean);
  utterance.lang = 'en-US';
  utterance.onstart = () => startSpeaking();
  utterance.onend = utterance.onerror = () => stopSpeaking();
  const voice = speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().startsWith('en'));
  if (voice) utterance.voice = voice;
  speechSynthesis.speak(utterance);
}

// While it speaks, the Director's character shows it in the office.
function startSpeaking() {
  voiceState.speaking = true;
  updateOffice();
}
function stopSpeaking() {
  if (canSpeak && speechSynthesis.speaking) return;
  voiceState.speaking = false;
  updateOffice();
}

function renderSpeakToggle() {
  const button = $('speak-toggle');
  button.textContent = `Voice: ${speakReplies ? 'on' : 'off'}`;
  button.setAttribute('aria-pressed', String(speakReplies));
  button.title = canSpeak
    ? "Read the Director's replies and the team's alerts aloud"
    : 'This browser cannot read aloud';
  button.disabled = !canSpeak;
}

$('speak-toggle').addEventListener('click', () => {
  speakReplies = !speakReplies;
  try { localStorage.setItem('speak', speakReplies ? '1' : '0'); } catch { /* no storage */ }
  if (!speakReplies && canSpeak) {
    speechSynthesis.cancel();
    stopSpeaking();
  }
  renderSpeakToggle();
  if (speakReplies) speak('Voice on.');
});

function setListening(on, message) {
  voiceState.listening = on;
  updateOffice();
  const mic = $('mic');
  mic.classList.toggle('listening', on);
  mic.setAttribute('aria-pressed', String(on));
  mic.textContent = on ? 'Listening…' : 'Speak';
  $('hint').textContent = message || (on ? 'Listening. It keeps recording through pauses; press again to stop, then press Send.' : HINT);
}

const MIC_ERRORS = {
  'not-allowed': 'Allow this page to use the microphone to dictate.',
  'service-not-allowed': 'The browser has speech dictation blocked.',
  'no-speech': "I didn't hear you. Press Speak and try again.",
  'audio-capture': 'No microphone found.',
  network: 'Dictation needs an internet connection in this browser.',
};

/** Starts listening and keeps going through pauses; pressing again stops, leaving the text in the box until the user sends it. */
function toggleMic() {
  if (!Recognition) return;
  if (recognition) {
    recognition.stopRequested = true;
    recognition.stop();
    return;
  }
  if (canSpeak) speechSynthesis.cancel();
  const input = $('input');
  let before = input.value.trim();
  let discard = false; // the next end of a session drops what was dictated
  let committed = ''; // text from earlier sessions of this dictation
  let current = ''; // final + interim text of the running session
  let failure = '';
  let stopRequested = false;
  const compose = () => [before, (committed + ' ' + current).trim()].filter(Boolean).join(' ');

  const begin = () => {
    const rec = new Recognition();
    recognition = rec;
    rec.lang = dictationLang;
    rec.interimResults = true;
    rec.continuous = true;
    current = '';
    rec.onresult = (e) => {
      current = '';
      for (const result of e.results) current += result[0].transcript;
      current = current.trim();
      input.value = compose();
      syncClear();
    };
    rec.onerror = (e) => {
      if (e.error === 'aborted') return;
      if (e.error === 'no-speech' && (committed || current)) return;
      failure = MIC_ERRORS[e.error] || `Dictation failed (${e.error}).`;
    };
    rec.onend = () => {
      committed = discard ? '' : (committed + ' ' + current).trim();
      discard = false;
      current = '';
      stopRequested = stopRequested || rec.stopRequested;
      if (!stopRequested && !failure) {
        try {
          begin();
          return;
        } catch { /* cannot restart: end the dictation */ }
      }
      recognition = null;
      resetDictation = null;
      setListening(false, failure);
      if (!failure && committed) input.focus(); // it is sent only when the user presses Send
    };
    rec.start();
  };

  resetDictation = () => {
    before = '';
    committed = '';
    current = '';
    discard = true;
    recognition?.abort(); // its end starts a fresh session
  };
  setListening(true);
  begin();
}

$('mic').addEventListener('click', toggleMic);
document.addEventListener('keydown', (e) => {
  if (e.altKey && e.code === 'KeyM') {
    e.preventDefault();
    toggleMic();
  }
});

if (!Recognition) {
  $('mic').disabled = true;
  $('mic').title = 'This browser does not support dictation. Use Chrome, Edge or Safari.';
  $('hint').textContent = '';
} else {
  $('mic').title = 'Dictate a message (Alt+M)';
}
renderSpeakToggle();

/** Spoken alerts for what needs your attention. */
function announceStep(step, before) {
  if (step.status === 'awaiting_approval' && before !== 'awaiting_approval') {
    speak(step.key === 'integration'
      ? (state.tasks.get(step.taskId)?.kind === 'dashboard'
        ? `${agentName(step)} has a dashboard ready to publish, waiting for your approval.`
        : state.tasks.get(step.taskId)?.kind === 'advisory'
          ? `${agentName(step)} has the final document ready for your approval.`
          : state.tasks.get(step.taskId)?.kind === 'plan'
            ? `${agentName(step)} has the final plan ready for your approval.`
            : `${agentName(step)} has a pull request ready for your approval.`)
      : `${agentName(step)} is waiting for your approval.`);
  }
}

function announceTask(task, before) {
  if (before !== 'active' || task.status === 'active') return;
  if (task.status === 'cancelled' || task.status === 'interrupted') return;
  speak(task.status === 'done' ? `Task done: ${task.title}` : `Task failed: ${task.title}`);
}

// ── Server ──────────────────────────────────────────────────────────────────

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { field: data.field });
  return data;
}

async function loadState() {
  const data = await (await fetch('/api/state')).json();
  state.tasks = new Map(data.tasks.map((t) => [t.id, t]));
  state.steps = new Map(data.steps.map((s) => [s.id, s]));
  Object.assign(state, {
    clickUp: data.clickUp, projectsDir: data.projectsDir,
    roles: data.roles, profiles: data.profiles, chat: data.chat, projects: data.projects,
    limits: data.limits, maxConcurrency: data.maxConcurrency, directorBusy: data.directorBusy,
  });
  const rank = (name) => (ROLE_ORDER.includes(name) ? ROLE_ORDER.indexOf(name) : ROLE_ORDER.length);
  state.roles.sort((a, b) => rank(a.name) - rank(b.name));
  renderProjects();
  renderChat();
  renderBoard();
  if (!office) {
    office = mountOffice($('office-scene'));
    office.setRoom(activeRoom);
  }
  updateOffice();
}

function connect() {
  const source = new EventSource('/api/events');
  source.onopen = () => {
    $('conn').classList.add('on');
    loadState();
    loadKnowledge();
    loadWhatsApp().catch(() => {});
    loadGmail().catch(() => {});
  };
  source.onerror = () => $('conn').classList.remove('on');
  source.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'step') {
      const before = state.steps.get(ev.step.id)?.status;
      state.steps.set(ev.step.id, ev.step);
      announceStep(ev.step, before);
      if (before === 'running' && (ev.step.status === 'done' || ev.step.status === 'awaiting_approval')) {
        recentResult.set(ev.step.role, { kind: 'done', at: Date.now() });
      } else if (before === 'running' && ev.step.status === 'failed') {
        recentResult.set(ev.step.role, { kind: 'error', at: Date.now() });
      }
      if (ev.step.id === openStepId) renderDetail();
      renderBoard();
    } else if (ev.type === 'task') {
      const before = state.tasks.get(ev.task.id)?.status;
      state.tasks.set(ev.task.id, ev.task);
      announceTask(ev.task, before);
      renderBoard();
      if (openChatTaskId === ev.task.id && $('task-chat-dialog').open) renderTaskChat();
      if (ev.task.knowledgeEntry && !knowledge.some((p) => p.entries.some((e) => ev.task.knowledgeEntry.endsWith(`/${e.file}`)))) loadKnowledge();
    } else if (ev.type === 'task-deleted') {
      state.tasks.delete(ev.taskId);
      for (const [id, s] of state.steps) if (s.taskId === ev.taskId) state.steps.delete(id);
      renderBoard();
    } else if (ev.type === 'activity') {
      const step = state.steps.get(ev.stepId);
      if (step) step.lastActivity = ev.text;
      renderAgents();
    } else if (ev.type === 'chat' && ev.message.taskId) {
      // A task conversation: it never touches the global chat, and is not read aloud.
      changeThread(ev.message.taskId, (thread) => {
        if (!thread.items.some((i) => i.message?.id === ev.message.id)) thread.items.push({ message: ev.message });
      });
    } else if (ev.type === 'document-updated') {
      documentUpdated(ev.key, ev.file);
    } else if (ev.type === 'chat-removed') {
      changeThread(ev.taskId, (thread) => { thread.items = thread.items.filter((i) => i.message?.id !== ev.id); });
    } else if (ev.type === 'task-chat-note') {
      changeThread(ev.taskId, (thread) => thread.items.push({ note: ev.text }));
    } else if (ev.type === 'chat') {
      if (!state.chat.some((m) => m.id === ev.message.id)) {
        state.chat.push(ev.message);
        if (ev.message.from === 'director') speak(ev.message.text);
      }
      renderChat();
    } else if (ev.type === 'chat-cleared') {
      state.chat = [];
      renderChat();
    } else if (ev.type === 'director' && ev.taskId) {
      changeThread(ev.taskId, (thread) => { thread.busy = ev.busy; });
    } else if (ev.type === 'director') {
      state.directorBusy = ev.busy;
      updateOffice();
      renderChat();
      renderAgents();
    } else if (ev.type === 'limits') {
      state.limits = ev.limits;
      renderMeters();
    } else if (ev.type === 'profiles') {
      state.profiles = ev.profiles;
      renderChat();
      renderBoard();
      updateOffice();
    } else if (ev.type === 'projects') {
      state.projects = ev.projects;
      renderProjects();
    }
  };
}

// Refresh the timers without redrawing the board, so clicks and focus are not interrupted.
setInterval(() => {
  updateOffice();
  for (const el of document.querySelectorAll('[data-live]')) {
    const step = state.steps.get(el.dataset.live);
    if (step?.status === 'running') el.textContent = liveText(step, el.dataset.model === '1');
  }
}, 1000);

connect();
