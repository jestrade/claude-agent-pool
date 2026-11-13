'use strict';

const state = {
  tasks: new Map(),
  steps: new Map(),
  roles: [],
  profiles: {},
  chat: [],
  projects: [],
  limits: null,
  maxConcurrency: 0,
  directorBusy: false,
};
let openStepId = null;

const $ = (id) => document.getElementById(id);

/** Crea un elemento. El texto siempre entra como texto, nunca como HTML. */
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

// ── Avatares ────────────────────────────────────────────────────────────────

function seededRandom(seed) {
  let a = 2166136261;
  for (let i = 0; i < seed.length; i++) a = Math.imul(a ^ seed.charCodeAt(i), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Avatar circular de píxeles: la misma semilla produce siempre el mismo dibujo. */
function avatar(seed, size = 40, working = false) {
  const NS = 'http://www.w3.org/2000/svg';
  const CELLS = 6;
  const rand = seededRandom(seed || 'agente');
  const hue = Math.floor(rand() * 360);
  const hues = [hue, hue, (hue + 25 + Math.floor(rand() * 50)) % 360];
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${CELLS} ${CELLS}`);
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `avatar${working ? ' working' : ''}`);
  for (let y = 0; y < CELLS; y++) {
    for (let x = 0; x < CELLS; x++) {
      const cell = document.createElementNS(NS, 'rect');
      cell.setAttribute('x', x);
      cell.setAttribute('y', y);
      cell.setAttribute('width', 1.02);
      cell.setAttribute('height', 1.02);
      const h2 = hues[Math.floor(rand() * hues.length)];
      cell.setAttribute('fill', `hsl(${h2} ${60 + Math.floor(rand() * 35)}% ${22 + Math.floor(rand() * 60)}%)`);
      svg.append(cell);
    }
  }
  return svg;
}

const profileOf = (role) => state.profiles[role] ?? { name: role, avatar: role, description: '' };
const agentName = (step) => profileOf(step.role).name;

const STATUS = {
  waiting: 'Esperando',
  queued: 'En cola',
  running: 'Trabajando',
  awaiting_approval: 'Espera tu aprobación',
  done: 'Hecho',
  failed: 'Falló',
  skipped: 'Omitido',
};
const TASK_STATUS = { active: 'En curso', done: 'Terminada', failed: 'Fallida' };
const GRAPH = [['triage'], ['spec'], ['diseno_tecnico', 'diseno_visual'], ['desarrollo'], ['pruebas', 'revision']];
const LIVE = ['running', 'awaiting_approval', 'waiting', 'queued'];

const money = (n) => `$${n.toFixed(n < 1 ? 3 : 2)}`;
const baseName = (p) => p.split('/').filter(Boolean).pop() ?? p;

function elapsed(from, to = Date.now()) {
  const s = Math.max(0, Math.round((to - from) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** A quién espera un paso. Un paso omitido no desbloquea: se mira de qué dependía. */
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
    const blockers = waitingOn(step).map(agentName);
    return blockers.length ? `Espera a ${blockers.join(' y ')}` : STATUS.waiting;
  }
  if (step.status === 'queued') return 'En cola (sin cupo)';
  if (step.status === 'running' && step.startedAt) return `Trabajando · ${elapsed(step.startedAt)}`;
  if (step.status === 'done' && step.verdict) return step.verdict === 'approved' ? 'Aprobado' : 'Rechazado';
  return STATUS[step.status];
}

const liveText = (step, withModel) =>
  stepStateText(step) + (withModel && step.status === 'running' ? ` · ${step.model}` : '');

// ── Cabecera ────────────────────────────────────────────────────────────────

function renderMeters() {
  const steps = [...state.steps.values()];
  const running = steps.filter((s) => s.status === 'running').length;
  const startOfDay = new Date().setHours(0, 0, 0, 0);
  const today = steps
    .filter((s) => (state.tasks.get(s.taskId)?.createdAt ?? 0) >= startOfDay)
    .reduce((sum, s) => sum + s.costUsd, 0);
  const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)} %`);
  const meter = (label, value) => h('span', { class: 'meter' }, `${label} `, h('b', {}, value));
  $('meters').replaceChildren(
    meter('Agentes activos', `${running} de ${state.maxConcurrency}`),
    meter('Costo equivalente hoy', money(today)),
    meter('Límite del plan, 5 h', pct(state.limits?.fiveHour)),
    meter('7 días', pct(state.limits?.sevenDay)),
  );
}

// ── Agentes ─────────────────────────────────────────────────────────────────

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
          class: 'avatar-button', type: 'button', title: `Cambiar nombre y avatar de ${profile.name}`,
          'aria-label': `Editar a ${profile.name}`, onclick: () => openProfile(role.name),
        }, avatar(profile.avatar, 44, status === 'running')),
        h('div', { class: 'agent-id' },
          h('div', { class: 'agent-name' }, profile.name),
          h('div', { class: 'agent-role' }, role.title)),
        h('span', { class: 'badge' }, status ? STATUS[status] : 'Libre')),
      h('div', { class: 'agent-desc' }, profile.description),
      isDirector && state.directorBusy ? h('div', { class: 'agent-line' }, 'Respondiendo en el chat') : null,
      live.map((step) => h('div', { class: 'agent-line' },
        h('div', { class: 'what' }, state.tasks.get(step.taskId).title),
        h('div', { 'data-live': step.id, 'data-model': '1' }, liveText(step, true)),
        step.status === 'running' && step.lastActivity ? h('div', {}, step.lastActivity) : null)));
  });
  $('agents').replaceChildren(...cards);
}

