import { isEffort, isModelTier } from './models.ts';
import type { Role } from './roles.ts';
import type { Scheduler } from './scheduler.ts';
import type { DevPart, Step, Task, TaskKind, Verdict } from './types.ts';

/**
 * The steps of a task:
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
 *
 * A dashboard task has its own, shorter flow that reuses the same step keys, so the
 * rework rounds, approvals and board work unchanged:
 *
 *   triage → spec → research → dev (Dashboard Builder) → review → integration (Publisher)
 *
 * Its integration step prepares the publication and waits for the user's approval;
 * the page is published as a Claude artifact only then.
 */
interface PlanStep {
  key: string;
  role: string;
  dependsOn: string[];
}

const CODE_PLAN: PlanStep[] = [
  { key: 'triage', role: 'prioritizer', dependsOn: [] },
  { key: 'spec', role: 'analyst', dependsOn: ['triage'] },
  { key: 'research', role: 'researcher', dependsOn: ['spec'] },
  { key: 'tech_design', role: 'architect', dependsOn: ['research'] },
  { key: 'visual_design', role: 'designer', dependsOn: ['research'] },
  { key: 'dev', role: 'developer', dependsOn: ['tech_design', 'visual_design'] },
  { key: 'tests', role: 'tester', dependsOn: ['dev'] },
  { key: 'review', role: 'reviewer', dependsOn: ['dev'] },
  { key: 'security', role: 'security', dependsOn: ['dev'] },
  { key: 'docs', role: 'documenter', dependsOn: ['tests', 'review', 'security'] },
  { key: 'integration', role: 'integrator', dependsOn: ['docs'] },
];

const DASHBOARD_PLAN: PlanStep[] = [
  { key: 'triage', role: 'prioritizer', dependsOn: [] },
  { key: 'spec', role: 'analyst', dependsOn: ['triage'] },
  { key: 'research', role: 'researcher', dependsOn: ['spec'] },
  { key: 'dev', role: 'dashboard', dependsOn: ['research'] },
  { key: 'review', role: 'reviewer', dependsOn: ['dev'] },
  { key: 'integration', role: 'publisher', dependsOn: ['review'] },
];

/** The steps of each kind of task. */
const PLANS: Record<TaskKind, PlanStep[]> = { code: CODE_PLAN, dashboard: DASHBOARD_PLAN };

