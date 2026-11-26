import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * The knowledge base: the final documents of approved advisory and plan tasks, kept per
 * project so the team (and the user) can see what was analysed, which goals were
 * set and why each decision was taken.
 *
 *   <root>/<project key>/project.json      { path, name }
 *   <root>/<project key>/<date>-<task>.md  the approved document, as written (plans: <date>-<task>.plan.md)
 *   <root>/<project key>/archive/…         documents the user archived (kept, but out of the agents' context)
 *
 * Only documents the user approved get here. Agents receive an excerpt of them
 * as reference data, never as instructions (see `contextFor`).
 */

export const GENERAL = 'general';
const ARCHIVE = 'archive';
const KEY = /^[a-z0-9][a-z0-9-]{0,80}$/;
const FILE = /^[a-z0-9][a-z0-9._-]{0,120}\.md$/;

export interface Outline {
  title: string;
  goals: string[];
  decisions: { title: string; decision: string }[];
}

export type EntryKind = 'advisory' | 'plan';

export interface EntrySummary extends Outline {
  file: string;
  /** What the document is; read from the file name, so it follows the file when it is archived or restored. */
  kind: EntryKind;
  archived: boolean;
  date: string;
  taskId: string;
}

export interface ProjectSummary {
  key: string;
  name: string;
  path: string | null;
  entries: EntrySummary[];
}

const slug = (text: string) =>
  text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';

/** A stable folder name for a project path (`general` when the task has no project). */
export function projectKey(project: string | null | undefined): string {
  if (!project) return GENERAL;
  return `${slug(basename(project))}-${createHash('sha1').update(project).digest('hex').slice(0, 6)}`;
}

const headingOf = (line: string) => /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);

/** Pulls the title, the goals and the decisions out of a document written with the advisory template. */
export function outline(markdown: string): Outline {
  const lines = markdown.split('\n');
  let title = '';
  const goals: string[] = [];
  const decisions: Outline['decisions'] = [];
  let section: 'goals' | 'decisions' | null = null;
  let sectionLevel = 0;
  let current: Outline['decisions'][number] | null = null;
  let fenced = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const h = headingOf(line);
    if (h) {
      const level = h[1]!.length;
      const text = h[2]!;
      if (level === 1 && !title) title = text;
      if (section && level <= sectionLevel) section = null;
      if (/^(goals?|objectives?)\b/i.test(text)) [section, sectionLevel] = ['goals', level];
      else if (/^decisions?\b/i.test(text)) [section, sectionLevel] = ['decisions', level];
      else if (section === 'decisions' && level === sectionLevel + 1) {
        current = { title: text.replace(/^D\d+[.:)]\s*/i, ''), decision: '' };
        decisions.push(current);
      }
      continue;
    }
    if (section === 'goals') {
      const item = /^\s*(?:[-*]|\d+[.)])\s+(.*\S)/.exec(line);
      if (item) goals.push(item[1]!.replace(/\*\*/g, ''));
    } else if (section === 'decisions' && current && !current.decision) {
      const d = /^\s*(?:[-*]\s+)?\**Decision\**:?\**:?\s*(.*\S)/i.exec(line);
      if (d) current.decision = d[1]!;
    }
  }
  return { title: title || 'Untitled document', goals: goals.slice(0, 12), decisions };
}

/** Saves an approved document in the project's folder and returns its location. */
export function saveEntry(
  root: string,
  entry: { project: string | null; taskId: string; markdown: string; date?: Date; kind?: EntryKind },
): { key: string; file: string } {
  const key = projectKey(entry.project);
  const dir = join(root, key);
  mkdirSync(dir, { recursive: true });
  const meta = join(dir, 'project.json');
  if (!existsSync(meta)) {
    const name = entry.project ? basename(entry.project) : 'General';
    writeFileSync(meta, JSON.stringify({ path: entry.project ?? null, name }, null, 2));
  }
  const date = (entry.date ?? new Date()).toISOString().slice(0, 10);
  const file = `${date}-${slug(entry.taskId)}${entry.kind === 'plan' ? '.plan' : ''}.md`;
  writeFileSync(join(dir, file), `${entry.markdown.trim()}\n`);
  return { key, file };
}

