import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ModelUsage, SessionUsage, UsageSource } from './source.ts';

/** `~/.claude/projects`, where Claude Code keeps one JSONL transcript per session. */
export const defaultTranscriptsDir = () => join(homedir(), '.claude', 'projects');

type Parsed = SessionUsage | null;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Reads the session's cwd (first record that has one) and its last `cost-state`
 * record, which holds the running total per model, already priced by Claude Code.
 * Only those two lines are parsed; the rest of a file can be tens of megabytes.
 */
export async function readTranscript(file: string, sessionId: string): Promise<Parsed> {
  let cwd = '';
  let state: Record<string, unknown> | null = null;
  const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.startsWith('{"type":"cost-state"')) {
      try { state = JSON.parse(line); } catch { /* a half-written last line */ }
    } else if (!cwd && line.includes('"cwd":"')) {
      try { cwd = String(JSON.parse(line).cwd ?? ''); } catch { /* skip */ }
    }
  }
  if (!state) return null;
  const models: Record<string, ModelUsage> = {};
  const raw = (state.modelUsage ?? {}) as Record<string, Record<string, unknown>>;
  for (const [model, u] of Object.entries(raw)) {
    models[model] = {
      inputTokens: num(u.inputTokens),
      outputTokens: num(u.outputTokens),
      cacheReadTokens: num(u.cacheReadInputTokens),
      cacheWriteTokens: num(u.cacheCreationInputTokens),
      cost: num(u.costUSD),
    };
  }
  return { sessionId, cwd, startedAt: num(state.startTime), cost: num(state.totalCostUSD), models };
}

/**
 * The sessions Claude Code recorded on this machine. Parsed files are cached by
 * path, size and modification time, so only new or changed sessions are read again.
 * Sub-agent transcripts are not read: the parent session's total already includes them.
 */
export class TranscriptUsageSource implements UsageSource {
  private cache = new Map<string, { key: string; value: Parsed }>();

  private dir: string;

  constructor(dir: string = defaultTranscriptsDir()) {
    this.dir = dir;
  }

  async sessions(since: number): Promise<{ sessions: SessionUsage[]; skipped: number }> {
    const sessions: SessionUsage[] = [];
    let skipped = 0;
    let folders: string[];
    try {
      folders = await readdir(this.dir);
    } catch {
      return { sessions, skipped }; // Claude Code never ran here
    }
    for (const folder of folders) {
      let files: string[];
      try { files = (await readdir(join(this.dir, folder))).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const path = join(this.dir, folder, f);
        const st = await stat(path).catch(() => null);
        if (!st) continue;
        const key = `${st.size}:${st.mtimeMs}`;
        let hit = this.cache.get(path);
        if (hit?.key !== key) {
          hit = { key, value: await readTranscript(path, f.slice(0, -'.jsonl'.length)).catch(() => null) };
          this.cache.set(path, hit);
        }
        if (!hit.value) skipped += 1;
        else if (hit.value.startedAt >= since) sessions.push(hit.value);
      }
    }
    return { sessions, skipped };
  }
}
