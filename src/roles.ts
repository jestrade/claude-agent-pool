import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEffort, isModelTier } from './models.ts';
import type { Effort, ModelTier } from './types.ts';

export interface Role {
  name: string;
  title: string;
  /** What the role does, in one sentence, for the board. */
  description: string;
  /** Allowed tools, in --allowedTools format. */
  allowedTools: string[];
  disallowedTools: string[];
  permissionMode: 'default' | 'acceptEdits';
  model: ModelTier;
  effort: Effort;
  systemPrompt: string;
  /** Skills declared by the role (`plugin:skill`, or `skill` from ~/.claude/skills). */
  skills: string[];
  /** Plugin holding the role's skills, built by the pool at startup. */
  pluginDir?: string | null;
  /** The names the agent sees its skills under. */
  availableSkills?: string[];
}

/** Read-only: explore the repository and query git, without changing anything. */
const READONLY_TOOLS = [
  'Read',
  ...['ls', 'find', 'grep', 'rg', 'cat', 'head', 'tail', 'wc', 'sort', 'tree'].map((c) => `Bash(${c}:*)`),
  ...['log', 'diff', 'status', 'show', 'ls-files'].map((c) => `Bash(git ${c}:*)`),
];

/** Read, edit and run commands inside the working folder. */
const FULL_TOOLS = ['Read', 'Edit', 'Write', 'Bash'];

/** No tools: conversation only. */
const NO_TOOLS_DENY = ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebSearch', 'WebFetch', 'Task'];

const PRESETS = {
  none: { allowedTools: [], disallowedTools: NO_TOOLS_DENY, permissionMode: 'default' },
  readonly: {
    allowedTools: READONLY_TOOLS,
    disallowedTools: ['Edit', 'Write', 'NotebookEdit', 'WebSearch', 'WebFetch'],
    permissionMode: 'default',
  },
  research: {
    allowedTools: [...READONLY_TOOLS, 'WebSearch', 'WebFetch'],
    disallowedTools: ['Edit', 'Write', 'NotebookEdit'],
    permissionMode: 'default',
  },
  full: { allowedTools: FULL_TOOLS, disallowedTools: ['WebSearch', 'WebFetch'], permissionMode: 'acceptEdits' },
  /** Reads a page and publishes it as a Claude artifact; nothing else. Used only after the user approves. */
  publish: {
    allowedTools: ['Read', 'Artifact'],
    disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebSearch', 'WebFetch'],
    permissionMode: 'default',
  },
} as const;

export type Preset = keyof typeof PRESETS;
const isPreset = (v: unknown): v is Preset => typeof v === 'string' && v in PRESETS;

/** The same role with the tools of another preset (the Publisher gets `Artifact` only for the publication itself). */
export function withPreset(role: Role, preset: Preset): Role {
  const p = PRESETS[preset];
  return { ...role, allowedTools: [...p.allowedTools], disallowedTools: [...p.disallowedTools], permissionMode: p.permissionMode };
}

export function parseRole(source: string, file = 'role'): Role {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
  if (!m) throw new Error(`${file}: missing the header between --- lines`);
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const { name, title, tools, model, effort } = meta;
  if (!name || !title) throw new Error(`${file}: name or title is missing`);
  if (!isPreset(tools)) throw new Error(`${file}: tools must be one of ${Object.keys(PRESETS).join(', ')}`);
  if (!isModelTier(model)) throw new Error(`${file}: invalid model: ${model}`);
  if (!isEffort(effort)) throw new Error(`${file}: invalid effort: ${effort}`);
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