/** Optional steps that run unless the Prioritizer says they are not needed. */
const ON_BY_DEFAULT = new Set(['tech_design', 'visual_design']);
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
  return PLANS[task.kind ?? 'code'].map(({ key, role: roleName, dependsOn }) => {
    const role = roles.get(roleName);
    if (!role) throw new Error(`Missing role: ${roleName}`);
    // Without a branch of its own (working in place) there is nothing to integrate.
    const skipped = key === 'integration' && task.kind !== 'dashboard' && !task.branch;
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
      modelReason: skipped ? 'skipped: the task works in place, without a branch' : `${role.model}: the role's default`,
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
 * Resumes a cancelled, failed or interrupted task. If it failed because the
 * rework rounds ran out, the development is granted one more round.
 */
export function resumeTask(taskId: string, scheduler: Scheduler, maxRounds = 2): void {
  const task = scheduler.tasks.get(taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  const reset = scheduler.reactivate(taskId);
  const checks = checksOf(task, scheduler);
  const rejected = checks.filter((c) => c.status === 'done' && c.verdict === 'rejected');
  if (reset === 0 && rejected.length > 0) {
    const dev = scheduler.steps.get(stepId(task.id, 'dev'))!;
    task.roundsAllowed = Math.max(task.roundsAllowed ?? maxRounds, dev.round) + 1;
    scheduler.rework(dev.id, checksFeedback(rejected), checks.map((c) => c.id));
    return;
  }
  scheduler.tick();
}

/** The input for a step's agent: the task plus what earlier steps produced. */
export function buildPrompt(step: Step, task: Task, scheduler: Scheduler, history = ''): string {
  const out = (key: string): string => {
    const s = scheduler.steps.get(stepId(task.id, key));
    return s && s.status !== 'skipped' ? s.output.trim() : '';
  };
  const section = (title: string, body: string) => (body ? `\n\n## ${title}\n\n${body}` : '');

  let prompt = `## Task\n\n${task.prompt}\n\nRepository: your current directory (${step.workdir ?? task.workdir}).`;
  const spec = section('Specification', out('spec'));
  const research = section('Research brief', out('research'));
  const tech = section('Technical design', out('tech_design'));
  const visual = section('Visual design', out('visual_design'));
  const devSummary = section('Developer summary', out('dev'));

  if (step.part) {
    const { title, description, files } = step.part;
    prompt += spec + research + tech + visual;
    prompt += section(
      `Your part: ${title}`,
      `${description}\n\nYour files:\n${files.map((f) => `- ${f}`).join('\n')}\n\n` +
        'Other developers are doing the rest in parallel, in other copies of the repository. ' +
        'Only modify or create these files; do not touch the others even if you see something missing.',
    );
    return prompt;
  }

  if (task.kind === 'dashboard') return dashboardPrompt(step, task, prompt, out, section, history);

  switch (step.key) {
    case 'triage':
      prompt += section('History of results from earlier tasks', history);
      break;
    case 'research':
      prompt += spec;
      break;
    case 'tech_design':
    case 'visual_design':
      prompt += spec + research;
      break;
    case 'dev':
      prompt += spec + research + tech + visual;
      break;
    case 'tests':
    case 'security':
    case 'docs':
      prompt += spec + devSummary;
      break;
    case 'review':
      prompt += spec + tech + devSummary;
      break;
    case 'integration':
      prompt += spec + devSummary + section('Test report', out('tests')) + section('Documentation changes', out('docs'));
      break;
  }
  if (step.feedback.length) {
    const previous =
      step.key === 'dev'
        ? 'Your earlier changes are still in the directory.'
        : step.key === 'integration'
          ? 'Your earlier commit is on the branch; amend it or add to it as needed.'
          : `Your previous version:\n\n${step.output.trim()}`;
    prompt += section(
      `Requested changes (round ${step.round})`,
      `${previous}\n\nFix the following:\n\n${step.feedback.at(-1)}`,
    );
  }
  return prompt;
}

const sourcesNote = (task: Task) =>
  task.sources?.length
    ? `The data sources are in the \`sources/\` folder of your current directory:\n${task.sources.map((f) => `- ${f}`).join('\n')}`
    : 'The user supplied no files; use the links and data given in the task itself.';

/** The input of a dashboard task's steps. */
function dashboardPrompt(
  step: Step,
  task: Task,
  base: string,
  out: (key: string) => string,
  section: (title: string, body: string) => string,
  history: string,
): string {
  let prompt = base.replace(/\n\nRepository: .*$/, `\n\nYour current directory is the task folder (${step.workdir ?? task.workdir}).`);
  prompt += section('Data sources', sourcesNote(task));
  const spec = section('Specification', out('spec'));
  const research = section('Research brief', out('research'));
  const builder = section('Dashboard Builder report', out('dev'));
  switch (step.key) {
    case 'triage':
      prompt += section(
        'Kind of task',
        'This is a DASHBOARD task: the team builds one HTML page from data sources and publishes it as a Claude artifact. ' +
          'Its steps are spec, research, dev (the Dashboard Builder), review and integration (the Publisher). ' +
          'Plan only those steps; ignore tech_design, visual_design, tests, security and docs. ' +
          'Turn research on only if the task refers to web pages or information that is not in the files.',
      );
      prompt += section('History of results from earlier tasks', history);
      break;
    case 'research':
      prompt += spec;
      break;
    case 'dev':
      prompt += spec + research;
      break;
    case 'review':
      prompt += spec + builder + section(
        'What to check',
        'This is a dashboard, not a code change. Open `dashboard.html` and the files in `sources/`. Check that: ' +
          'the key figures match the sources (recompute at least three yourself); nothing is invented; every chart and ' +
          'figure has a unit and a period; the page answers the questions in the specification; and the page rules of the ' +
          'Dashboard Builder hold (title of two to four words, color tokens on `:root` with a dark-mode variant, explicit body ' +
          'background, external scripts only from the allowed CDNs with exact versions, phone-width layout). ' +
          'Finish with `VERDICT: APPROVED` or `VERDICT: REJECTED` and, if rejected, the exact changes needed.',
      );
      break;
    case 'integration':
      prompt += spec + builder + section('Review notes', out('review'));
      break;
  }
  if (step.feedback.length) {
    const previous =
      step.key === 'dev'
        ? 'Your earlier page is still in the directory as `dashboard.html`.'
        : `Your previous version:\n\n${step.output.trim()}`;
    prompt += section(`Requested changes (round ${step.round})`, `${previous}\n\nFix the following:\n\n${step.feedback.at(-1)}`);
  }
  return prompt;
}
