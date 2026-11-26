import type { Step, Task, TaskKind, TaskStatus } from '../domain/types.ts';
import type { ProjectSummary } from '../infrastructure/knowledge.ts';

/** The period to report on, as inclusive local days (YYYY-MM-DD). Either end may be open. */
export interface Period {
  from?: string;
  to?: string;
}

export interface TelemetryInput {
  tasks: Task[];
  steps: Step[];
  /** The knowledge base, to count the approved documents. */
  projects: ProjectSummary[];
}

export interface FailureReason {
  reason: string;
  count: number;
  /** Roles whose steps failed with this reason. */
  roles: string[];
  example: string;
}

export interface TelemetryReport {
  period: { from: string | null; to: string | null };
  totals: {
    tasks: number;
    byStatus: Record<TaskStatus, number>;
    /** Share of the period's tasks, 0 to 1. */
    completedRate: number;
    failedRate: number;
    /** Of the tasks that already ended (done, failed, cancelled or interrupted). */
    successRate: number;
    reworkRounds: number;
    costUsd: number;
    avgCostUsd: number;
    /** Milliseconds from creation to the last step, over finished tasks. */
    avgDurationMs: number;
    workMs: number;
  };
  byKind: Array<{ kind: TaskKind; tasks: number; done: number; failed: number }>;
  byRole: Array<{ role: string; steps: number; failed: number; workMs: number; costUsd: number }>;
  failureReasons: FailureReason[];
  /** Oldest first; days with no activity are left out. */
  byDay: Array<{ day: string; created: number; done: number; failed: number }>;
  /** Minutes of agent work: `grid[weekday][hour]`, weekday 0 = Monday. */
  occupancy: { grid: number[][]; busiestDay: number | null; busiestHour: number | null; byWeekday: number[]; byHour: number[] };
  deliverables: {
    pullRequests: number;
    dashboards: number;
    documents: number;
    /** Approved documents in the knowledge base created in the period, by project. */
    knowledge: Array<{ project: string; documents: number; archived: number }>;
    knowledgeTotal: number;
  };
  insights: string[];
}

const HOUR_MS = 3_600_000;
const STATUSES: TaskStatus[] = ['active', 'done', 'failed', 'cancelled', 'interrupted'];
const KINDS: TaskKind[] = ['code', 'dashboard', 'advisory', 'plan'];

function p2(n: number): string {
  return String(n).padStart(2, '0');
}

export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** The start of a local day, or null when the text is not a real YYYY-MM-DD date. */
export function dayStart(day: string | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? '');
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(y, mo - 1, d);
  return at.getMonth() === mo - 1 && at.getDate() === d ? at.getTime() : null;
}

/** Turns an error into a short phrase that identical failures share: numbers, ids and paths vary, the cause does not. */
export function normalizeReason(error: string): string {
  const first = error.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const text = first
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(?:\/[\w.@-]+){2,}/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<id>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 110 ? `${text.slice(0, 107)}…` : text || 'Unknown error';
}

const isEnded = (t: Task) => t.status !== 'active';

