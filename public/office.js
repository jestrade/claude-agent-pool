// Animated pixel-art office: every agent has a desk and a character.
//
// Art from pixel-agents (https://github.com/pixel-agents-hq/pixel-agents, MIT),
// based on Metro City by JIK-A-4. Characters are generated with
// scripts/build-pixel-assets.mjs. This engine is our own and small: a map of
// 16 px tiles, furniture sorted by depth, and characters that walk around the
// office with path finding.

import { Dog, dogSprites } from './office-dog.js';
import { COLORS, COLS, key, LOUNGE_FLOOR, ROOMS, ROWS, roomOfRole, T, WALL, WORK_FLOOR } from './office-rooms.js';

const WALK_SPEED = 48; // px per second
const WALK_FRAME = 0.15;
const WORK_FRAME = 0.3;
const SIT_OFFSET = 6;

// Characters are drawn smaller than their 16×32 art so the office feels roomier.
const CHAR_SCALE = 0.75;
const CW = Math.round(T * CHAR_SCALE); // drawn width
const CH = Math.round(2 * T * CHAR_SCALE); // drawn height
const SIT = Math.round(SIT_OFFSET * CHAR_SCALE);

// Character sheet: rows down, up, right; left is right mirrored.
const DIR_ROW = { down: 0, up: 1, right: 2, left: 2 };
const FRAME = { walk: [0, 1, 2, 1], type: [3, 4], read: [5, 6], seated: 7, stand: 1 };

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

let wallPieces = null; // 16 colorized 16×32 pieces
const staticLayers = new Map(); // room id → its floor, already drawn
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

// ── Drawn furniture ─────────────────────────────────────────────────────────
// The pixel-agents set has no TV, coffee bar, water cooler or rug, so these
// are drawn here in the same small-pixel style.

function canvasOf(w, h, paint) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const box = (color, x, y, bw, bh) => { ctx.fillStyle = color; ctx.fillRect(x, y, bw, bh); };
  paint(box, ctx);
  return canvas;
}

const TV_SCREEN = { x: 4, y: 4, w: 24, h: 15 }; // inside the 32×32 TV image

