import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEffort, isModelTier } from './models.ts';
import type { Effort, ModelTier } from './types.ts';

export interface Role {
  name: string;
  title: string;
  /** Qué hace el rol, en una frase, para mostrarlo en el tablero. */
  description: string;
  /** Lista de herramientas permitidas, en el formato de --allowedTools. */
  allowedTools: string[];
  disallowedTools: string[];
  permissionMode: 'default' | 'acceptEdits';
  model: ModelTier;
  effort: Effort;
  systemPrompt: string;
  /** Skills declaradas en el rol (`plugin:skill` o `skill` de ~/.claude/skills). */
  skills: string[];
  /** Plugin con las skills del rol, montado por el pool al arrancar. */
  pluginDir?: string | null;
  /** Nombres con los que el agente ve sus skills. */
  availableSkills?: string[];
}

/** Solo lectura: explorar el repo y consultar git, sin modificar nada. */
const READONLY_TOOLS = [
  'Read',
  ...['ls', 'find', 'grep', 'rg', 'cat', 'head', 'tail', 'wc', 'sort', 'tree'].map((c) => `Bash(${c}:*)`),
  ...['log', 'diff', 'status', 'show', 'ls-files'].map((c) => `Bash(git ${c}:*)`),
];

/** Lectura, edición y terminal dentro del directorio de trabajo. */
const FULL_TOOLS = ['Read', 'Edit', 'Write', 'Bash'];

/** Sin herramientas: solo conversa. */
const NO_TOOLS_DENY = ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebSearch', 'Task'];

const PRESETS = {
  none: { allowedTools: [], disallowedTools: NO_TOOLS_DENY, permissionMode: 'default' },
  readonly: { allowedTools: READONLY_TOOLS, disallowedTools: ['Edit', 'Write', 'NotebookEdit'], permissionMode: 'default' },
  full: { allowedTools: FULL_TOOLS, disallowedTools: [], permissionMode: 'acceptEdits' },
} as const;

export function parseRole(source: string, file = 'rol'): Role {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
  if (!m) throw new Error(`${file}: falta la cabecera entre líneas ---`);
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const { name, title, tools, model, effort } = meta;
  if (!name || !title) throw new Error(`${file}: faltan name o title`);
  if (tools !== 'readonly' && tools !== 'full' && tools !== 'none') {
    throw new Error(`${file}: tools debe ser readonly, full o none`);
  }
  if (!isModelTier(model)) throw new Error(`${file}: modelo no válido: ${model}`);
  if (!isEffort(effort)) throw new Error(`${file}: esfuerzo no válido: ${effort}`);
  const preset = PRESETS[tools];
  return {
    name,
    title,
    description: meta.description ?? '',
    allowedTools: [...preset.allowedTools],
    disallowedTools: [...preset.disallowedTools],
    permissionMode: preset.permissionMode,
    model,
    effort,
    systemPrompt: m[2]!.trim(),
    skills: (meta.skills ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

export function loadRoles(dir: string): Map<string, Role> {
  const roles = new Map<string, Role>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
    const role = parseRole(readFileSync(join(dir, file), 'utf8'), file);
    roles.set(role.name, role);
  }
  return roles;
}
