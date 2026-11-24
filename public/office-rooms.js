// The rooms of the office: maps, desks, furniture and the places where free
// agents rest. Plain data and path finding, with no drawing, so it can be
// checked without a browser (see test/office.test.ts).
//
// Two rooms share one pool and one Director: Engineering (the software team)
// and Projects (the project office). Each is a work area on the left and a
// lounge on the right.

export const T = 16; // tile size in art pixels
export const COLS = 27;
export const ROWS = 18; // the last row is the south wall, whose face covers the row above it

export const VOID = 255;
export const WALL = 0;
export const WORK_FLOOR = 7; // floor_6.png
export const LOUNGE_FLOOR = 1; // floor_0.png
const PARTITION = 18;
const DOOR = [6, 7, 8];

export const COLORS = {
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

// Furniture: [image, col, row, width in tiles, height in tiles, options]
// Each drawing sits on the bottom edge of its footprint. `wall`: hangs on the
// wall (does not block the way). `over`: sits on another piece (drawn on top).
// `floor`: lies on the floor, under everything.
const SHARED_FURNITURE = [
  ["DOUBLE_BOOKSHELF", 2, 0, 2, 2, { wall: true }],
  ["CLOCK", 8, 0, 1, 2, { wall: true }],
  ["WHITEBOARD", 11, 0, 2, 2, { wall: true }],
  ["BOOKSHELF", 15, 1, 2, 1, { wall: true }],
  ["HANGING_PLANT", 1, 0, 1, 2, { wall: true }],
  ["HANGING_PLANT", 17, 0, 1, 2, { wall: true }],
  ["SMALL_PAINTING", 19, 0, 1, 2, { wall: true }],
  ["LARGE_PAINTING", 23, 0, 2, 2, { wall: true }],
  ["SMALL_PAINTING_2", 25, 0, 1, 2, { wall: true }],
  ["LARGE_PLANT", 15, 15, 2, 2, {}],
  ["PLANT", 1, 2, 1, 1, {}],
  ["PLANT_2", 17, 10, 1, 1, {}],
  ["CACTUS", 1, 10, 1, 1, {}],
  ["BIN", 17, 16, 1, 1, {}],
  ["RUG", 20, 10, 4, 4, { floor: true }],
  ["TV", 21, 8, 2, 2, {}],
  ["COFFEE_TABLE", 21, 11, 2, 2, {}],
  ["COFFEE", 22, 11, 1, 1, { over: true }],
  ["SOFA_BACK", 21, 13, 2, 1, {}],
  ["SOFA_SIDE", 20, 11, 1, 2, {}],
  ["SOFA_SIDE", 23, 11, 1, 2, { mirror: true }],
  ["LARGE_PLANT", 24, 15, 2, 2, {}],
  ["PLANT", 19, 2, 1, 1, {}],
  ["POT", 25, 2, 1, 1, {}],
  ["COFFEE_BAR", 3, 15, 2, 2, {}],
  ["WATER_COOLER", 7, 15, 1, 2, {}],
];

// What free agents do: places to stand or sit, and the way they face there.
// `sit`: sits down (the tile is furniture, reachable only as a destination).
const SOFA_SEATS = [
  { tile: [21, 13], dir: "up", sit: true },
  { tile: [22, 13], dir: "up", sit: true },
  { tile: [20, 11], dir: "right", sit: true, side: true },
  { tile: [20, 12], dir: "right", sit: true, side: true },
  { tile: [23, 11], dir: "left", sit: true, side: true },
  { tile: [23, 12], dir: "left", sit: true, side: true },
];
const SHARED_STATIONS = {
  coffee: [
    { tile: [4, 14], dir: "down" },
    { tile: [5, 15], dir: "left" },
    { tile: [2, 15], dir: "right" },
  ],
  plant: [
    { tile: [1, 3], dir: "up" },
    { tile: [1, 11], dir: "up" },
    { tile: [14, 15], dir: "right" },
    { tile: [17, 11], dir: "up" },
    { tile: [19, 3], dir: "up" },
    { tile: [25, 3], dir: "up" },
    { tile: [23, 15], dir: "right" },
  ],
  shelf: [
    { tile: [3, 2], dir: "down" },
    { tile: [4, 2], dir: "down" },
    { tile: [15, 2], dir: "down" },
    { tile: [16, 2], dir: "down" },
  ],
  sofa: SOFA_SEATS,
};
const pair = (a, b) => [
  { tile: a, dir: "right" },
  { tile: b, dir: "left" },
];

/** One room: its map, desks and furniture, and how to move around in it. */
class Room {
  constructor({ id, label, desks, furniture, chats, dog = null }) {
    this.id = id;
    this.label = label;
    this.tiles = buildTiles();
    this.desks = desks;
    this.furniture = furniture;
    this.stations = SHARED_STATIONS;
    this.chats = chats; // pairs of places where two people talk face to face
    this.dog = dog; // { name, home }: the room's dog, if it has one
    this.seatKeys = new Set(SOFA_SEATS.map((seat) => key(...seat.tile)));
    this.blocked = new Set();
    for (const [, c, r, w, h, opts] of furniture) {
      if (opts.wall || opts.over || opts.floor) continue;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) this.blocked.add(key(c + x, r + y));
    }
    for (const [c, r] of Object.values(desks)) {
      for (let y = 0; y < 2; y++)
        for (let x = 0; x < 3; x++) this.blocked.add(key(c + x, r + y));
    }
  }

  /** The tile where a role sits at its desk. */
  seatOf(role) {
    const d = this.desks[role] ?? Object.values(this.desks)[0];
    return [d[0] + 1, d[1] + 2];
  }

  walkable(c, r) {
    const t = this.tiles[r]?.[c];
    return (
      t !== undefined &&
      t !== WALL &&
      t !== VOID &&
      !this.blocked.has(key(c, r))
    );
  }

  /** The wall piece depends on which neighbors are walls (N=1, E=2, S=4, W=8), as in pixel-agents. */
  wallMask(c, r) {
    const is = (cc, rr) => this.tiles[rr]?.[cc] === WALL;
    return (
      (is(c, r - 1) ? 1 : 0) |
      (is(c + 1, r) ? 2 : 0) |
      (is(c, r + 1) ? 4 : 0) |
      (is(c - 1, r) ? 8 : 0)
    );
  }

  findPath(from, to) {
    const goal = key(...to);
    const enterable = (c, r) =>
      this.walkable(c, r) || (key(c, r) === goal && this.seatKeys.has(goal));
    if (!enterable(...to)) return null;
    const start = key(...from);
    const prev = new Map([[start, null]]);
    const queue = [from];
    while (queue.length) {
      const [c, r] = queue.shift();
      if (c === to[0] && r === to[1]) {
        const path = [];
        for (let k = key(c, r); k !== start; k = prev.get(k))
          path.unshift(k.split(",").map(Number));
        return path;
      }
      for (const [dc, dr] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const n = [c + dc, r + dr];
        const nk = key(...n);
        if (!prev.has(nk) && enterable(...n)) {
          prev.set(nk, key(c, r));
          queue.push(n);
        }
      }
    }
    return null;
  }

  /** Checks the room: every place agents use must exist and be reachable. Returns a list of problems. */
  problems() {
    const out = [];
    const home = this.seatOf(Object.keys(this.desks)[0]);
    const places = [
      ...Object.entries(this.stations).flatMap(([name, spots]) =>
        spots.map((s) => [`${name} ${s.tile}`, s.tile]),
      ),
      ...this.chats.flatMap((p, i) =>
        p.map((s) => [`chat ${i} ${s.tile}`, s.tile]),
      ),
      ...Object.keys(this.desks).map((role) => [
        `desk of ${role}`,
        this.seatOf(role),
      ]),
    ];
    for (const [name, tile] of places) {
      if (!this.walkable(...tile) && !this.seatKeys.has(key(...tile)))
        out.push(`${this.id}: ${name} is not a free tile`);
      else if (this.findPath(home, tile) === null)
        out.push(`${this.id}: ${name} cannot be reached`);
    }
    if (
      this.dog &&
      (!this.walkable(...this.dog.home) ||
        this.findPath(home, this.dog.home) === null)
    ) {
      out.push(
        `${this.id}: the dog's home is not a free tile that can be reached`,
      );
    }
    for (const [name, c, r, w, h, opts] of this.furniture) {
      if (c < 0 || r < 0 || c + w > COLS || r + h > ROWS)
        out.push(`${this.id}: ${name} is outside the map`);
      if (opts.wall || opts.over || opts.floor) continue;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          if (this.tiles[r + y]?.[c + x] === WALL)
            out.push(`${this.id}: ${name} is on a wall at ${c + x},${r + y}`);
        }
    }
    return out;
  }
}