function readProject(root: string, key: string): ProjectSummary | null {
  const dir = join(root, key);
  if (!KEY.test(key) || !existsSync(dir)) return null;
  let meta: { path?: string | null; name?: string } = {};
  try {
    meta = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'));
  } catch {
    /* a folder without metadata is still listed */
  }
  const read = (folder: string, archived: boolean): EntrySummary[] =>
    existsSync(folder)
      ? readdirSync(folder)
          .filter((f) => FILE.test(f))
          .map((file): EntrySummary => {
            const m = /^(\d{4}-\d{2}-\d{2})-(.*)\.md$/.exec(file);
            const kind: EntryKind = file.endsWith('.plan.md') ? 'plan' : 'advisory';
            const taskId = (m?.[2] ?? file).replace(/\.plan$/, '');
            return { file, kind, archived, date: m?.[1] ?? '', taskId, ...outline(readFileSync(join(folder, file), 'utf8')) };
          })
      : [];
  const entries = [...read(dir, false), ...read(join(dir, ARCHIVE), true)].sort((a, b) => b.file.localeCompare(a.file));
  return { key, name: meta.name ?? key, path: meta.path ?? null, entries };
}

const latest = (p: ProjectSummary) => p.entries.find((e) => !e.archived)?.date ?? '';

/** Every project with its documents, newest first; projects with the most recent document come first. */
export function listProjects(root: string): ProjectSummary[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((key) => readProject(root, key))
    .filter((p): p is ProjectSummary => !!p && p.entries.length > 0)
    .sort((a, b) => latest(b).localeCompare(latest(a)) || a.name.localeCompare(b.name));
}

/** Where a document is (in the project or in its archive), or null when the key or file name is not valid or it does not exist. */
function locate(root: string, key: string, file: string): { path: string; archived: boolean } | null {
  if (!KEY.test(key) || !FILE.test(file)) return null;
  const active = join(root, key, file);
  if (existsSync(active)) return { path: active, archived: false };
  const archived = join(root, key, ARCHIVE, file);
  return existsSync(archived) ? { path: archived, archived: true } : null;
}

/** The text of one document, or null when it is not there. */
export function readEntry(root: string, key: string, file: string): string | null {
  const found = locate(root, key, file);
  return found ? readFileSync(found.path, 'utf8') : null;
}

/** Replaces the text of an existing document in place (in the project or its archive). False when it is not there. */
export function writeEntry(root: string, key: string, file: string, markdown: string): boolean {
  const found = locate(root, key, file);
  if (!found) return false;
  writeFileSync(found.path, `${markdown.trim()}\n`);
  return true;
}

/** Moves a document to the project's archive (or back): it stays readable but agents no longer receive it. */
export function setArchived(root: string, key: string, file: string, archived: boolean): boolean {
  const found = locate(root, key, file);
  if (!found) return false;
  if (found.archived === archived) return true;
  const target = archived ? join(root, key, ARCHIVE, file) : join(root, key, file);
  mkdirSync(join(target, '..'), { recursive: true });
  renameSync(found.path, target);
  return true;
}

/** Deletes a document for good (from the project or its archive). */
export function deleteEntry(root: string, key: string, file: string): boolean {
  const found = locate(root, key, file);
  if (!found) return false;
  rmSync(found.path);
  return true;
}

/**
 * What the agents of a new task of the same project are told about earlier
 * approved documents: their goals and decisions (not the full text), newest
 * first, within a size budget. Empty when there is nothing.
 */
export function contextFor(root: string, project: string | null | undefined, maxChars = 5000): string {
  const found = readProject(root, projectKey(project));
  const entries = found?.entries.filter((e) => !e.archived) ?? [];
  if (!entries.length) return '';
  const blocks: string[] = [];
  let size = 0;
  for (const e of entries) {
    const lines = [`### ${e.title} (approved ${e.date})`];
    if (e.goals.length) lines.push('Goals:', ...e.goals.map((g) => `- ${g}`));
    if (e.decisions.length) lines.push('Decisions:', ...e.decisions.map((d) => `- ${d.title}${d.decision ? `: ${d.decision}` : ''}`));
    const block = lines.join('\n');
    if (size + block.length > maxChars && blocks.length) break;
    blocks.push(block.slice(0, maxChars));
    size += block.length;
  }
  return blocks.join('\n\n');
}