/** Folds tasks, steps and documents into the numbers the Telemetry tab shows. Pure: no files, no clock. */
export function buildTelemetry(input: TelemetryInput, period: Period = {}): TelemetryReport {
  const start = dayStart(period.from);
  const endDay = dayStart(period.to);
  const end = endDay === null ? null : new Date(new Date(endDay).setDate(new Date(endDay).getDate() + 1)).getTime(); // exclusive
  const inRange = (ms: number) => (start === null || ms >= start) && (end === null || ms < end);

  const tasks = input.tasks.filter((t) => inRange(t.createdAt));
  const ids = new Set(tasks.map((t) => t.id));
  const steps = input.steps.filter((s) => ids.has(s.taskId));
  const byTask = new Map<string, Step[]>();
  for (const s of steps) (byTask.get(s.taskId) ?? byTask.set(s.taskId, []).get(s.taskId)!).push(s);

  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
  for (const t of tasks) byStatus[t.status] += 1;
  const ended = tasks.filter(isEnded).length;
  const rate = (n: number, whole: number) => (whole > 0 ? n / whole : 0);

  // How long finished tasks took: from creation to the last step that ended.
  const durations: number[] = [];
  for (const t of tasks) {
    if (t.status !== 'done') continue;
    const last = Math.max(0, ...(byTask.get(t.id) ?? []).map((s) => s.finishedAt ?? 0));
    if (last > t.createdAt) durations.push(last - t.createdAt);
  }

  const costUsd = steps.reduce((n, s) => n + s.costUsd, 0);

  const kinds = KINDS.map((kind) => {
    const own = tasks.filter((t) => (t.kind ?? 'code') === kind);
    return { kind, tasks: own.length, done: own.filter((t) => t.status === 'done').length, failed: own.filter((t) => t.status === 'failed').length };
  }).filter((k) => k.tasks > 0);

  const roles = new Map<string, TelemetryReport['byRole'][number]>();
  for (const s of steps) {
    if (s.status === 'skipped' || s.status === 'waiting') continue;
    const r = roles.get(s.role) ?? { role: s.role, steps: 0, failed: 0, workMs: 0, costUsd: 0 };
    r.steps += 1;
    if (s.status === 'failed') r.failed += 1;
    if (s.startedAt && s.finishedAt && s.finishedAt > s.startedAt) r.workMs += s.finishedAt - s.startedAt;
    r.costUsd += s.costUsd;
    roles.set(s.role, r);
  }

  // Failure reasons: every failed step's error, and the task's own error when no step explains it.
  const reasons = new Map<string, { count: number; roles: Set<string>; example: string }>();
  const note = (error: string, role: string) => {
    const key = normalizeReason(error);
    const r = reasons.get(key) ?? { count: 0, roles: new Set<string>(), example: error.trim().slice(0, 400) };
    r.count += 1;
    r.roles.add(role);
    reasons.set(key, r);
  };
  for (const t of tasks) {
    const failedSteps = (byTask.get(t.id) ?? []).filter((s) => s.status === 'failed' && s.error);
    for (const s of failedSteps) note(s.error!, s.role);
    if (t.status === 'failed' && t.error && !failedSteps.length) note(t.error, 'task');
  }
  const failureReasons: FailureReason[] = [...reasons.entries()]
    .map(([reason, r]) => ({ reason, count: r.count, roles: [...r.roles].sort(), example: r.example }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, 8);

  const days = new Map<string, TelemetryReport['byDay'][number]>();
  const dayOf = (ms: number) => days.get(localDay(ms)) ?? days.set(localDay(ms), { day: localDay(ms), created: 0, done: 0, failed: 0 }).get(localDay(ms))!;
  for (const t of tasks) {
    dayOf(t.createdAt).created += 1;
    const last = Math.max(t.createdAt, ...(byTask.get(t.id) ?? []).map((s) => s.finishedAt ?? 0));
    if (t.status === 'done') dayOf(last).done += 1;
    if (t.status === 'failed') dayOf(last).failed += 1;
  }

  // Occupancy: split each step's working time over the hours it spans, in local time.
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  let workMs = 0;
  for (const s of steps) {
    if (!s.startedAt || !s.finishedAt || s.finishedAt <= s.startedAt) continue;
    workMs += s.finishedAt - s.startedAt;
    for (let at = s.startedAt; at < s.finishedAt; ) {
      const d = new Date(at);
      const next = Math.min(s.finishedAt, new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1).getTime());
      grid[(d.getDay() + 6) % 7]![d.getHours()]! += (next - at) / 60_000;
      at = Math.max(next, at + 1);
    }
  }
  const byWeekday = grid.map((row) => row.reduce((n, v) => n + v, 0));
  const byHour = Array.from({ length: 24 }, (_, h) => grid.reduce((n, row) => n + row[h]!, 0));
  const peak = (xs: number[]) => (Math.max(...xs) > 0 ? xs.indexOf(Math.max(...xs)) : null);

  const knowledge = input.projects
    .map((p) => {
      const own = p.entries.filter((e) => (e.date ? inRange(dayStart(e.date) ?? NaN) : start === null && end === null));
      return { project: p.name, documents: own.length, archived: own.filter((e) => e.archived).length };
    })
    .filter((p) => p.documents > 0)
    .sort((a, b) => b.documents - a.documents);

  const report: TelemetryReport = {
    period: { from: period.from ?? null, to: period.to ?? null },
    totals: {
      tasks: tasks.length,
      byStatus,
      completedRate: rate(byStatus.done, tasks.length),
      failedRate: rate(byStatus.failed, tasks.length),
      successRate: rate(byStatus.done, ended),
      reworkRounds: steps.reduce((n, s) => n + s.round, 0),
      costUsd,
      avgCostUsd: rate(costUsd, tasks.length),
      avgDurationMs: durations.length ? durations.reduce((n, d) => n + d, 0) / durations.length : 0,
      workMs,
    },
    byKind: kinds,
    byRole: [...roles.values()].sort((a, b) => b.workMs - a.workMs),
    failureReasons,
    byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    occupancy: { grid, busiestDay: peak(byWeekday), busiestHour: peak(byHour), byWeekday, byHour },
    deliverables: {
      pullRequests: tasks.filter((t) => t.prUrl).length,
      dashboards: tasks.filter((t) => t.artifactUrl).length,
      documents: tasks.filter((t) => t.knowledgeEntry || t.documentPath).length,
      knowledge,
      knowledgeTotal: knowledge.reduce((n, p) => n + p.documents, 0),
    },
    insights: [],
  };
  report.insights = insightsOf(report);
  return report;
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const pct = (n: number) => `${Math.round(n * 100)}%`;
const hourLabel = (h: number) => `${p2(h)}:00–${p2((h + 1) % 24)}:00`;

/** Plain-language readings of the numbers. Each rule fires only when the data supports it. */
function insightsOf(r: TelemetryReport): string[] {
  const out: string[] = [];
  const t = r.totals;
  if (!t.tasks) return out;
  const ended = t.byStatus.done + t.byStatus.failed + t.byStatus.cancelled + t.byStatus.interrupted;

  if (ended >= 5 && t.successRate >= 0.9) out.push(`Reliable period: ${pct(t.successRate)} of the finished tasks were completed.`);
  if (ended >= 5 && t.failedRate >= 0.25) out.push(`${pct(t.failedRate)} of the tasks failed, which is a lot. Start with the most common failure reason below.`);

  const top = r.failureReasons[0];
  const failures = r.failureReasons.reduce((n, f) => n + f.count, 0);
  if (top && failures >= 3 && top.count / failures >= 0.4) {
    out.push(`“${top.reason}” explains ${pct(top.count / failures)} of the recorded failures; fixing it removes the largest share.`);
  }

  const weak = r.byRole.filter((x) => x.steps >= 5 && x.failed / x.steps >= 0.25).sort((a, b) => b.failed / b.steps - a.failed / a.steps)[0];
  if (weak) out.push(`The ${weak.role} role fails ${pct(weak.failed / weak.steps)} of its steps (${weak.failed} of ${weak.steps}).`);

  if (r.occupancy.busiestDay !== null && r.occupancy.busiestHour !== null && t.workMs > 0) {
    const share = r.occupancy.byWeekday[r.occupancy.busiestDay]! / (t.workMs / 60_000);
    out.push(`Agents are busiest on ${WEEKDAYS[r.occupancy.busiestDay]} (${pct(share)} of the work), around ${hourLabel(r.occupancy.busiestHour)}.`);
  }

  if (t.reworkRounds > 0 && t.tasks > 0 && t.reworkRounds / t.tasks >= 1) {
    out.push(`Steps needed ${t.reworkRounds} rework rounds for ${t.tasks} tasks, about ${(t.reworkRounds / t.tasks).toFixed(1)} per task. Clearer task descriptions usually cut this.`);
  }

  const costliest = [...r.byRole].sort((a, b) => b.costUsd - a.costUsd)[0];
  if (costliest && t.costUsd > 0 && costliest.costUsd / t.costUsd >= 0.4) {
    out.push(`The ${costliest.role} role accounts for ${pct(costliest.costUsd / t.costUsd)} of the spend.`);
  }

  if (t.byStatus.interrupted > 0) out.push(`${t.byStatus.interrupted} task${t.byStatus.interrupted === 1 ? ' was' : 's were'} interrupted when the server stopped; they can be resumed.`);
  return out;
}
