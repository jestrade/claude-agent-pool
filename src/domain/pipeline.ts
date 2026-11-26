import { isEffort, isModelTier } from './models.ts';
import type { Role } from './roles.ts';
import type { Scheduler } from './scheduler.ts';
import { deliverableOf } from './deliverables/index.ts';
import type { DevPart, Step, Task, Verdict } from './types.ts';

/**
 * The steps of a code task (the other kinds are in deliverables.ts):
 *
 *   triage → spec → research → tech_design   ┐
 *                            → visual_design ┴→ dev → tests    ┐
 *                                                   → review   ├→ docs → integration
 *                                                   → security ┘
 *
 * Optional steps are skipped when the Prioritizer says they are not needed.
 * tests, review and security run in parallel; if any of them rejects, dev is
 * redone with their feedback and they run again, up to `maxRounds` rounds.
 *
 * If the Architect splits the work into parts that touch different files, each
 * part is done by a Developer in parallel in its own copy of the repository,
 * and the dev step integrates them (and, in later rounds, fixes what is reported).
 *
 * The integration step commits on the task branch and always waits for the
 * user's approval; the branch is pushed and the pull request opened only then.
 */
/** Optional steps that run unless the Prioritizer says they are not needed. */
const ON_BY_DEFAULT = new Set(['tech_design', 'visual_design', 'process', 'metrics']);
/** Optional steps that run only when the Prioritizer asks for them. */
const OFF_BY_DEFAULT = new Set(['research', 'security', 'docs']);
const CHECKS = ['tests', 'review', 'security'];
const MAX_PARTS = 4;

export interface PipelineOptions {
  /** Steps that wait for the user's approval when they finish (e.g. ['spec']). */
  gates?: string[];
  /** Maximum rework rounds of the development. */
  maxRounds?: number;
}

export const stepId = (taskId: string, key: string) => `${taskId}:${key}`;

export function buildSteps(task: Task, roles: Map<string, Role>, opts: PipelineOptions = {}): Step[] {
  const deliverable = deliverableOf(task);
  return deliverable.plan.map(({ key, role: roleName, dependsOn }) => {
    const role = roles.get(roleName);
    if (!role) throw new Error(`Missing role: ${roleName}`);
    const skipped = key === 'integration' && deliverable.skipsIntegration(task);
    return {
      id: stepId(task.id, key),
      taskId: task.id,
      key,
      role: roleName,
      title: role.title,
      dependsOn: dependsOn.map((d) => stepId(task.id, d)),
      status: skipped ? 'skipped' : 'waiting',
      model: role.model,
      initialModel: role.model,
      effort: role.effort,
      modelReason: skipped ? 'skipped: nothing to integrate' : `${role.model}: the role's default`,
      round: 0,
      attempt: 0,
      gate: key === 'integration' || (opts.gates?.includes(key) ?? false),
      feedback: [],
      output: '',
      verdict: null,
      error: null,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      lastActivity: '',
      startedAt: null,
      finishedAt: null,
    };
  });
}

/** Extracts the JSON from the Prioritizer's answer (a ```json block or the first object). */
export function parseTriage(output: string): any | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(output);
  const raw = fenced ? fenced[1]! : output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1);
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Reads the last `VERDICT: …` line. Without a clear verdict it counts as rejected. */
export function parseVerdict(output: string): Verdict {
  const all = [...output.matchAll(/VERDICT:\s*\**\s*(APPROVED|REJECTED)/gi)];
  return all.at(-1)?.[1]?.toUpperCase() === 'APPROVED' ? 'approved' : 'rejected';
}

