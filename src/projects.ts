import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const run = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** True when the folder is a git repository with at least one commit. */
export function isUsableRepo(dir: string): boolean {
  try {
    run(dir, 'rev-parse', '--verify', 'HEAD');
    return true;
  } catch {
    return false;
  }
}

/** Folders that hold your projects. AGENTS_POOL_PROJECTS_DIRS (comma-separated) overrides the default. */
export function projectsDirs(defaultDir: string, env: string | undefined = process.env.AGENTS_POOL_PROJECTS_DIRS): string[] {
  const dirs = (env ?? '').split(',').map((d) => d.trim()).filter(Boolean);
  return (dirs.length ? dirs : [defaultDir]).map((d) => resolve(d.replace(/^~(?=$|\/)/, homedir())));
}

/** Git repositories (with at least one commit) directly inside the given folders. */
export function discoverRepos(dirs: string[]): string[] {
  const found: string[] = [];
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries.sort((a, b) => a.localeCompare(b))) {
      if (name.startsWith('.')) continue;
      const path = join(dir, name);
      try {
        if (!statSync(path).isDirectory() || !existsSync(join(path, '.git'))) continue;
      } catch {
        continue;
      }
      if (isUsableRepo(path) && !found.includes(path)) found.push(path);
    }
  }
  return found;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Creates a new project: a folder with a local git repository (branch main)
 * and a first commit, which the agents need to work in isolated copies.
 * No remote is created; that is a separate step.
 */
export function createProject(parentDir: string, name: string): string {
  if (!NAME.test(name) || name.endsWith('.')) {
    throw new Error('Use letters, numbers, dots, dashes or underscores (up to 64 characters, starting with a letter or number).');
  }
  const path = join(resolve(parentDir), name);
  if (existsSync(path)) throw new Error(`${path} already exists.`);
  mkdirSync(path, { recursive: true });
  try {
    run(path, 'init', '-q', '-b', 'main');
    writeFileSync(join(path, 'README.md'), `# ${name}\n`);
    run(path, 'add', 'README.md');
    const ident = ['user.name', 'user.email'].flatMap((key) => {
      let has = false;
      try {
        has = run(path, 'config', key) !== '';
      } catch {
        /* not set */
      }
      return has ? [] : ['-c', `${key}=${key === 'user.name' ? 'Agent Pool' : 'agent-pool@localhost'}`];
    });
    run(path, ...ident, 'commit', '-q', '-m', 'Initial commit');
  } catch (err) {
    throw new Error(`Could not initialize the repository: ${err instanceof Error ? err.message : String(err)}`);
  }
  return path;
}