const PROCEDURAL_ART = {
  TV: () => canvasOf(32, 32, (box) => {
    box('#2b3245', 14, 21, 4, 3); // neck
    box('#1a1f2c', 2, 2, 28, 19); // outline
    box('#2d3550', 3, 3, 26, 17); // bezel
    box('#0d1018', TV_SCREEN.x, TV_SCREEN.y, TV_SCREEN.w, TV_SCREEN.h); // screen
    box('#4a5575', 3, 3, 26, 1); // bezel highlight
    box('#3fd17f', 26, 19, 2, 1); // power light
    box('#4a2f1a', 3, 23, 26, 9); // cabinet outline
    box('#7a5230', 4, 24, 24, 7);
    box('#946a40', 4, 24, 24, 1);
    box('#5d3e22', 15, 25, 1, 6); // doors
    box('#d9b26a', 12, 27, 2, 1);
    box('#d9b26a', 18, 27, 2, 1);
  }),
  COFFEE_BAR: () => canvasOf(32, 32, (box) => {
    box('#4a2f1a', 0, 17, 32, 15); // counter outline
    box('#6b4a2b', 1, 21, 30, 10); // front
    box('#b88a55', 0, 17, 32, 4); // top
    box('#d3a56c', 0, 17, 32, 1);
    box('#4f361f', 10, 22, 1, 9); // doors
    box('#4f361f', 21, 22, 1, 9);
    box('#d9b26a', 8, 26, 1, 2);
    box('#d9b26a', 12, 26, 1, 2);
    box('#d9b26a', 19, 26, 1, 2);
    box('#d9b26a', 23, 26, 1, 2);
    box('#1f2433', 3, 2, 14, 15); // machine outline
    box('#3b4256', 4, 3, 12, 13);
    box('#4d5670', 4, 3, 12, 3);
    box('#14171f', 6, 7, 8, 5); // dispenser
    box('#e0524a', 12, 4, 2, 1); // light
    box('#f2f2f2', 8, 12, 4, 4); // cup under the spout
    box('#7a4b2a', 8, 12, 4, 1);
    box('#f2f2f2', 22, 11, 4, 6); // cups on the counter
    box('#cfd5e0', 22, 14, 4, 1);
    box('#d9d2c3', 27, 13, 3, 4);
  }),
  WATER_COOLER: () => canvasOf(16, 32, (box) => {
    box('#2c3a4c', 2, 17, 12, 15); // base outline
    box('#cfd9e6', 3, 18, 10, 13);
    box('#aab8c9', 3, 18, 10, 2);
    box('#e9eff7', 3, 20, 2, 11);
    box('#2d86c4', 6, 22, 2, 2); // taps
    box('#d84a3e', 9, 22, 2, 2);
    box('#8b97a8', 5, 27, 6, 2);
    box('#1f5f8c', 3, 0, 10, 18); // jug outline
    box('#8fd0f2', 4, 2, 8, 14);
    box('#bde6fa', 5, 3, 2, 10);
    box('#5aa8d6', 4, 12, 8, 4);
    box('#2d6f9e', 5, 0, 6, 3);
  }),
  RUG: () => canvasOf(64, 64, (box) => {
    box('#4b1d2a', 0, 0, 64, 64);
    box('#d4a64a', 3, 3, 58, 58);
    box('#7a2f3f', 4, 4, 56, 56);
    box('#d4a64a', 8, 8, 48, 48);
    box('#8d3a4c', 9, 9, 46, 46);
    for (let i = 0; i < 4; i++) box('#c98c55', 14 + i * 9, 14 + i * 9, 5, 5);
    for (let i = 0; i < 4; i++) box('#c98c55', 41 - i * 9, 14 + i * 9, 5, 5);
  }),
};
const PROCEDURAL = new Set(Object.keys(PROCEDURAL_ART));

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

  for (const room of ROOMS) {
    const layer = document.createElement('canvas');
    layer.width = COLS * T;
    layer.height = ROWS * T;
    const ctx = layer.getContext('2d');
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const t = room.tiles[r][c];
        if (t === WORK_FLOOR) ctx.drawImage(tintedWork, c * T, r * T);
        if (t === LOUNGE_FLOOR) ctx.drawImage(tintedLounge, c * T, r * T);
      }
    }
    staticLayers.set(room.id, layer);
  }

  const names = new Set([
    ...ROOMS.flatMap((room) => room.furniture.map((f) => f[0])).filter((n) => !PROCEDURAL.has(n)), 'DESK_FRONT', 'PC_FRONT_OFF', 'PC_FRONT_ON_1', 'PC_FRONT_ON_2', 'PC_FRONT_ON_3',
    'CUSHIONED_CHAIR_BACK',
  ]);
  await Promise.all([...names].map(async (n) => {
    furnitureImg.set(n, await loadImage(`/office/furniture/${n}.png`));
  }));
  for (const [n, make] of Object.entries(PROCEDURAL_ART)) furnitureImg.set(n, make());
}

// ── Characters ──────────────────────────────────────────────────────────────

const rand = (a, b) => a + Math.random() * (b - a);

