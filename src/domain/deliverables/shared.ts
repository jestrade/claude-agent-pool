import type { Step, Task } from '../types.ts';

/**
 * What a task delivers decides its steps and what its steps are told. Each kind
 * of task is one entry of DELIVERABLES: the shared machinery (scheduler,
 * approvals, rework rounds, board) never asks "which kind is this?", it asks
 * the task's deliverable.
 *
 * Every kind reuses the same step keys where the meaning matches (`dev` is the
 * step that produces the work, `review` checks it, `integration` is the last
 * step and always waits for the user), so the rework rounds and the board work
 * the same for all of them.
 */
export interface PlanStep {
  key: string;
  role: string;
  dependsOn: string[];
}

export interface PromptInput {
  step: Step;
  task: Task;
  /** What another step of the task produced ('' when it has not or was skipped). */
  out(key: string): string;
  /** A titled section, or nothing when the body is empty. */
  section(title: string, body: string): string;
  /** Results of earlier tasks, for the Prioritizer. */
  history: string;
  /** Goals and decisions of earlier approved documents of the same project (reference data, may be empty). */
  knowledge: string;
  /** Code tasks that execute an approved plan: the text of that plan (reference data, may be empty). */
  plan: string;
}

export interface Deliverable {
  plan: PlanStep[];
  /** The last step has nothing to do for this task (a code task that works in place has no branch to integrate). */
  skipsIntegration(task: Task): boolean;
  /** The input of a step's agent: the task plus what earlier steps produced, with the requested changes if any. */
  prompt(input: PromptInput): string;
}

export const sourcesNote = (task: Task) =>
  task.sources?.length
    ? `The data sources are in the \`sources/\` folder of your current directory:\n${task.sources.map((f) => `- ${f}`).join('\n')}`
    : 'The user supplied no files; use the links and information given in the task itself.';

/** Adds the changes requested by a rejection or by the user, after saying what is still in place. */
export function withFeedback({ step, section }: PromptInput, prompt: string, previousFor: (step: Step) => string): string {
  if (!step.feedback.length) return prompt;
  return prompt + section(
    `Requested changes (round ${step.round})`,
    `${previousFor(step)}\n\nFix the following:\n\n${step.feedback.at(-1)}`,
  );
}

export const previousVersion = (step: Step) => `Your previous version:\n\n${step.output.trim()}`;

