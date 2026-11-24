// The office dog: a small terrier that wanders around the Projects room on its
// own, sits, naps and lets free people pet it. Plain behavior plus original
// pixel art drawn from the text grids below, so there is no image file.
//
// The dog shares the rooms' path finding with the agents. A free agent that
// wants to pet it calls `hold(agent)`: the dog ends its walk, sits and
// stays until the agent finishes (see the `pet` activity in office.js).

import { key, T } from './office-rooms.js';

const rand = (min, max) => min + Math.random() * (max - min);

export const DOG_SPEED = 52; // px per second; a little faster than the people
const STEP_FRAME = 0.13;
const MAX_TRIP = 16; // longest walk, in tiles

// ── Art ─────────────────────────────────────────────────────────────────────
// K outline, D dark ear, B brown, T tan, L light chest, G steel-blue back, P tongue.

export const DOG_PALETTE = { K: '#1d1a1a', D: '#7a4220', B: '#a8683c', T: '#e9c48c', L: '#f7e3c0', G: '#56606c', P: '#e8909a' };

/** Side view, facing right: the head and the body are shared, the legs and the tail change per frame. */
const SIDE_HEAD_BODY = [
  '.......KK.....',
  '.......KDK....',
  '......KDDBKKK.',
  '..KGGK.KDBBBTK',
  '...KGGKKBTKTTK',
  '..KGGGGGKTTTKK',
  '..KGGGGGGKKKK.',
  '..KGGGGGTTTK..',
  '..KGGGGGGGTTK.',
];
const WALK_A = [...SIDE_HEAD_BODY, '..TT.TT.TT.TT.', '..KK.KK.KK.KK.'];
const WALK_B = [...SIDE_HEAD_BODY, '..T.TT..TT.TT.', '..K.KK..KK.KK.'];
// The tail wags: up in one frame, down in the other.
WALK_A[2] = '..K...KDDBKKK.';

const SIT_FRONT = [
  '.KK....KK.',
  'KDDK..KDDK',
  'KDDBKKBDDK',
  'KBTTBBTTBK',
  'KTKTBBTKTK',
  'KTTTKKTTTK',
  '.KTTPPTTK.',
  'KGGKLLKGGK',
  'KGGTLLTGGK',
  'KGTTTTTTGK',
  'KTTKTTKTTK',
  '.KK.KK.KK.',
];

const LIE_SIDE = [
  '..........KK..',
  '......KKK.KDDK',
  '..KKKKGGGKBBTK',
  '.KGGGGGGGKTKTK',
  '.KGGGGGGTTTTKK',
  '..KKTTTTTTKKK.',
];

export const DOG_ART = {
  walkA: WALK_A,
  walkB: WALK_B,
  sit: SIT_FRONT,
  sleep: LIE_SIDE,
};

function paint(rows) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(...rows.map((r) => r.length));
  canvas.height = rows.length;
  const ctx = canvas.getContext('2d');
  rows.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      const color = DOG_PALETTE[ch];
      if (!color) return;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 1, 1);
    });
  });
  return canvas;
}

let sprites = null;
/** The dog's sprites as canvases (browser only, built on first use). */
export function dogSprites() {
  sprites ??= Object.fromEntries(Object.entries(DOG_ART).map(([name, rows]) => [name, paint(rows)]));
  return sprites;
}

// ── Behavior ────────────────────────────────────────────────────────────────

export class Dog {
  constructor(room) {
    this.room = room;
    this.name = room.dog.name;
    [this.col, this.row] = room.dog.home;
    this.x = this.col * T;
    this.y = this.row * T;
    this.dir = 'right'; // only left or right: the art is a side view
    this.path = [];
    this.anim = 0;
    this.rest = rand(1, 3);
    this.mode = 'stand'; // while not walking: stand | sit | sleep
    this.held = null; // the agent petting it
    // Places people use: the dog never picks one as its destination.
    this.avoid = new Set([
      ...Object.values(room.stations).flat().map((s) => key(...s.tile)),
      ...room.chats.flat().map((s) => key(...s.tile)),
      ...Object.keys(room.desks).map((role) => key(...room.seatOf(role))),
    ]);
  }

