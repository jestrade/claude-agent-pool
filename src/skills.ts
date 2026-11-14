import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Los agentes se lanzan sin los plugins globales del usuario (para que un
 * plugin instalado para uso personal no cambie su comportamiento ni su costo).
 * Las skills que un rol declara en `skills:` se le dan en un plugin propio,
 * hecho de enlaces a las skills instaladas.
 */

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

/** Busca la carpeta de una skill: `plugin:skill` en la caché de plugins, o `skill` en ~/.claude/skills. */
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
  /** Carpeta del plugin, para --plugin-dir; null si el rol no tiene skills disponibles. */
  dir: string | null;
  /** Nombres con los que el agente ve las skills (pool-<rol>:<skill>). */
  available: string[];
  /** Skills declaradas que no están instaladas. */
  missing: string[];
}

/** Crea (o rehace) el plugin con las skills de un rol. */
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
    JSON.stringify({ name: `pool-${role}`, version: '0.0.0', description: `Skills del rol ${role} en el pool de agentes` }, null, 2),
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
    // Otro proceso lo montó a la vez con el mismo contenido: se usa el suyo.
    rmSync(tmp, { recursive: true, force: true });
  }
  return { dir, available, missing };
}
