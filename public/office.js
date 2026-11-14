// Animated pixel-art office: every agent has a desk and a character.
//
// Art from pixel-agents (https://github.com/pixel-agents-hq/pixel-agents, MIT),
// based on Metro City by JIK-A-4. Characters are generated with
// scripts/build-pixel-assets.mjs. This engine is our own and small: a map of
// 16 px tiles, furniture sorted by depth, and characters that walk around the
// office with path finding.

const T = 16; // tile size in art pixels
const COLS = 27;
const ROWS = 17;
const WALK_SPEED = 48; // px per second
const WALK_FRAME = 0.15;
const WORK_FRAME = 0.3;
const SIT_OFFSET = 6;

// Character sheet: rows down, up, right; left is right mirrored.
const DIR_ROW = { down: 0, up: 1, right: 2, left: 2 };
const FRAME = { walk: [0, 1, 2, 1], type: [3, 4], read: [5, 6], seated: 7, stand: 1 };

// ── Map ─────────────────────────────────────────────────────────────────────

const VOID = 255;
const WALL = 0;
const WORK_FLOOR = 7; // floor_6.png
const LOUNGE_FLOOR = 1; // floor_0.png
const PARTITION = 18;
const DOOR = [6, 7, 8];

const COLORS = {
  wall: { h: 214, s: 30, b: -100, c: -55 },
  [WORK_FLOOR]: { h: 25, s: 48, b: -43, c: -88 },
  [LOUNGE_FLOOR]: { h: 209, s: 39, b: -25, c: -80 },
};

function buildTiles() {
  const tiles = [];
  for (let r = 0; r < ROWS; r++) {
    const row = [];
    for (let c = 0; c < COLS; c++) {
      let t = c < PARTITION ? WORK_FLOOR : LOUNGE_FLOOR;
      if (r === 0) t = VOID;
      else if (r === 1 || r === ROWS - 1 || c === 0 || c === COLS - 1) t = WALL;
      else if (c === PARTITION && !DOOR.includes(r)) t = WALL;
      row.push(t);
    }
    tiles.push(row);
  }
  return tiles;
}
const TILES = buildTiles();

// Desks: top-left tile of each 3×2 desk. Three rows of four in the work room;
// the Director's desk is in the lounge.
const DESKS = {
  prioritizer: [2, 3], analyst: [6, 3], researcher: [10, 3], architect: [14, 3],
  designer: [2, 7], developer: [6, 7], tester: [10, 7], reviewer: [14, 7],
  security: [2, 11], documenter: [6, 11], integrator: [10, 11],
  director: [21, 3],
};

// Furniture: [image, col, row, width in tiles, height in tiles, options]
// Each drawing sits on the bottom edge of its footprint. `wall`: hangs on the
// wall (does not block the way). `over`: sits on another piece (drawn on top).
const FURNITURE = [
  ['DOUBLE_BOOKSHELF', 2, 0, 2, 2, { wall: true }],
  ['CLOCK', 8, 0, 1, 2, { wall: true }],
  ['WHITEBOARD', 11, 0, 2, 2, { wall: true }],
  ['BOOKSHELF', 15, 1, 2, 1, { wall: true }],
  ['HANGING_PLANT', 1, 0, 1, 2, { wall: true }],
  ['HANGING_PLANT', 17, 0, 1, 2, { wall: true }],
  ['SMALL_PAINTING', 19, 0, 1, 2, { wall: true }],
  ['LARGE_PAINTING', 23, 0, 2, 2, { wall: true }],
  ['SMALL_PAINTING_2', 25, 0, 1, 2, { wall: true }],
  ['LARGE_PLANT', 15, 14, 2, 2, {}],
  ['PLANT', 1, 2, 1, 1, {}],
  ['PLANT_2', 17, 10, 1, 1, {}],
  ['CACTUS', 1, 10, 1, 1, {}],
  ['SMALL_TABLE_FRONT', 14, 11, 2, 2, {}],
  ['COFFEE', 14, 11, 1, 1, { over: true }],
  ['BIN', 17, 15, 1, 1, {}],
  ['SOFA_FRONT', 21, 10, 2, 1, {}],
  ['COFFEE_TABLE', 21, 11, 2, 2, {}],
  ['COFFEE', 22, 11, 1, 1, { over: true }],
  ['SOFA_BACK', 21, 13, 2, 1, {}],
  ['SOFA_SIDE', 20, 11, 1, 2, {}],
  ['SOFA_SIDE', 23, 11, 1, 2, { mirror: true }],
  ['LARGE_PLANT', 24, 14, 2, 2, {}],
  ['PLANT', 19, 2, 1, 1, {}],
  ['POT', 25, 2, 1, 1, {}],
];