  /** Where it is, or where it will be when the current walk ends. */
  get tile() {
    return this.path.length ? this.path[this.path.length - 1] : [this.col, this.row];
  }

  get busy() {
    return this.held !== null;
  }

  get pose() {
    return this.path.length ? 'walk' : this.mode;
  }

  /** Being petted right now. */
  get petted() {
    return this.held?.act?.kind === 'pet' && this.held.act.phase === 'do' && !this.path.length;
  }

  /** Someone comes to pet it: it finishes its walk, which never ends on a place people use, and waits there. */
  hold(agent) {
    this.held = agent;
    this.mode = 'sit';
  }

  /** A free tile next to the dog (or next to where it will stop) for a person to stand on. */
  petSpots(isTaken) {
    const [dc, dr] = this.tile;
    return [[1, 0], [-1, 0], [0, 1], [0, -1]]
      .map(([x, y]) => [dc + x, dr + y])
      .filter(([c, r]) => this.room.walkable(c, r) && !isTaken([c, r]) && !this.avoid.has(key(c, r)))
      .map((tile) => ({ tile, dir: tile[0] < dc ? 'right' : tile[0] > dc ? 'left' : tile[1] < dr ? 'down' : 'up' }));
  }

  wander() {
    for (let i = 0; i < 10; i++) {
      const c = 1 + Math.floor(Math.random() * (this.room.tiles[0].length - 2));
      const r = 2 + Math.floor(Math.random() * (this.room.tiles.length - 3));
      if (!this.room.walkable(c, r) || this.avoid.has(key(c, r)) || (c === this.col && r === this.row)) continue;
      const path = this.room.findPath([this.col, this.row], [c, r]);
      if (path && path.length <= MAX_TRIP) {
        this.path = path;
        return;
      }
    }
  }

  chooseRest() {
    const options = [['wander', 3.5], ['sit', 1.3], ['stand', 0.8]];
    if (this.mode !== 'sleep') options.push(['sleep', 1.2]);
    let roll = Math.random() * options.reduce((sum, [, w]) => sum + w, 0);
    let choice = 'wander';
    for (const [name, w] of options) {
      roll -= w;
      if (roll <= 0) {
        choice = name;
        break;
      }
    }
    if (choice === 'wander') {
      this.wander();
      this.rest = rand(1.5, 4);
      this.mode = 'stand';
    } else {
      this.mode = choice;
      this.rest = choice === 'sleep' ? rand(18, 34) : choice === 'sit' ? rand(5, 11) : rand(3, 7);
    }
  }

  update(dt) {
    this.anim += dt;
    // The person gave up or went back to work: free again.
    if (this.held && (this.held.act?.kind !== 'pet' || this.held.wantsDesk)) {
      this.held = null;
      this.rest = rand(1, 3);
    }

    if (this.path.length) {
      const [tc, tr] = this.path[0];
      const dx = tc * T - this.x;
      const dy = tr * T - this.y;
      if (Math.abs(dx) > 0.01) this.dir = dx > 0 ? 'right' : 'left';
      const step = DOG_SPEED * dt;
      const dist = Math.hypot(dx, dy);
      if (dist <= step) {
        [this.x, this.y, this.col, this.row] = [tc * T, tr * T, tc, tr];
        this.path.shift();
        if (!this.path.length && !this.held) this.rest = rand(1, 3);
      } else {
        this.x += (dx / dist) * step;
        this.y += (dy / dist) * step;
      }
      return;
    }
    if (this.held) {
      this.mode = 'sit';
      return;
    }
    this.rest -= dt;
    if (this.rest <= 0) this.chooseRest();
  }

  /** The sprite to draw, and where: standing on its tile, facing left or right. */
  frame() {
    const art = this.pose === 'walk' ? (Math.floor(this.anim / STEP_FRAME) % 2 ? 'walkB' : 'walkA')
      : this.pose === 'sit' ? 'sit' : this.pose === 'sleep' ? 'sleep' : 'walkA';
    const rows = DOG_ART[art];
    const w = rows[0].length;
    const h = rows.length;
    return {
      art,
      w,
      h,
      x: Math.round(this.x) + Math.round((T - w) / 2),
      y: Math.round(this.y) + T - h,
      mirror: this.dir === 'left' && art !== 'sit',
    };
  }
}