/** The Integrator's answer: a `TITLE:` line, then the pull request body. */
export function parsePullRequest(output: string, fallbackTitle: string): { title: string; body: string } {
  const lines = output.trim().split('\n');
  const i = lines.findIndex((l) => /^\s*`?TITLE:/i.test(l));
  if (i < 0) return { title: fallbackTitle, body: output.trim() };
  const title = lines[i]!.replace(/^\s*`?TITLE:\s*/i, '').replace(/`\s*$/, '').trim() || fallbackTitle;
  return { title, body: lines.slice(i + 1).join('\n').trim() };
}

/** Applies the Prioritizer's decision: priority, model and effort per step, and skipped steps. */
export function applyTriage(triage: any, task: Task, scheduler: Scheduler): void {
  const p = Number(triage?.priority);
  if (Number.isInteger(p) && p >= 1 && p <= 5) task.priority = p;
  const plan: Record<string, any> = triage?.steps && typeof triage.steps === 'object' ? triage.steps : {};

  // Assign every model first and skip steps afterwards: skipping unblocks the
  // next steps, which must start with their final model.
  const toSkip: Step[] = [];
  for (const step of scheduler.stepsOf(task.id)) {
    if (step.key === 'triage' || step.status !== 'waiting') continue;
    const cfg = plan[step.key];
    const off = (OFF_BY_DEFAULT.has(step.key) && cfg?.needed !== true)
      || (ON_BY_DEFAULT.has(step.key) && cfg?.needed === false);
    if (off) {
      step.modelReason = `skipped: ${cfg?.reason ?? 'not needed for this task'}`;
      toSkip.push(step);
      continue;
    }
    if (!cfg || typeof cfg !== 'object') continue;
    if (isModelTier(cfg.model)) {
      step.model = cfg.model;
      step.initialModel = cfg.model;
      step.modelReason = `${cfg.model}: ${cfg.reason ?? 'chosen by the Prioritizer'}`;
    }
    if (isEffort(cfg.effort)) step.effort = cfg.effort;
  }
  if (toSkip.length) scheduler.skip(...toSkip.map((s) => s.id));
}

/**
 * Reads the split into parts from the technical design (a ```parts block). It
 * is accepted only with 2 to 4 parts, each with files, and no file repeated.
 */
export function parseParts(output: string): DevPart[] | null {
  const m = /```parts\s*([\s\S]*?)```/.exec(output);
  if (!m) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]!);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_PARTS) return null;
  const seen = new Set<string>();
  const parts: DevPart[] = [];
  for (const p of raw) {
    const files = Array.isArray(p?.files)
      ? p.files.filter((f: unknown): f is string => typeof f === 'string' && f.trim() !== '')
      : [];
    if (typeof p?.title !== 'string' || files.length === 0) return null;
    for (const f of files) {
      const norm = f.trim().replace(/^\.\//, '');
      if (seen.has(norm)) return null;
      seen.add(norm);
    }
    parts.push({ title: p.title.trim(), description: String(p.description ?? '').trim(), files });
  }
  return parts;
}

/** Replaces the single development step with parallel parts, which the dev step then integrates. */
export function splitDevelopment(task: Task, parts: DevPart[], scheduler: Scheduler): void {
  const dev = scheduler.steps.get(stepId(task.id, 'dev'));
  if (!dev || dev.status !== 'waiting' || dev.parts?.length) return;
  const partSteps: Step[] = parts.map((part, i) => ({
    ...structuredClone(dev),
    id: stepId(task.id, `dev_${i + 1}`),
    key: `dev_${i + 1}`,
    title: `${dev.title} · part ${i + 1}`,
    part,
    parts: undefined,
    gate: false,
    modelReason: `${dev.modelReason} · part: ${part.title}`,
  }));
  dev.parts = partSteps.map((p) => p.id);
  dev.dependsOn = dev.parts;
  dev.modelReason = `integrates ${parts.length} parallel parts; if fixes are needed: ${dev.modelReason}`;
  scheduler.addSteps(partSteps);
  scheduler.emit('step', dev);
}

/** Records the verdict of the checks from their reports. */
export function annotateStep(step: Step): void {
  if (CHECKS.includes(step.key)) step.verdict = parseVerdict(step.output);
}

function checksOf(task: Task, scheduler: Scheduler): Step[] {
  return CHECKS.map((k) => scheduler.steps.get(stepId(task.id, k))).filter(
    (c): c is Step => !!c && c.status !== 'skipped',
  );
}

function checksFeedback(rejected: Step[]): string {
  return rejected.map((c) => `### Feedback from ${c.title}\n\n${c.output}`).join('\n\n');
}

/** The flow's logic, run by the scheduler each time a step finishes successfully. */
export function makeStepHook(opts: PipelineOptions = {}) {
  const maxRounds = opts.maxRounds ?? 2;

  return (step: Step, scheduler: Scheduler): void => {
    const task = scheduler.tasks.get(step.taskId)!;

    if (step.key === 'triage') {
      // An answer that is not valid JSON keeps each role's defaults (and the default skips).
      applyTriage(parseTriage(step.output) ?? {}, task, scheduler);
      return;
    }

    if (step.key === 'tech_design') {
      const parts = task.branch ? parseParts(step.output) : null;
      if (parts) splitDevelopment(task, parts, scheduler);
      return;
    }

    if (!CHECKS.includes(step.key)) return;

    // The checks run in parallel: decide once all of them have finished.
    const checks = checksOf(task, scheduler);
    if (checks.some((c) => c.status !== 'done')) return;
    const rejected = checks.filter((c) => c.verdict === 'rejected');
    if (rejected.length === 0) return;

    const dev = scheduler.steps.get(stepId(task.id, 'dev'))!;
    const allowed = task.roundsAllowed ?? maxRounds;
    if (dev.round >= allowed) {
      scheduler.failTask(
        task.id,
        `Rejected after ${allowed} rework rounds by: ${rejected.map((c) => c.title).join(' and ')}`,
      );
      return;
    }
    scheduler.rework(dev.id, checksFeedback(rejected), checks.map((c) => c.id));
  };
}

