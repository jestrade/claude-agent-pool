import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Agents start without the user's global plugins (so a plugin installed for
 * personal use does not change their behavior or cost). The skills a role
 * declares under `skills:` are given to it in a plugin of its own, made of
 * links to the installed skills.
 */

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

/** Finds a skill folder: `plugin:skill` in the plugin cache, or `skill` in ~/.claude/skills. */
export function findSkill(name: string, claudeDir = CLAUDE_DIR): string | null {
  const [plugin, skill] = name.includes(':') ? name.split(':', 2) : [null, name];
  if (!plugin) {
    const dir = join(claudeDir, 'skills', skill!);
    return existsSync(join(dir, 'SKILL.md')) ? dir : null;
  }
  const cache = join(claudeDir, 'plugins', 'cache');
  if (!existsSync(cache)) return null;
  const candidates: { dir: string; mtime: number }[] = [];
  for (const marketplace of readdirSync(cache)) {
    const pluginDir = join(cache, marketplace, plugin);
    if (!existsSync(pluginDir)) continue;
    for (const version of readdirSync(pluginDir)) {
      const dir = join(pluginDir, version, 'skills', skill!);
      if (existsSync(join(dir, 'SKILL.md'))) candidates.push({ dir, mtime: statSync(join(pluginDir, version)).mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.dir ?? null;
}

export interface RolePlugin {
  /** Plugin folder, for --plugin-dir; null when none of the role's skills is installed. */
  dir: string | null;
  /** The names the agent sees the skills under (pool-<role>:<skill>). */
  available: string[];
  /** Declared skills that are not installed. */
  missing: string[];
}

/** Builds (or rebuilds) the plugin with a role's skills. */
export function buildRolePlugin(baseDir: string, role: string, skills: string[], claudeDir = CLAUDE_DIR): RolePlugin {
  const dir = join(baseDir, `pool-${role}`);
  const tmp = `${dir}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const available: string[] = [];
  const missing: string[] = [];
  const found = skills.map((name) => ({ name, path: findSkill(name, claudeDir) }));
  if (!found.some((f) => f.path)) {
    rmSync(dir, { recursive: true, force: true });
    return { dir: null, available, missing: skills };
  }
  mkdirSync(join(tmp, '.claude-plugin'), { recursive: true });
  mkdirSync(join(tmp, 'skills'), { recursive: true });
  writeFileSync(
    join(tmp, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: `pool-${role}`, version: '0.0.0', description: `Skills of the ${role} role in the agent pool` }, null, 2),
  );
  for (const { name, path } of found) {
    if (!path) {
      missing.push(name);
      continue;
    }
    const short = name.split(':').pop()!;
    symlinkSync(path, join(tmp, 'skills', short));
    available.push(`pool-${role}:${short}`);
  }
  rmSync(dir, { recursive: true, force: true });
  try {
    renameSync(tmp, dir);
  } catch {
    // Another process built it at the same time with the same content: use theirs.
    rmSync(tmp, { recursive: true, force: true });
  }
  return { dir, available, missing };
}