// ── Tareas ──────────────────────────────────────────────────────────────────

function renderNode(step) {
  return h('button', {
    class: `node s-${step.status}`,
    type: 'button',
    title: step.modelReason,
    onclick: () => openDetail(step.id),
  },
    h('div', { class: 'node-title' },
      avatar(profileOf(step.role).avatar, 18, step.status === 'running'),
      h('span', {}, `${agentName(step)} · ${step.title}`)),
    h('div', { class: 'node-state', 'data-live': step.id }, stepStateText(step)),
    step.status === 'skipped' ? null : h('div', { class: 'node-foot' },
      h('span', { class: 'chip' }, step.model),
      step.round ? h('span', { class: 'chip' }, `vuelta ${step.round}`) : null,
      step.costUsd ? h('span', { class: 'chip' }, money(step.costUsd)) : null));
}

function renderTask(task) {
  const steps = [...state.steps.values()].filter((s) => s.taskId === task.id);
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const cost = steps.reduce((sum, s) => sum + s.costUsd, 0);
  const columns = [];
  GRAPH.forEach((keys, i) => {
    const nodes = keys.map((k) => byKey.get(k)).filter(Boolean);
    if (!nodes.length) return;
    if (i > 0) columns.push(h('div', { class: 'arrow', 'aria-hidden': 'true' }, '→'));
    columns.push(h('div', { class: 'col' }, nodes.map(renderNode)));
  });
  const meta = [`${baseName(task.repo)}`, `prioridad ${task.priority}`, `costo equivalente ${money(cost)}`];
  if (task.branch) meta.push(`rama ${task.branch}`);
  return h('article', { class: 'task' },
    h('div', { class: 'task-head' },
      h('div', {},
        h('div', { class: 'task-title' }, task.title),
        h('div', { class: 'task-meta' }, meta.join(' · '))),
      h('span', { class: `badge s-${task.status}` }, TASK_STATUS[task.status])),
    task.status === 'done' ? h('div', { class: 'task-meta' }, `Cambios sin confirmar en ${task.workdir}`) : null,
    task.error ? h('div', { class: 'task-error' }, task.error) : null,
    h('div', { class: 'graph' }, columns));
}