export const key = (c, r) => `${c},${r}`;

const ENGINEERING = new Room({
  id: "engineering",
  label: "Engineering",
  // Three rows of four in the work room; the Director's and the Publisher's desks are in the lounge.
  desks: {
    prioritizer: [2, 3],
    analyst: [6, 3],
    researcher: [10, 3],
    architect: [14, 3],
    designer: [2, 7],
    developer: [6, 7],
    tester: [10, 7],
    reviewer: [14, 7],
    security: [2, 11],
    documenter: [6, 11],
    integrator: [10, 11],
    dashboard: [14, 11],
    director: [21, 3],
    publisher: [23, 6],
  },
  furniture: SHARED_FURNITURE,
  chats: [
    pair([9, 15], [10, 15]),
    pair([12, 15], [13, 15]),
    pair([8, 10], [9, 10]),
    pair([12, 10], [13, 10]),
    pair([19, 7], [20, 7]),
    pair([24, 10], [25, 10]),
  ],
});

const PROJECTS = new Room({
  id: "projects",
  label: "Projects",
  desks: { pmo: [2, 3], process: [6, 3], metrics: [10, 3] },
  // A long meeting table in the middle of the work area.
  furniture: [
    ...SHARED_FURNITURE,
    ["SMALL_TABLE_FRONT", 5, 8, 2, 2, {}],
    ["SMALL_TABLE_FRONT", 7, 8, 2, 2, {}],
    ["SMALL_TABLE_FRONT", 9, 8, 2, 2, {}],
    ["COFFEE", 6, 8, 1, 1, { over: true }],
    ["COFFEE", 9, 8, 1, 1, { over: true }],
  ],
  chats: [
    pair([9, 15], [10, 15]),
    pair([12, 15], [13, 15]),
    pair([4, 12], [5, 12]),
    pair([12, 6], [13, 6]),
    pair([19, 7], [20, 7]),
    pair([24, 10], [25, 10]),
  ],
  dog: { name: "Leia", home: [13, 12] },
});

/** The rooms, in the order of the tabs. */
export const ROOMS = [ENGINEERING, PROJECTS];

/** The room a role works in. */
export function roomOfRole(role) {
  return ROOMS.find((room) => role in room.desks) ?? null;
}

/** Problems of every room (empty when the layout is sound). */
export function layoutProblems() {
  return ROOMS.flatMap((room) => room.problems());
}
