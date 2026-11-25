/** What one model consumed, in tokens and dollars. */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
}

/** One Claude Code session: where it ran, when it started and what each model consumed. */
export interface SessionUsage {
  sessionId: string;
  /** The folder the session ran in. */
  cwd: string;
  /** Epoch milliseconds. */
  startedAt: number;
  cost: number;
  models: Record<string, ModelUsage>;
}

/**
 * Where the sessions come from. The board only needs "every session since
 * this date", so the local transcripts or any other store can answer it.
 */
export interface UsageSource {
  /** Sessions started at or after `since` (epoch ms), plus how many files had no cost data. */
  sessions(since: number): Promise<{ sessions: SessionUsage[]; skipped: number }>;
}

export interface Totals extends ModelUsage {
  sessions: number;
}

export interface UsageReport {
  totals: Totals;
  byModel: Array<{ model: string } & Totals>;
  byProject: Array<{ project: string; path: string; models: Record<string, ModelUsage> } & Totals>;
  /** Oldest day first, as YYYY-MM-DD in local time. */
  byDay: Array<{ day: string; cost: number; sessions: number; models: Record<string, number> }>;
  topSessions: Array<{ sessionId: string; project: string; startedAt: number; cost: number }>;
  /** Files that had no cost data, so they are not in the numbers. */
  skipped: number;
}

const empty = (): ModelUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 });

function add(into: ModelUsage, from: ModelUsage): void {
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheReadTokens += from.cacheReadTokens;
  into.cacheWriteTokens += from.cacheWriteTokens;
  into.cost += from.cost;
}

/** The name the board shows: the folder, with every agent-pool worktree folded into one row. */
export function projectName(cwd: string): { name: string; path: string } {
  const worktrees = cwd.match(/^(.*\/agent-pool)\/worktrees(\/|$)/);
  if (worktrees) return { name: 'agent-pool (worktrees)', path: `${worktrees[1]}/worktrees` };
  if (cwd.includes('/scratch-workspaces/')) return { name: 'Claude scratch workspaces', path: cwd.split('/scratch-workspaces/')[0] + '/scratch-workspaces' };
  const parts = cwd.split('/').filter(Boolean);
  return { name: parts.at(-1) ?? (cwd || '(unknown)'), path: cwd };
}

function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Folds sessions into the numbers the tab shows. Pure: no files, no clock. */
export function buildReport(sessions: SessionUsage[], skipped = 0): UsageReport {
  const totals: Totals = { ...empty(), sessions: sessions.length };
  const byModel = new Map<string, Totals>();
  const byProject = new Map<string, UsageReport['byProject'][number]>();
  const byDay = new Map<string, UsageReport['byDay'][number]>();

  for (const s of sessions) {
    const { name, path } = projectName(s.cwd);
    let project = byProject.get(name);
    if (!project) byProject.set(name, (project = { project: name, path, models: {}, ...empty(), sessions: 0 }));
    project.sessions += 1;

    const day = localDay(s.startedAt);
    const d = byDay.get(day) ?? { day, cost: 0, sessions: 0, models: {} };
    d.cost += s.cost;
    d.sessions += 1;
    byDay.set(day, d);

    for (const [model, usage] of Object.entries(s.models)) {
      add(totals, usage);
      const m = byModel.get(model) ?? { model, ...empty(), sessions: 0 } as Totals & { model: string };
      add(m, usage);
      m.sessions += 1;
      byModel.set(model, m);
      add(project, usage);
      d.models[model] = (d.models[model] ?? 0) + usage.cost;
      add((project.models[model] ??= empty()), usage);
    }
  }

  const byCost = <T extends { cost: number }>(a: T, b: T) => b.cost - a.cost;
  return {
    totals,
    byModel: [...byModel.values()].map((m) => m as Totals & { model: string }).sort(byCost),
    byProject: [...byProject.values()].sort(byCost),
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    topSessions: [...sessions]
      .sort(byCost)
      .slice(0, 10)
      .map((s) => ({ sessionId: s.sessionId, project: projectName(s.cwd).name, startedAt: s.startedAt, cost: s.cost })),
    skipped,
  };
}