function renderTasks() {
  const tasks = [...state.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  $('tasks').replaceChildren(
    ...(tasks.length ? tasks.map(renderTask) : [h('div', { class: 'empty' }, 'Aún no hay tareas. Pídele una al Director.')]),
  );
}

function renderBoard() {
  renderMeters();
  renderAgents();
  renderTasks();
}

// ── Detalle de un paso ──────────────────────────────────────────────────────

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
      h('button', { class: 'ghost', type: 'button', onclick: () => $('detail').close() }, 'Cerrar')),
    h('div', { class: 'detail-meta' }, `${task.title}`),
    h('div', { class: 'detail-meta' },
      `${stepStateText(step)} · modelo ${step.modelReason} · esfuerzo ${step.effort} · costo equivalente ${money(step.costUsd)}`),
    step.error ? h('div', { class: 'task-error' }, step.error) : null,
    h('div', { class: 'output' }, step.output || (step.status === 'running' ? step.lastActivity || 'Trabajando…' : 'Sin resultado todavía.')),
  ];
  if (step.status === 'awaiting_approval') {
    const feedback = h('textarea', { rows: 2, placeholder: 'Si lo rechazas, explica qué debe cambiar' });
    const act = async (action) => {
      await post(`/api/steps/${encodeURIComponent(step.id)}/${action}`, { feedback: feedback.value });
      $('detail').close();
    };
    body.push(h('div', { class: 'approval' },
      feedback,
      h('div', { class: 'approval-buttons' },
        h('button', { class: 'danger', type: 'button', onclick: () => act('reject') }, 'Rechazar y rehacer'),
        h('button', { type: 'button', onclick: () => act('approve') }, 'Aprobar'))));
  }
  $('detail-body').replaceChildren(...body.filter(Boolean));
}

$('detail').addEventListener('close', () => { openStepId = null; });

// ── Editor de un agente ─────────────────────────────────────────────────────

function openProfile(roleName) {
  const role = state.roles.find((r) => r.name === roleName);
  const profile = profileOf(roleName);
  let chosen = profile.avatar;
  let options = [profile.avatar, ...Array.from({ length: 11 }, (_, i) => `${roleName}-${i + 1}`)];

  const name = h('input', { type: 'text', maxlength: 40, value: profile.name, required: true, id: 'profile-name' });
  const description = h('textarea', { rows: 2, maxlength: 240, id: 'profile-desc' }, profile.description);
  const grid = h('div', { class: 'avatar-grid', role: 'radiogroup', 'aria-label': 'Avatar' });
  const drawGrid = () => grid.replaceChildren(...options.map((seed) => h('button', {
    class: `avatar-option${seed === chosen ? ' selected' : ''}`, type: 'button', role: 'radio',
    'aria-checked': seed === chosen ? 'true' : 'false', 'aria-label': `Avatar ${seed}`,
    onclick: () => { chosen = seed; drawGrid(); },
  }, avatar(seed, 52))));
  drawGrid();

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
      h('h3', {}, `Editar a ${profile.name}`),
      h('button', { class: 'ghost', type: 'button', onclick: () => $('profile').close() }, 'Cerrar')),
    h('div', { class: 'detail-meta' }, `Rol: ${role.title}. Estos cambios son solo de presentación; no alteran las instrucciones del agente.`),
    h('label', { for: 'profile-name' }, 'Nombre'), name,
    h('label', { for: 'profile-desc' }, 'Descripción del rol'), description,
    h('div', { class: 'avatar-label' },
      h('span', {}, 'Avatar'),
      h('button', {
        class: 'ghost', type: 'button',
        onclick: () => {
          const batch = Math.random().toString(36).slice(2, 8);
          options = [chosen, ...Array.from({ length: 11 }, (_, i) => `${batch}-${i}`)];
          drawGrid();
        },
      }, 'Ver otros')),
    grid,
    h('div', { class: 'approval-buttons' }, h('button', { type: 'submit' }, 'Guardar')));
  $('profile-body').replaceChildren(form);
  if (!$('profile').open) $('profile').showModal();
}

// ── Chat ────────────────────────────────────────────────────────────────────

function renderChat() {
  const box = $('messages');
  box.replaceChildren(
    ...(state.chat.length
      ? state.chat.map((m) => m.from === 'director'
          ? h('div', { class: 'msg-row' }, avatar(profileOf('director').avatar, 26), h('div', { class: 'msg director' }, m.text))
          : h('div', { class: 'msg user' }, m.text))
      : [h('div', { class: 'empty' }, 'Elige un proyecto y cuéntale al Director qué necesitas.')]),
  );
  box.scrollTop = box.scrollHeight;
  $('typing').hidden = !state.directorBusy;
  const director = profileOf('director');
  $('director-head').replaceChildren(avatar(director.avatar, 30, state.directorBusy), h('h2', {}, `${director.name} · Director`));
}

