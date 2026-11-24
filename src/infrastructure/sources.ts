import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 500;
const SKIPPED = new Set(['node_modules', '.git', '.DS_Store']);

/** Every file under a path, with its size (hidden folders and node_modules are left out). */
function filesUnder(path: string): { path: string; size: number }[] {
  const stat = statSync(path);
  if (stat.isFile()) return [{ path, size: stat.size }];
  if (!stat.isDirectory()) return [];
  return readdirSync(path)
    .filter((name) => !SKIPPED.has(name) && !(name.startsWith('.') && name !== '.'))
    .flatMap((name) => filesUnder(join(path, name)));
}

/**
 * Copies the data sources of a dashboard task (files or folders, from anywhere)
 * into `<dest>/sources`, so the agents read a private copy and the originals
 * are never touched. Returns the names of the copied entries.
 */
export function copySources(paths: string[], dest: string): string[] {
  const target = join(dest, 'sources');
  mkdirSync(target, { recursive: true });
  const names: string[] = [];
  let bytes = 0;
  let count = 0;
  for (const raw of paths) {
    const from = resolve(raw.trim());
    if (!existsSync(from)) throw new Error(`Data source not found: ${from}`);
    const files = filesUnder(from);
    if (!files.length) throw new Error(`Data source has no files: ${from}`);
    bytes += files.reduce((sum, f) => sum + f.size, 0);
    count += files.length;
    if (bytes > MAX_BYTES) throw new Error(`The data sources are larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    if (count > MAX_FILES) throw new Error(`The data sources have more than ${MAX_FILES} files.`);
    let name = basename(from);
    for (let i = 2; names.includes(name); i++) name = `${i}-${basename(from)}`;
    cpSync(from, join(target, name), {
      recursive: true,
      filter: (src) => !SKIPPED.has(basename(src)) && !(basename(src).startsWith('.') && src !== from),
    });
    names.push(name);
  }
  return names;
}