// Places to rest while wandering (the sofas and around).
const LOUNGE_SPOTS = [[20, 10], [23, 10], [20, 13], [23, 13], [24, 7], [19, 7], [21, 8], [16, 6], [13, 15], [6, 15]];

// ── Assets ──────────────────────────────────────────────────────────────────

const images = new Map();
function loadImage(src) {
  if (!images.has(src)) {
    images.set(src, new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Could not load ${src}`));
      img.src = src;
    }));
  }
  return images.get(src);
}

/** Photoshop-style "Colorize", as in pixel-agents: grayscale → the given hue and saturation. */
function colorize(img, { h, s, b, c }) {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, img.width, img.height);
  const px = data.data;
  for (let i = 0; i < px.length; i += 4) {
    if (!px[i + 3]) continue;
    let l = (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
    if (c) l = 0.5 + (l - 0.5) * ((100 + c) / 100);
    if (b) l += b / 200;
    l = Math.max(0, Math.min(1, l));
    const [r, g, bl] = hslToRgb(h, s / 100, l);
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = bl;
  }
  ctx.putImageData(data, 0, 0);
  return canvas;
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r1, g1, b1] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x]
    : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  return [r1, g1, b1].map((v) => Math.max(0, Math.min(255, Math.round((v + m) * 255))));
}

/** The wall piece depends on which neighbors are walls (N=1, E=2, S=4, W=8), as in pixel-agents. */
function wallMask(c, r) {
  const is = (cc, rr) => TILES[rr]?.[cc] === WALL;
  return (is(c, r - 1) ? 1 : 0) | (is(c + 1, r) ? 2 : 0) | (is(c, r + 1) ? 4 : 0) | (is(c - 1, r) ? 8 : 0);
}

let staticLayer = null; // the floor, already drawn
let wallPieces = null; // 16 colorized 16×32 pieces
const furnitureImg = new Map();
const sheets = new Map(); // character id → sheet image

export async function characterList() {
  return fetch('/office/characters.json').then((r) => r.json()).catch(() => []);
}

function sheetFor(id) {
  if (!sheets.has(id)) {
    sheets.set(id, null);
    loadImage(`/office/characters/${encodeURIComponent(id)}.png`)
      .then((img) => sheets.set(id, img))
      .catch(() => sheets.delete(id));
  }
  return sheets.get(id);
}

async function loadAssets() {
  const [floorWork, floorLounge, wall] = await Promise.all([
    loadImage('/office/floors/floor_6.png'),
    loadImage('/office/floors/floor_0.png'),
    loadImage('/office/walls/wall_0.png'),
  ]);
  const tintedWork = colorize(floorWork, COLORS[WORK_FLOOR]);
  const tintedLounge = colorize(floorLounge, COLORS[LOUNGE_FLOOR]);
  const tintedWall = colorize(wall, COLORS.wall);
  wallPieces = Array.from({ length: 16 }, (_, mask) => {
    const piece = document.createElement('canvas');
    piece.width = T;
    piece.height = 2 * T;
    piece.getContext('2d').drawImage(tintedWall, (mask % 4) * T, Math.floor(mask / 4) * 2 * T, T, 2 * T, 0, 0, T, 2 * T);
    return piece;
  });

  staticLayer = document.createElement('canvas');
  staticLayer.width = COLS * T;
  staticLayer.height = ROWS * T;
  const ctx = staticLayer.getContext('2d');
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const t = TILES[r][c];
      if (t === WORK_FLOOR) ctx.drawImage(tintedWork, c * T, r * T);
      if (t === LOUNGE_FLOOR) ctx.drawImage(tintedLounge, c * T, r * T);
    }
  }

  const names = new Set([
    ...FURNITURE.map((f) => f[0]), 'DESK_FRONT', 'PC_FRONT_OFF', 'PC_FRONT_ON_1', 'PC_FRONT_ON_2', 'PC_FRONT_ON_3',
    'CUSHIONED_CHAIR_BACK',
  ]);
  await Promise.all([...names].map(async (n) => {
    furnitureImg.set(n, await loadImage(`/office/furniture/${n}.png`));
  }));
}

// ── Free tiles and paths ────────────────────────────────────────────────────

const blocked = new Set();
const key = (c, r) => `${c},${r}`;
for (const [, c, r, w, h, opts] of FURNITURE) {
  if (opts.wall || opts.over) continue;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) blocked.add(key(c + x, r + y));
}
for (const [c, r] of Object.values(DESKS)) {
  for (let y = 0; y < 2; y++) for (let x = 0; x < 3; x++) blocked.add(key(c + x, r + y));
}
const seatOf = (role) => {
  const d = DESKS[role] ?? DESKS.developer;
  return [d[0] + 1, d[1] + 2];
};
const walkable = (c, r) => {
  const t = TILES[r]?.[c];
  return t !== undefined && t !== WALL && t !== VOID && !blocked.has(key(c, r));
};
const FREE_TILES = [];
for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) if (walkable(c, r)) FREE_TILES.push([c, r]);

function findPath(from, to) {
  if (!walkable(...to)) return null;
  const start = key(...from);
  const prev = new Map([[start, null]]);
  const queue = [from];
  while (queue.length) {
    const [c, r] = queue.shift();
    if (c === to[0] && r === to[1]) {
      const path = [];
      for (let k = key(c, r); k !== start; k = prev.get(k)) path.unshift(k.split(',').map(Number));
      return path;
    }
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = [c + dc, r + dr];
      const nk = key(...n);
      if (!prev.has(nk) && walkable(...n)) {
        prev.set(nk, key(c, r));
        queue.push(n);
      }
    }
  }
  return null;
}

// ── Characters ──────────────────────────────────────────────────────────────

const rand = (a, b) => a + Math.random() * (b - a);

class Agent {
  constructor(role) {
    this.role = role;
    const [c, r] = seatOf(role);
    this.col = c;
    this.row = r;
    this.x = c * T;
    this.y = r * T;
    this.dir = 'up';
    this.path = [];
    this.anim = 0;
    this.pause = rand(1, 6);
    this.seated = true;
    this.view = null; // what the board wants it to show
  }

  get atSeat() {
    const [c, r] = seatOf(this.role);
    return this.col === c && this.row === r && !this.path.length;
  }

  goTo(target) {
    const path = findPath([this.col, this.row], target);
    if (path === null) return false;
    this.path = path;
    this.seated = false;
    return true;
  }

  update(dt) {
    this.anim += dt;
    const wantsDesk = ['work', 'approval', 'waiting', 'speaking', 'listening'].includes(this.view?.mode);

    if (wantsDesk) {
      if (!this.atSeat && !this.path.length) this.goTo(seatOf(this.role));
      this.pause = rand(2, 5);
    } else if (!this.path.length) {
      // Free: wander, rest in the lounge or go back to the chair for a while.
      this.pause -= dt;
      if (this.pause <= 0) {
        const roll = Math.random();
        const target = roll < 0.35 ? seatOf(this.role)
          : roll < 0.7 ? LOUNGE_SPOTS[Math.floor(Math.random() * LOUNGE_SPOTS.length)]
          : FREE_TILES[Math.floor(Math.random() * FREE_TILES.length)];
        this.goTo(target);
        this.pause = rand(4, 12);
      }
    }

    if (this.path.length) {
      const [tc, tr] = this.path[0];
      const tx = tc * T;
      const ty = tr * T;
      const dx = tx - this.x;
      const dy = ty - this.y;
      if (Math.abs(dx) > Math.abs(dy)) this.dir = dx > 0 ? 'right' : 'left';
      else if (dy) this.dir = dy > 0 ? 'down' : 'up';
      const step = WALK_SPEED * dt;
      const dist = Math.hypot(dx, dy);
      if (dist <= step) {
        this.x = tx;
        this.y = ty;
        this.col = tc;
        this.row = tr;
        this.path.shift();
        if (!this.path.length && this.atSeat) {
          this.seated = true;
          this.dir = 'up';
        } else if (!this.path.length) {
          this.dir = 'down';
        }
      } else {
        this.x += (dx / dist) * step;
        this.y += (dy / dist) * step;
      }
    }
  }

  /** The sheet frame to draw now. */
  frame() {
    if (this.path.length) return FRAME.walk[Math.floor(this.anim / WALK_FRAME) % 4];
    if (this.seated && this.atSeat) {
      const mode = this.view?.mode;
      if (mode === 'work') {
        const frames = this.view.reading ? FRAME.read : FRAME.type;
        return frames[Math.floor(this.anim / WORK_FRAME) % 2];
      }
      if (mode === 'speaking') return FRAME.type[Math.floor(this.anim / 0.45) % 2];
      return FRAME.seated;
    }
    return FRAME.stand;
  }

  get sitting() {
    return this.seated && this.atSeat;
  }
}

// ── Scene ───────────────────────────────────────────────────────────────────

/**
 * Mounts the office in `container`. Returns a controller with:
 *   update(views)  views: { [role]: { mode, reading, thinking, character, name, bubble } }
 *   destroy()
 * mode: 'work' | 'approval' | 'waiting' | 'speaking' | 'listening' | 'idle'
 * bubble: 'done' | 'error' | null (a recent result)
 */
export function mountOffice(container, { onAgentClick, onAgentHover } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'office-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Office with the agents at their desks');
  container.replaceChildren(canvas);
  const ctx = canvas.getContext('2d');
  const agents = new Map();
  let views = {};
  let scale = 3;
  let dpr = 1;
  let hover = null;
  let ready = false;
  let raf = 0;
  let last = performance.now();
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  loadAssets().then(() => { ready = true; }).catch((err) => console.error(err));

  function resize() {
    const width = container.clientWidth || COLS * T * 3;
    scale = Math.max(1, Math.min(4, width / (COLS * T)));
    dpr = window.devicePixelRatio || 1;
    canvas.style.width = `${COLS * T * scale}px`;
    canvas.style.height = `${(ROWS - 0.5) * T * scale}px`;
    canvas.width = Math.round(COLS * T * scale * dpr);
    canvas.height = Math.round((ROWS - 0.5) * T * scale * dpr);
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  function agentAt(evt) {
    const rect = canvas.getBoundingClientRect();
    const wx = (evt.clientX - rect.left) / scale;
    const wy = (evt.clientY - rect.top) / scale + T / 2;
    let found = null;
    for (const a of agents.values()) {
      const top = a.y - T + (a.sitting ? SIT_OFFSET : 0);
      if (wx >= a.x && wx < a.x + T && wy >= top && wy < top + 2 * T) found = a;
    }
    return found;
  }
  canvas.addEventListener('mousemove', (e) => {
    const a = agentAt(e);
    canvas.style.cursor = a ? 'pointer' : 'default';
    if (a?.role !== hover) {
      hover = a?.role ?? null;
      onAgentHover?.(hover, e);
    } else if (a) onAgentHover?.(hover, e);
  });
  canvas.addEventListener('mouseleave', () => {
    hover = null;
    onAgentHover?.(null);
  });
  canvas.addEventListener('click', (e) => {
    const a = agentAt(e);
    if (a) onAgentClick?.(a.role);
  });

  function draw(time) {
    ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, -T / 2 * scale * dpr);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#1b1f27';
    ctx.fillRect(0, 0, COLS * T, ROWS * T);
    if (!ready) return;
    ctx.drawImage(staticLayer, 0, 0);

    const items = []; // { z, draw }
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (TILES[r][c] !== WALL) continue;
        const piece = wallPieces[wallMask(c, r)];
        items.push({ z: (r + 1) * T, draw: () => ctx.drawImage(piece, c * T, r * T - T) });
      }
    }
    for (const [name, c, r, w, h, opts] of FURNITURE) {
      const img = furnitureImg.get(name);
      if (!img) continue;
      const x = c * T;
      const y = (r + h) * T - img.height;
      const z = (r + h) * T + (opts.over ? 1 : 0);
      items.push({
        z: opts.wall ? 2 * T + 0.1 : z,
        draw: () => {
          if (!opts.mirror) return ctx.drawImage(img, x, y);
          ctx.save();
          ctx.translate(x + img.width, y);
          ctx.scale(-1, 1);
          ctx.drawImage(img, 0, 0);
          ctx.restore();
        },
      });
    }
    for (const [role, [c, r]] of Object.entries(DESKS)) {
      if (!views[role]) continue; // no desk for roles the pool does not have
      const agent = agents.get(role);
      const working = views[role].mode === 'work' && agent?.sitting;
      const pc = working
        ? furnitureImg.get(`PC_FRONT_ON_${1 + (Math.floor(time / 220) % 3)}`)
        : furnitureImg.get('PC_FRONT_OFF');
      const desk = furnitureImg.get('DESK_FRONT');
      items.push({ z: (r + 2) * T, draw: () => ctx.drawImage(desk, c * T, r * T) });
      items.push({ z: (r + 2) * T + 0.5, draw: () => ctx.drawImage(pc, (c + 1) * T, r * T - 2) });
      const chair = furnitureImg.get('CUSHIONED_CHAIR_BACK');
      items.push({ z: (r + 3) * T + 1, draw: () => ctx.drawImage(chair, (c + 1) * T, (r + 2) * T + 2) });
    }
    for (const a of agents.values()) {
      const img = sheetFor(views[a.role]?.character);
      if (!img) continue;
      const frame = a.frame();
      const sy = DIR_ROW[a.dir] * 2 * T;
      const dx = Math.round(a.x);
      const dy = Math.round(a.y) - T + (a.sitting ? SIT_OFFSET : 0);
      items.push({
        z: a.y + T + 0.25,
        draw: () => {
          if (a.dir === 'left') {
            ctx.save();
            ctx.translate(dx + T, dy);
            ctx.scale(-1, 1);
            ctx.drawImage(img, frame * T, sy, T, 2 * T, 0, 0, T, 2 * T);
            ctx.restore();
          } else {
            ctx.drawImage(img, frame * T, sy, T, 2 * T, dx, dy, T, 2 * T);
          }
        },
      });
    }
    items.sort((a, b) => a.z - b.z);
    for (const it of items) it.draw();

    // On top of everything: names and speech bubbles.
    for (const a of agents.values()) drawOverlay(a, views[a.role] ?? {}, time);
  }

  function drawOverlay(a, view, time) {
    const cx = Math.round(a.x) + T / 2;
    const top = Math.round(a.y) - T + (a.sitting ? SIT_OFFSET : 0);
    const highlighted = hover === a.role;

    // Name tag
    ctx.font = `bold ${highlighted ? 6 : 5}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = view.name ?? a.role;
    const w = ctx.measureText(label).width + 4;
    const ly = top + 2 * T + 3;
    ctx.fillStyle = highlighted ? 'rgba(47,111,237,0.95)' : 'rgba(15,18,24,0.72)';
    roundRect(cx - w / 2, ly - 3.5, w, 7, 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.fillText(label, cx, ly + 0.3);

    // Speech bubble: beside the head when seated, so it does not cover the monitor.
    const bubble = bubbleFor(view, time);
    if (!bubble) return;
    const bob = reduceMotion ? 0 : Math.round(Math.sin(time / 250) * 1);
    ctx.font = 'bold 7px ui-sans-serif, system-ui, sans-serif';
    const bw = Math.max(11, ctx.measureText(bubble.text).width + 6);
    const side = a.sitting;
    const bx = side ? cx + 6 : cx - bw / 2;
    const by = (side ? top + 6 : top - 6) + bob;
    ctx.fillStyle = bubble.bg;
    roundRect(bx, by - 5, bw, 10, 3);
    ctx.fill();
    ctx.beginPath();
    if (side) {
      ctx.moveTo(bx, by - 1);
      ctx.lineTo(bx, by + 3);
      ctx.lineTo(bx - 3, by + 4);
    } else {
      ctx.moveTo(cx - 2, by + 5);
      ctx.lineTo(cx + 2, by + 5);
      ctx.lineTo(cx, by + 8);
    }
    ctx.fill();
    ctx.fillStyle = bubble.fg;
    ctx.fillText(bubble.text, bx + bw / 2, by + 0.5);
  }

  function bubbleFor(view, time) {
    if (view.bubble === 'done') return { text: '✓', bg: '#1a8f55', fg: '#fff' };
    if (view.bubble === 'error') return { text: '✗', bg: '#d0342c', fg: '#fff' };
    const dots = '.'.repeat(1 + (Math.floor(time / 400) % 3));
    switch (view.mode) {
      case 'approval': return { text: '!', bg: '#f0b23d', fg: '#1b1f27' };
      case 'waiting': return { text: dots.padEnd(3, ' '), bg: '#e7eaf0', fg: '#1b1f27' };
      case 'speaking': return { text: '♪', bg: '#ffffff', fg: '#2f6fed' };
      case 'listening': return { text: '?', bg: '#ffffff', fg: '#2f6fed' };
      case 'work': return view.thinking ? { text: dots.padEnd(3, ' '), bg: '#ffffff', fg: '#2f6fed' } : null;
      default: return null;
    }
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function loop(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!reduceMotion) for (const a of agents.values()) a.update(dt);
    draw(now);
    raf = requestAnimationFrame(loop);
  }
  raf = requestAnimationFrame(loop);

  return {
    update(next) {
      views = next;
      for (const role of Object.keys(next)) {
        if (!agents.has(role)) agents.set(role, new Agent(role));
        agents.get(role).view = next[role];
      }
      if (reduceMotion) {
        // Without animation: every agent appears straight at its desk.
        for (const a of agents.values()) {
          const [c, r] = seatOf(a.role);
          Object.assign(a, { col: c, row: r, x: c * T, y: r * T, path: [], seated: true, dir: 'up' });
        }
      }
    },
    destroy() {
      cancelAnimationFrame(raf);
      observer.disconnect();
    },
  };
}

/** A still portrait (head and shoulders, facing forward) of a character, on a canvas. */
export function portrait(id, size = 32, full = false) {
  const canvas = document.createElement('canvas');
  const h = full ? 2 * T : T + 4;
  canvas.width = T;
  canvas.height = h;
  canvas.className = 'portrait';
  canvas.style.width = `${size}px`;
  canvas.style.height = `${(size * h) / T}px`;
  const paint = (img) => {
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, T, h);
    ctx.drawImage(img, FRAME.stand * T, full ? 0 : 3, T, h, 0, 0, T, h);
  };
  const img = sheetFor(id);
  if (img) paint(img);
  else loadImage(`/office/characters/${encodeURIComponent(id)}.png`).then(paint).catch(() => {});
  return canvas;
}