function savedProject() {
  try { return localStorage.getItem('project'); } catch { return null; }
}

function renderProjects() {
  const select = $('project');
  const current = select.value || savedProject();
  select.replaceChildren(
    h('option', { value: '' }, state.projects.length ? 'Sin proyecto' : 'Añade un proyecto'),
    ...state.projects.map((p) => h('option', { value: p, title: p }, baseName(p))),
  );
  if (state.projects.includes(current)) select.value = current;
}

$('project').addEventListener('change', (e) => {
  try { localStorage.setItem('project', e.target.value); } catch { /* sin almacenamiento */ }
});

$('add-project').addEventListener('click', async () => {
  const path = prompt('Ruta completa del repositorio local (debe tener al menos un commit):');
  if (!path) return;
  try {
    const { path: added } = await post('/api/projects', { path });
    if (!state.projects.includes(added)) state.projects.push(added);
    renderProjects();
    $('project').value = added;
    $('project').dispatchEvent(new Event('change'));
  } catch (err) {
    alert(err.message);
  }
});

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  try {
    await post('/api/chat', { text, project: $('project').value || null });
  } catch (err) {
    input.value = text;
    alert(err.message);
  }
});

$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

// ── Voz ─────────────────────────────────────────────────────────────────────
// Dictado y lectura en voz alta con las funciones de voz del propio navegador.

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const canSpeak = 'speechSynthesis' in window;
const voiceLang = (navigator.languages || []).find((l) => l.toLowerCase().startsWith('es')) || 'es-ES';
const HINT = $('hint').textContent;
let recognition = null;
let speakReplies = false;
try { speakReplies = localStorage.getItem('speak') === '1'; } catch { /* sin almacenamiento */ }

