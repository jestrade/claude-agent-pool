// Genera los recursos de la oficina pixel-art a partir de pixel-agents
// (https://github.com/pixel-agents-hq/pixel-agents, licencia MIT; arte basado
// en Metro City de JIK-A-4).
//
//   git clone --depth 1 https://github.com/pixel-agents-hq/pixel-agents.git /ruta/pixel-agents
//   node scripts/build-pixel-assets.mjs /ruta/pixel-agents
//
// Escribe en public/office/:
//   characters/char_NN.png  hojas de personaje ya compuestas (128×96: abajo, arriba,
//                           derecha × caminar 1-3, teclear 1-2, leer 1-2, sentado)
//   floors/, walls/, furniture/  copias de los recursos que usa la oficina
//   characters.json         lista de personajes generados

import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(process.argv[2] ?? '');
const COUNT = Number(process.argv[3] ?? 24);
const OUT = join(ROOT, 'public', 'office');

if (!existsSync(join(SRC, 'webview-ui', 'src', 'characters', 'renderer.ts'))) {
  console.error('Uso: node scripts/build-pixel-assets.mjs <carpeta de pixel-agents> [cantidad]');
  process.exit(2);
}

// ── 1. El renderizador de personajes de pixel-agents, empaquetado para Node ──

const charactersDir = join(SRC, 'webview-ui', 'src', 'characters');
const bundle = await build({
  stdin: {
    contents: `
      export { CharacterRenderer } from './renderer.ts';
      export { decodeWardrobe, parseWardrobeManifest } from './wardrobe.ts';
      export { EYE_FOLDERS } from './slots.ts';
      export { newProfile, randomize } from './profiles.ts';
      export { default as manifest } from './art/wardrobe.json';
    `,
    resolveDir: charactersDir,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  logLevel: 'error',
  // pixel-agents importa sus .ts con extensión .js
  plugins: [{
    name: 'ts-from-js',
    setup(b) {
      b.onResolve({ filter: /\.js$/ }, (args) => {
        if (!args.path.startsWith('.')) return undefined;
        const ts = resolve(args.resolveDir, args.path.replace(/\.js$/, '.ts'));
        return existsSync(ts) ? { path: ts } : undefined;
      });
    },
  }],
});
const tmp = join(ROOT, 'data', `pixel-renderer-${process.pid}.mjs`);
mkdirSync(dirname(tmp), { recursive: true });
writeFileSync(tmp, bundle.outputFiles[0].text);
const lib = await import(tmp);
rmSync(tmp);

// ── 2. El guardarropa (todas las piezas de art/) ──

const artDir = join(charactersDir, 'art');
const files = new Map();
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.png')) {
      const png = PNG.sync.read(readFileSync(path));
      const key = relative(artDir, path).replace(/\.png$/, '').split('\\').join('/');
      files.set(key, { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data) });
    }
  }
};
walk(artDir);
const wardrobe = lib.decodeWardrobe(lib.parseWardrobeManifest(lib.manifest), files, lib.EYE_FOLDERS);
const renderer = new lib.CharacterRenderer(wardrobe);

// ── 3. Personajes: aleatorios pero siempre los mismos (semilla por número) ──

function seeded(seed) {
  let a = seed * 2654435761 >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

rmSync(join(OUT, 'characters'), { recursive: true, force: true });
mkdirSync(join(OUT, 'characters'), { recursive: true });
const realRandom = Math.random;
const list = [];
for (let i = 1; i <= COUNT; i++) {
  Math.random = seeded(i);
  const profile = lib.newProfile();
  lib.randomize(renderer, profile);
  Math.random = realRandom;
  const pixels = renderer.sheet(profile);
  const png = new PNG({ width: 128, height: 96 });
  png.data = Buffer.from(pixels);
  const id = `char_${String(i).padStart(2, '0')}`;
  writeFileSync(join(OUT, 'characters', `${id}.png`), PNG.sync.write(png));
  list.push(id);
}
writeFileSync(join(OUT, 'characters.json'), JSON.stringify(list, null, 2));

// ── 4. Suelos, paredes y muebles ──

const assets = join(SRC, 'webview-ui', 'public', 'assets');
for (const sub of ['floors', 'walls']) {
  rmSync(join(OUT, sub), { recursive: true, force: true });
  mkdirSync(join(OUT, sub), { recursive: true });
  for (const f of readdirSync(join(assets, sub))) copyFileSync(join(assets, sub, f), join(OUT, sub, f));
}
const FURNITURE = [
  'DESK/DESK_FRONT.png', 'PC/PC_BACK.png', 'PC/PC_FRONT_OFF.png', 'PC/PC_FRONT_ON_1.png', 'PC/PC_FRONT_ON_2.png',
  'PC/PC_FRONT_ON_3.png', 'WOODEN_CHAIR/WOODEN_CHAIR_BACK.png', 'WOODEN_CHAIR/WOODEN_CHAIR_FRONT.png',
  'CUSHIONED_CHAIR/CUSHIONED_CHAIR_BACK.png', 'PLANT/PLANT.png', 'PLANT_2/PLANT_2.png', 'LARGE_PLANT/LARGE_PLANT.png',
  'HANGING_PLANT/HANGING_PLANT.png', 'BOOKSHELF/BOOKSHELF.png', 'DOUBLE_BOOKSHELF/DOUBLE_BOOKSHELF.png',
  'WHITEBOARD/WHITEBOARD.png', 'CLOCK/CLOCK.png', 'COFFEE/COFFEE.png', 'COFFEE_TABLE/COFFEE_TABLE.png',
  'SOFA/SOFA_FRONT.png', 'SOFA/SOFA_BACK.png', 'SOFA/SOFA_SIDE.png', 'LARGE_PAINTING/LARGE_PAINTING.png',
  'SMALL_PAINTING/SMALL_PAINTING.png', 'SMALL_PAINTING_2/SMALL_PAINTING_2.png', 'BIN/BIN.png', 'CACTUS/CACTUS.png',
  'SMALL_TABLE/SMALL_TABLE_FRONT.png', 'POT/POT.png',
];
rmSync(join(OUT, 'furniture'), { recursive: true, force: true });
mkdirSync(join(OUT, 'furniture'), { recursive: true });
for (const f of FURNITURE) copyFileSync(join(assets, 'furniture', f), join(OUT, 'furniture', f.split('/')[1]));
copyFileSync(join(SRC, 'LICENSE'), join(OUT, 'LICENSE-pixel-agents.txt'));

console.log(`Listo: ${list.length} personajes, ${FURNITURE.length} muebles, suelos y paredes en ${OUT}`);
