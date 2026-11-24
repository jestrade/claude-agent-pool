import { buildPrompt } from '../../domain/pipeline.ts';
import type { Scheduler } from '../../domain/scheduler.ts';
import type { RunContext, Step, StepResult, Task } from '../../domain/types.ts';
import { dropPartWorktree, integrateParts } from '../../infrastructure/workspace.ts';

/** Runs an agent for a step in a directory with the given prompt. */
export type Launch = (step: Step, task: Task, ctx: RunContext, prompt: string, cwd: string) => Promise<StepResult>;

/** First round of a split development: brings the parts together in the task's copy. */
export async function integrateStepParts(
  step: Step,
  task: Task,
  ctx: RunContext,
  scheduler: Scheduler,
  launch: Launch,
): Promise<StepResult> {
  const parts = step.parts!.map((id) => scheduler.steps.get(id)!);
  ctx.onActivity(`Integrating ${parts.length} parts`);
  const result = integrateParts(
    task.workdir,
    parts.map((p) => ({ key: p.key, workdir: p.workdir! })),
  );
  const summary = parts
    .map((p) => `### ${p.title}: ${p.part?.title ?? ''}\n\n${p.output.trim()}`)
    .join('\n\n');

  let output = `Integrated ${result.applied.length} of ${parts.length} parts in ${task.workdir}.` +
    (result.empty.length ? ` No changes: ${result.empty.join(', ')}.` : '') +
    `\n\n${summary}`;
  let cost = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  if (result.conflicts.length) {
    ctx.onActivity(`Conflicts while integrating: ${result.conflicts.map((c) => c.key).join(', ')}`);
    const prompt =
      buildPrompt(step, task, scheduler) +
      '\n\n## Integration with conflicts\n\nSeveral developers worked in parallel and their changes are ' +
      'already in your directory, but some clashed. Resolve the conflicts (look for <<<<<<< markers and ' +
      '*.rej files), leave the code working and run the tests.\n\n' +
      result.conflicts.map((c) => `- ${c.key}: ${c.detail}`).join('\n') +
      `\n\n## Summaries of the parts\n\n${summary}`;
    const fixed = await launch(step, task, ctx, prompt, task.workdir);
    if (!fixed.ok) return fixed;
    output += `\n\n### Conflict resolution\n\n${fixed.output}`;
    cost = fixed.costUsd;
    inputTokens = fixed.inputTokens;
    outputTokens = fixed.outputTokens;
  }

  for (const p of parts) dropPartWorktree(task, p.workdir!, p.key);
  return { ok: true, output, costUsd: cost, inputTokens, outputTokens };
}