const DESK_MODES = ['work', 'approval', 'waiting', 'speaking', 'listening'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

/** Time spent at each free-time activity, in seconds. */
const DURATION = {
  coffee: () => rand(16, 22), plant: () => rand(10, 16), tv: () => rand(30, 60), readSofa: () => rand(25, 50),
  readShelf: () => rand(15, 28), pet: () => rand(9, 18), rest: () => rand(25, 60), stand: () => rand(8, 16),
};

class Agent {
  constructor(role, crew, taken, dogs = new Map()) {
    this.role = role;
    this.dogs = dogs; // room id → the room's dog
    this.room = roomOfRole(role);
    this.crew = crew; // every agent in the office, to find someone to talk to
    this.taken = taken; // spots in use: tile key → agent
    const [c, r] = this.room.seatOf(role);
    this.col = c;
    this.row = r;
    this.x = c * T;
    this.y = r * T;
    this.dir = 'up';
    this.path = [];
    this.anim = 0;
    this.pause = rand(1, 6);
    this.seated = true;
    this.act = null; // free-time activity: { kind, spot, phase: 'go' | 'do', t, dur, partner }
    this.cup = false;
    this.next = null;
    this.view = null; // what the board wants it to show
  }

  get atSeat() {
    const [c, r] = this.room.seatOf(this.role);
    return this.col === c && this.row === r && !this.path.length;
  }

  get wantsDesk() {
    return DESK_MODES.includes(this.view?.mode);
  }

  /** Sitting at the desk or on a sofa. */
  get sitting() {
    if (this.path.length) return false;
    if (this.act?.phase === 'do' && this.act.spot.sit) return true;
    return this.seated && this.atSeat;
  }

  goTo(target) {
    const path = this.room.findPath([this.col, this.row], target);
    if (path === null) return false;
    this.path = path;
    this.seated = false;
    return true;
  }

  // ── Free time ──

  /** Spots are unique per room: the same tile in another room is another place. */
  spotKey(tile) {
    return `${this.room.id}:${key(...tile)}`;
  }

  claim(spot) {
    this.taken.set(this.spotKey(spot.tile), this);
  }

  freeSpots(list) {
    return list.filter((s) => !this.taken.has(this.spotKey(s.tile)));
  }

  /** Gives up the spots of the current activity (and ends a chat for the other person too). */
  cancelActivity() {
    const act = this.act;
    if (!act) return;
    this.act = null;
    for (const spot of act.spots) if (this.taken.get(this.spotKey(spot.tile)) === this) this.taken.delete(this.spotKey(spot.tile));
    if (act.partner?.act?.partner === this) act.partner.cancelActivity();
    this.pause = rand(2, 5);
  }

  endActivity() {
    const kind = this.act?.kind;
    this.cancelActivity();
    if (kind === 'coffee' && Math.random() < 0.5) this.next = 'tv'; // takes the cup to the sofa
    else this.cup = false;
    this.pause = this.next ? rand(1, 2) : rand(5, 12); // a moment of calm before the next thing
  }

  begin(kind, spots, partner = null) {
    this.act = { kind, spot: spots[0], spots, phase: 'go', t: 0, dur: DURATION[kind]?.() ?? 0, partner, here: false };
    for (const spot of spots) this.claim(spot);
    if (!this.goTo(spots[0].tile)) this.cancelActivity();
  }

  /** Someone free to talk to, and a place for two. */
  findChat() {
    const partners = [...this.crew.values()].filter((o) => o !== this && o.room === this.room && !o.wantsDesk
      && (!o.act || o.act.kind === 'rest' || o.act.kind === 'stand'));
    const places = this.room.chats.filter((pair) => pair.every((s) => !this.taken.has(this.spotKey(s.tile))));
    return partners.length && places.length ? { partner: pick(partners), pair: pick(places) } : null;
  }

  startActivity() {
    const options = []; // [weight, start]
    const forced = this.next;
    this.next = null;
    const sofa = this.freeSpots(this.room.stations.sofa);
    const sofaSide = sofa.filter((s) => s.side);
    if (forced === 'tv' && sofa.length) {
      options.push([1, () => this.begin('tv', [pick(sofa)])]);
    } else {
      this.cup = false;
      const coffee = this.freeSpots(this.room.stations.coffee);
      const plants = this.freeSpots(this.room.stations.plant);
      const shelf = this.freeSpots(this.room.stations.shelf);
      const chat = this.findChat();
      const dog = this.dogs.get(this.room.id);
      const petSpots = dog && !dog.busy ? dog.petSpots((tile) => this.taken.has(this.spotKey(tile))) : [];
      if (petSpots.length) {
        options.push([2.5, () => {
          this.begin('pet', [pick(petSpots)]);
          if (this.act) dog.hold(this);
        }]);
      }
      if (coffee.length) options.push([2, () => this.begin('coffee', [pick(coffee)])]);
      if (plants.length) options.push([1.5, () => this.begin('plant', [pick(plants)])]);
      if (sofa.length) options.push([2, () => this.begin('tv', [pick(sofa)])]);
      if (sofaSide.length) options.push([1.5, () => this.begin('readSofa', [pick(sofaSide)])]);
      if (shelf.length) options.push([1, () => this.begin('readShelf', [pick(shelf)])]);
      if (chat) {
        options.push([1.5, () => {
          const [mine, theirs] = chat.pair;
          chat.partner.cancelActivity();
          this.begin('chat', [mine], chat.partner);
          if (!this.act) return;
          chat.partner.begin('chat', [theirs], this);
          if (!chat.partner.act) this.cancelActivity();
        }]);
      }
      const desk = { tile: this.room.seatOf(this.role), dir: 'up', sit: true, desk: true };
      options.push([3.5, () => this.begin('rest', [desk])]);
      if (!this.room.seatKeys.has(key(this.col, this.row)) && !this.taken.has(this.spotKey([this.col, this.row]))) options.push([1, () => this.begin('stand', [{ tile: [this.col, this.row], dir: this.dir }])]);
    }
    const total = options.reduce((sum, [w]) => sum + w, 0);
    let roll = Math.random() * total;
    for (const [w, start] of options) {
      roll -= w;
      if (roll <= 0) return start();
    }
    options[0]?.[1]();
  }

  stepActivity(dt) {
    const act = this.act;
    if (act.kind === 'chat' && act.partner?.act?.partner !== this) return this.cancelActivity();
    if (act.phase === 'go') {
      if (this.path.length) return;
      const [c, r] = act.spot.tile;
      if (this.col !== c || this.row !== r) return this.cancelActivity(); // could not get there
      this.dir = act.spot.dir;
      if (act.kind === 'pet') {
        const dog = this.dogs.get(this.room.id);
        if (!dog || dog.held !== this) return this.cancelActivity();
        if (dog.path.length) return; // still settling: wait a moment
        if (Math.abs(dog.col - c) + Math.abs(dog.row - r) !== 1) return this.cancelActivity();
        this.dir = dog.col > c ? 'right' : dog.col < c ? 'left' : dog.row > r ? 'down' : 'up';
        Object.assign(act, { phase: 'do', t: 0 });
        return;
      }
      if (act.kind === 'chat') {
        act.here = true;
        const other = act.partner.act;
        if (other.here) {
          const dur = rand(14, 26);
          for (const x of [act, other]) Object.assign(x, { phase: 'do', t: 0, dur });
        }
        return;
      }
      if (act.spot.desk) this.seated = true;
      Object.assign(act, { phase: 'do', t: 0 });
      return;
    }
    act.t += dt;
    if (act.kind === 'coffee' && act.t >= 4) this.cup = true; // the coffee is ready
    if (act.t >= act.dur) this.endActivity();
  }

  update(dt) {
    this.anim += dt;
    if (this.wantsDesk) {
      if (this.act) this.cancelActivity();
      this.cup = false;
      this.next = null;
      if (!this.atSeat && !this.path.length) this.goTo(this.room.seatOf(this.role));
      this.pause = rand(2, 5);
    } else if (this.act) {
      this.stepActivity(dt);
    } else if (!this.path.length) {
      this.pause -= dt;
      if (this.pause <= 0) {
        this.startActivity();
        this.pause = rand(2, 6);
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
    const act = this.act?.phase === 'do' ? this.act : null;
    if (act?.kind === 'readSofa' || act?.kind === 'readShelf') return FRAME.read[Math.floor(this.anim / 0.9) % 2];
    if (act?.spot.sit && !act.spot.desk) return FRAME.seated;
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

  /** What to draw above the head while talking, if anything. */
  chatBubble(time) {
    if (this.act?.kind !== 'chat' || this.act.phase !== 'do') return null;
    const mine = this.role < this.act.partner.role ? 0 : 1;
    return Math.floor(time / 1300) % 2 === mine ? { text: Math.floor(time / 2600) % 3 === 2 ? '♪' : '…', bg: '#ffffff', fg: '#1b1f27' } : null;
  }

  /** Where the character is drawn: the small sprite, standing on its tile. */
  get box() {
    return {
      x: Math.round(this.x) + Math.round((T - CW) / 2),
      y: Math.round(this.y) + T - CH + (this.sitting ? SIT : 0),
      w: CW,
      h: CH,
    };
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
export function mountOffice(container) {
  const canvas = document.createElement('canvas');
  canvas.className = 'office-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Office with the agents at their desks');
  container.replaceChildren(canvas);
  const ctx = canvas.getContext('2d');
  const agents = new Map();
  const taken = new Map(); // free-time spots in use
  const dogs = new Map(ROOMS.filter((r) => r.dog).map((r) => [r.id, new Dog(r)]));
  let views = {};
  let active = ROOMS[0].id; // the room on screen
  let scale = 3;
  let dpr = 1;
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

  function draw(time) {
    ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, -T / 2 * scale * dpr);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#1b1f27';
    ctx.fillRect(0, 0, COLS * T, ROWS * T);
    if (!ready) return;
    const room = ROOMS.find((r) => r.id === active);
    const present = [...agents.values()].filter((a) => a.room === room);
    ctx.drawImage(staticLayers.get(room.id), 0, 0);

    const items = []; // { z, draw }
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (room.tiles[r][c] !== WALL) continue;
        const piece = wallPieces[room.wallMask(c, r)];
        items.push({ z: (r + 1) * T, draw: () => ctx.drawImage(piece, c * T, r * T - T) });
      }
    }
    for (const [name, c, r, w, h, opts] of room.furniture) {
      const img = furnitureImg.get(name);
      if (!img) continue;
      const x = c * T;
      const y = (r + h) * T - img.height;
      const z = (r + h) * T + (opts.over ? 1 : 0);
      items.push({
        z: opts.floor ? 0.5 : opts.wall ? 2 * T + 0.1 : z,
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
    const watching = present.some((a) => a.act?.kind === 'tv' && a.act.phase === 'do');
    const tv = room.furniture.find((f) => f[0] === 'TV');
    items.push({ z: (tv[2] + tv[4]) * T + 0.2, draw: () => drawTvScreen(tv[1] * T, tv[2] * T, watching, time) });
    for (const [role, [c, r]] of Object.entries(room.desks)) {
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
    const people = []; // characters: always drawn above every piece of the office
    for (const a of present) {
      const img = sheetFor(views[a.role]?.character);
      if (!img) continue;
      const frame = a.frame();
      const sy = DIR_ROW[a.dir] * 2 * T;
      const { x: dx, y: dy, w, h } = a.box;
      people.push({
        z: a.y,
        draw: () => {
          if (a.dir === 'left') {
            ctx.save();
            ctx.translate(dx + w, dy);
            ctx.scale(-1, 1);
            ctx.drawImage(img, frame * T, sy, T, 2 * T, 0, 0, w, h);
            ctx.restore();
          } else {
            ctx.drawImage(img, frame * T, sy, T, 2 * T, dx, dy, w, h);
          }
          drawProp(a, time);
        },
      });
    }
    const dog = dogs.get(room.id);
    if (dog) {
      const f = dog.frame();
      const sprite = dogSprites()[f.art];
      people.push({
        z: dog.y,
        draw: () => {
          if (!f.mirror) return ctx.drawImage(sprite, f.x, f.y);
          ctx.save();
          ctx.translate(f.x + f.w, f.y);
          ctx.scale(-1, 1);
          ctx.drawImage(sprite, 0, 0);
          ctx.restore();
        },
      });
    }
    items.sort((a, b) => a.z - b.z);
    for (const it of items) it.draw();
    people.sort((a, b) => a.z - b.z);
    for (const it of people) it.draw();

    // On top of everything: names and speech bubbles.
    for (const a of present) drawOverlay(a, views[a.role] ?? {}, time);
    if (dog) drawDogOverlay(dog, time);
  }

  /** The dog's name tag, a heart while it is petted and "z" while it sleeps. */
  function drawDogOverlay(dog, time) {
    const f = dog.frame();
    const cx = f.x + f.w / 2;
    ctx.font = 'bold 5px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(dog.name).width + 4;
    const ly = f.y + f.h + 3;
    ctx.fillStyle = 'rgba(15,18,24,0.72)';
    roundRect(cx - w / 2, ly - 3.5, w, 7, 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.fillText(dog.name, cx, ly + 0.3);

    const bubble = dog.petted ? { text: '♥', bg: '#ffffff', fg: '#d0342c' }
      : dog.pose === 'sleep' ? { text: 'z'.repeat(1 + (Math.floor(time / 700) % 3)), bg: '#e7eaf0', fg: '#1b1f27' } : null;
    if (!bubble) return;
    const bob = reduceMotion ? 0 : Math.round(Math.sin(time / 250));
    ctx.font = 'bold 7px ui-sans-serif, system-ui, sans-serif';
    const bw = Math.max(11, ctx.measureText(bubble.text).width + 6);
    const by = f.y - 6 + bob;
    ctx.fillStyle = bubble.bg;
    roundRect(cx - bw / 2, by - 5, bw, 10, 3);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx - 2, by + 5);
    ctx.lineTo(cx + 2, by + 5);
    ctx.lineTo(cx, by + 8);
    ctx.fill();
    ctx.fillStyle = bubble.fg;
    ctx.fillText(bubble.text, cx, by + 0.5);
  }

  /** A TV screen: dark when nobody watches, flickering colors when someone does. */
  function drawTvScreen(x, y, on, time) {
    const { x: sx, y: sy, w, h } = TV_SCREEN;
    if (!on) {
      ctx.fillStyle = '#0d1018';
      ctx.fillRect(x + sx, y + sy, w, h);
      ctx.fillStyle = '#1c2333';
      ctx.fillRect(x + sx + 2, y + sy + 2, 6, 1);
      return;
    }
    const scene = Math.floor(time / 1800) % 3;
    const palette = [['#2f6fed', '#7fb2ff', '#e8f1ff'], ['#d0342c', '#f0b23d', '#ffe9b0'], ['#1a8f55', '#6fd19a', '#e4ffef']][scene];
    ctx.fillStyle = palette[0];
    ctx.fillRect(x + sx, y + sy, w, h);
    const shift = Math.floor(time / 140) % w;
    ctx.fillStyle = palette[1];
    ctx.fillRect(x + sx, y + sy + h - 6, w, 6);
    ctx.fillStyle = palette[2];
    ctx.fillRect(x + sx + ((shift * 2) % (w - 5)), y + sy + 3, 5, 4);
    ctx.fillRect(x + sx + w - 6 - (shift % (w - 8)), y + sy + h - 10, 3, 4);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(x + sx, y + sy + (Math.floor(time / 60) % h), w, 1);
  }

  /** Things in the hands: the coffee cup (with steam) and the watering can (with drops). */
  function drawProp(a, time) {
    const { x, y, w, h } = a.box;
    const hand = a.dir === 'left' ? x + 1 : a.dir === 'right' ? x + w - 1 : x + w - 2;
    const hy = y + Math.round(h * 0.55);
    if (a.cup) {
      ctx.fillStyle = '#f4f1ea';
      ctx.fillRect(hand - 1, hy, 3, 3);
      ctx.fillStyle = '#7a4b2a';
      ctx.fillRect(hand - 1, hy, 3, 1);
      ctx.fillStyle = 'rgba(255,255,255,0.65)';
      const lift = Math.floor(time / 300) % 3;
      ctx.fillRect(hand - 1 + (lift % 2), hy - 2 - lift, 1, 1);
      ctx.fillRect(hand + 1 - (lift % 2), hy - 3 - ((lift + 1) % 3), 1, 1);
    }
    if (a.act?.kind === 'plant' && a.act.phase === 'do') {
      const lean = a.dir === 'left' ? -1 : 1;
      const cx = hand + lean * 2;
      ctx.fillStyle = '#6c8aa8';
      ctx.fillRect(cx - 2, hy - 3, 5, 4);
      ctx.fillStyle = '#4a6580';
      ctx.fillRect(cx - 2, hy - 3, 5, 1);
      ctx.fillRect(cx + lean * 3, hy - 4, 1, 2); // spout
      ctx.fillStyle = '#7fd0ff';
      for (let i = 0; i < 3; i++) {
        const fall = ((time / 90 + i * 3) % 9);
        ctx.fillRect(cx + lean * 4, hy - 3 + Math.floor(fall), 1, 1);
      }
    }
  }

  function drawOverlay(a, view, time) {
    const box = a.box;
    const cx = box.x + box.w / 2;
    const top = box.y;
    const highlighted = false;

    // Name tag
    ctx.font = `bold ${highlighted ? 6 : 5}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = view.name ?? a.role;
    const w = ctx.measureText(label).width + 4;
    const ly = top + box.h + 3;
    ctx.fillStyle = highlighted ? 'rgba(47,111,237,0.95)' : 'rgba(15,18,24,0.72)';
    roundRect(cx - w / 2, ly - 3.5, w, 7, 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.fillText(label, cx, ly + 0.3);

    // Speech bubble: beside the head when seated, so it does not cover the monitor.
    const bubble = a.chatBubble(time) ?? bubbleFor(view, time);
    if (!bubble) return;
    const bob = reduceMotion ? 0 : Math.round(Math.sin(time / 250) * 1);
    ctx.font = 'bold 7px ui-sans-serif, system-ui, sans-serif';
    const bw = Math.max(11, ctx.measureText(bubble.text).width + 6);
    const side = a.sitting;
    const bx = side ? cx + 5 : cx - bw / 2;
    const by = (side ? top + 5 : top - 4) + bob;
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
    if (!reduceMotion) {
      for (const a of agents.values()) a.update(dt);
      for (const d of dogs.values()) d.update(dt);
    }
    draw(now);
    raf = requestAnimationFrame(loop);
  }
  raf = requestAnimationFrame(loop);

  return {
    update(next) {
      views = next;
      for (const role of Object.keys(next)) {
        if (!roomOfRole(role)) continue; // roles without a desk are not in the office
        if (!agents.has(role)) agents.set(role, new Agent(role, agents, taken, dogs));
        agents.get(role).view = next[role];
      }
      if (reduceMotion) {
        // Without animation: every agent appears straight at its desk.
        for (const a of agents.values()) {
          const [c, r] = a.room.seatOf(a.role);
          a.cancelActivity();
          Object.assign(a, { col: c, row: r, x: c * T, y: r * T, path: [], seated: true, dir: 'up' });
        }
      }
    },
    /** Shows another room; the agents of every room keep going. */
    setRoom(id) {
      if (ROOMS.some((r) => r.id === id)) active = id;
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

/** Runs the free-time behavior without drawing, to check it (used by the tests). */
export function simulateIdle(seconds, dt = 0.1) {
  const crew = new Map();
  const taken = new Map();
  const dogs = new Map(ROOMS.filter((r) => r.dog).map((r) => [r.id, new Dog(r)]));
  for (const role of ROOMS.flatMap((room) => Object.keys(room.desks))) {
    const agent = new Agent(role, crew, taken, dogs);
    agent.view = { mode: 'idle' };
    crew.set(role, agent);
  }
  const stats = { activities: {}, walking: 0, total: 0, doubleBooked: 0, dogMoves: 0, dogPoses: new Set(), dogOnSpots: 0 };
  const seen = new Set();
  for (let t = 0; t < seconds; t += dt) {
    for (const a of crew.values()) {
      a.update(dt);
      stats.total++;
      if (a.path.length) stats.walking++;
      if (a.act && !seen.has(a.act)) {
        seen.add(a.act);
        stats.activities[a.act.kind] = (stats.activities[a.act.kind] ?? 0) + 1;
      }
    }
    for (const dog of dogs.values()) {
      const before = `${dog.col},${dog.row}`;
      dog.update(dt);
      if (`${dog.col},${dog.row}` !== before) stats.dogMoves++;
      stats.dogPoses.add(dog.pose);
      if (dog.avoid.has(key(dog.col, dog.row)) && !dog.path.length) stats.dogOnSpots++;
    }
    const spots = new Map();
    for (const a of crew.values()) {
      if (a.act?.phase !== 'do' || a.act.kind === 'rest') continue;
      const k = `${a.room.id}:${key(a.col, a.row)}`;
      if (spots.has(k)) stats.doubleBooked++;
      spots.set(k, a);
    }
  }
  return stats;
}