/** Lee un texto en voz alta, si las respuestas habladas están activadas. */
function speak(text) {
  if (!speakReplies || !canSpeak || !text) return;
  const clean = text.replace(/[`*_#>]/g, '').replace(/\s+/g, ' ').trim();
  const utterance = new SpeechSynthesisUtterance(clean);
  utterance.lang = voiceLang;
  const voice = speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().startsWith('es'));
  if (voice) utterance.voice = voice;
  speechSynthesis.speak(utterance);
}

function renderSpeakToggle() {
  const button = $('speak-toggle');
  button.textContent = `Voz: ${speakReplies ? 'sí' : 'no'}`;
  button.setAttribute('aria-pressed', String(speakReplies));
  button.title = canSpeak
    ? 'Leer en voz alta las respuestas del Director y los avisos del equipo'
    : 'Este navegador no puede leer en voz alta';
  button.disabled = !canSpeak;
}

$('speak-toggle').addEventListener('click', () => {
  speakReplies = !speakReplies;
  try { localStorage.setItem('speak', speakReplies ? '1' : '0'); } catch { /* sin almacenamiento */ }
  if (!speakReplies && canSpeak) speechSynthesis.cancel();
  renderSpeakToggle();
  if (speakReplies) speak('Voz activada.');
});

function setListening(on, message) {
  const mic = $('mic');
  mic.classList.toggle('listening', on);
  mic.setAttribute('aria-pressed', String(on));
  mic.textContent = on ? 'Escuchando…' : 'Hablar';
  $('hint').textContent = message || (on ? 'Habla ahora. Se envía al terminar; pulsa de nuevo para cancelar.' : HINT);
}

const MIC_ERRORS = {
  'not-allowed': 'Permite el uso del micrófono a esta página para poder dictar.',
  'service-not-allowed': 'El navegador tiene bloqueado el dictado por voz.',
  'no-speech': 'No te oí. Pulsa Hablar e inténtalo de nuevo.',
  'audio-capture': 'No encuentro ningún micrófono.',
  network: 'El dictado necesita conexión a internet en este navegador.',
};

/** Empieza a escuchar; al terminar de hablar, el texto se envía al Director. */
function toggleMic() {
  if (!Recognition) return;
  if (recognition) {
    recognition.abort();
    return;
  }
  if (canSpeak) speechSynthesis.cancel();
  const input = $('input');
  const before = input.value.trim();
  let finalText = '';
  let failure = '';
  recognition = new Recognition();
  recognition.lang = voiceLang;
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.onresult = (e) => {
    let interim = '';
    finalText = '';
    for (const result of e.results) {
      if (result.isFinal) finalText += result[0].transcript;
      else interim += result[0].transcript;
    }
    input.value = [before, (finalText + interim).trim()].filter(Boolean).join(' ');
  };
  recognition.onerror = (e) => {
    if (e.error !== 'aborted') failure = MIC_ERRORS[e.error] || `No pude dictar (${e.error}).`;
  };
  recognition.onend = () => {
    recognition = null;
    setListening(false, failure);
    if (!failure && finalText.trim()) $('composer').requestSubmit();
  };
  setListening(true);
  recognition.start();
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
  $('mic').title = 'Este navegador no admite dictado por voz. Usa Chrome, Edge o Safari.';
  $('hint').textContent = 'Enter envía · Mayús+Enter salto de línea';
} else {
  $('mic').title = 'Dictar un mensaje (Alt+M)';
}
renderSpeakToggle();

/** Avisos hablados de lo que necesita tu atención. */
function announceStep(step, before) {
  if (step.status === 'awaiting_approval' && before !== 'awaiting_approval') {
    speak(`${agentName(step)} espera tu aprobación.`);
  }
}

function announceTask(task, before) {
  if (before !== 'active' || task.status === 'active') return;
  speak(task.status === 'done' ? `Tarea terminada: ${task.title}` : `La tarea falló: ${task.title}`);
}

// ── Servidor ────────────────────────────────────────────────────────────────

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

async function loadState() {
  const data = await (await fetch('/api/state')).json();
  state.tasks = new Map(data.tasks.map((t) => [t.id, t]));
  state.steps = new Map(data.steps.map((s) => [s.id, s]));
  Object.assign(state, {
    roles: data.roles, profiles: data.profiles, chat: data.chat, projects: data.projects,
    limits: data.limits, maxConcurrency: data.maxConcurrency, directorBusy: data.directorBusy,
  });
  // El Director primero; el resto, en el orden del flujo.
  const order = ['director', 'priorizador', 'analista', 'arquitecto', 'disenador', 'desarrollador', 'tester', 'revisor'];
  state.roles.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  renderProjects();
  renderChat();
  renderBoard();
}

function connect() {
  const source = new EventSource('/api/events');
  source.onopen = () => {
    $('conn').classList.add('on');
    loadState();
  };
  source.onerror = () => $('conn').classList.remove('on');
  source.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'step') {
      const before = state.steps.get(ev.step.id)?.status;
      state.steps.set(ev.step.id, ev.step);
      announceStep(ev.step, before);
      if (ev.step.id === openStepId && before !== ev.step.status) renderDetail();
      renderBoard();
    } else if (ev.type === 'task') {
      const before = state.tasks.get(ev.task.id)?.status;
      state.tasks.set(ev.task.id, ev.task);
      announceTask(ev.task, before);
      renderBoard();
    } else if (ev.type === 'activity') {
      const step = state.steps.get(ev.stepId);
      if (step) step.lastActivity = ev.text;
      renderAgents();
    } else if (ev.type === 'chat') {
      if (!state.chat.some((m) => m.id === ev.message.id)) {
        state.chat.push(ev.message);
        if (ev.message.from === 'director') speak(ev.message.text);
      }
      renderChat();
    } else if (ev.type === 'director') {
      state.directorBusy = ev.busy;
      renderChat();
      renderAgents();
    } else if (ev.type === 'limits') {
      state.limits = ev.limits;
      renderMeters();
    } else if (ev.type === 'profiles') {
      state.profiles = ev.profiles;
      renderChat();
      renderBoard();
    } else if (ev.type === 'projects') {
      state.projects = ev.projects;
      renderProjects();
    }
  };
}

// Refresca los cronómetros sin redibujar el tablero, para no interrumpir clics ni foco.
setInterval(() => {
  for (const el of document.querySelectorAll('[data-live]')) {
    const step = state.steps.get(el.dataset.live);
    if (step?.status === 'running') el.textContent = liveText(step, el.dataset.model === '1');
  }
}, 1000);

connect();