/**
 * Replaces the specification of a failed task. The steps that run from now on
 * (the development after a Reprocess or Resume) read the new text; what was
 * derived from the old one (research, technical design) is not redone.
 */
export function updateSpec(taskId: string, scheduler: Scheduler, spec: string): void {
  const task = scheduler.tasks.get(taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  if (task.status !== 'failed') throw new Error('Only the specification of a failed task can be changed');
  const step = scheduler.steps.get(stepId(taskId, 'spec'));
  if (!step || step.status !== 'done') throw new Error('The task has no finished specification to change');
  const text = spec.trim();
  if (!text) throw new Error('The new specification is empty');
  scheduler.amendOutput(step.id, text);
}

/**
 * Resumes a cancelled, failed or interrupted task. If it failed because the
 * rework rounds ran out, the development is granted one more round.
 */
export function resumeTask(taskId: string, scheduler: Scheduler, maxRounds = 2): void {
  const task = scheduler.tasks.get(taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  const reset = scheduler.reactivate(taskId);
  const rejected = rejectedChecks(task, scheduler);
  if (reset === 0 && rejected.length > 0) {
    sendBackToDev(task, rejected, scheduler, maxRounds);
    return;
  }
  scheduler.tick();
}

function rejectedChecks(task: Task, scheduler: Scheduler): Step[] {
  return checksOf(task, scheduler).filter((c) => c.status === 'done' && c.verdict === 'rejected');
}

/** Redoes the development with the reports of the checks that rejected it, granting it one more round. */
function sendBackToDev(task: Task, rejected: Step[], scheduler: Scheduler, maxRounds: number): Step {
  const dev = scheduler.steps.get(stepId(task.id, 'dev'))!;
  grantRound(task, dev, maxRounds);
  scheduler.rework(dev.id, checksFeedback(rejected), checksOf(task, scheduler).map((c) => c.id));
  return dev;
}

/** Makes sure the development has a rework round left, so a reprocess is not cut short by the cap. */
function grantRound(task: Task, dev: Step, maxRounds: number): void {
  task.roundsAllowed = Math.max(task.roundsAllowed ?? maxRounds, dev.round) + 1;
}

/**
 * Reprocesses a failed task from the comments it left, and says who gets it
 * back (returns those steps):
 *  - the step that crashed goes back to itself, told what went wrong;
 *  - when checks (review, tests, security) rejected the work, the Developer
 *    gets it back with their reports, and the checks run again afterwards.
 * Finished work is kept. Without a crashed step or a rejection there is nothing
 * to learn from: the task is left as it was.
 */
export function reprocessTask(taskId: string, scheduler: Scheduler, maxRounds = 2): Step[] {
  const task = scheduler.tasks.get(taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  if (task.status !== 'failed') throw new Error('Only a failed task can be reprocessed');

  // The task error names the step that failed; the others that show as failed were only stopped with it.
  const crashed = scheduler.stepsOf(taskId)
    .filter((s) => s.status === 'failed' && task.error?.startsWith(`${s.title} failed:`))
    .map((step) => ({ step, comment: step.error ?? 'no details' }));
  const rejected = rejectedChecks(task, scheduler);
  if (crashed.length === 0 && rejected.length === 0) {
    throw new Error('Nothing to reprocess: the task left no failed step or rejection comments. Try Resume.');
  }

  scheduler.reactivate(taskId); // clears the steps' errors: the comments were read above
  if (crashed.length === 0) return [sendBackToDev(task, rejected, scheduler, maxRounds)];
  for (const { step, comment } of crashed) {
    if (step.key === 'dev') grantRound(task, step, maxRounds);
    scheduler.rework(step.id, `The previous attempt failed: ${comment}`);
  }
  return crashed.map((c) => c.step);
}

/** The input for a step's agent: the task plus what earlier steps produced. */
export function buildPrompt(step: Step, task: Task, scheduler: Scheduler, history = '', knowledge = '', plan = ''): string {
  const out = (key: string): string => {
    const s = scheduler.steps.get(stepId(task.id, key));
    return s && s.status !== 'skipped' ? s.output.trim() : '';
  };
  const section = (title: string, body: string) => (body ? `\n\n## ${title}\n\n${body}` : '');
  return deliverableOf(task).prompt({ step, task, out, section, history, knowledge, plan });
}
