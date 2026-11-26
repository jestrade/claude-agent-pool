import { previousVersion, withFeedback, type Deliverable } from './shared.ts';

// ── Plan: an implementation plan for a change to a repository ───────────────

/** The shape of the final plan; each step must be something a developer can carry out and check. */
const PLAN_TEMPLATE =
  'Use exactly these sections, in this order, as level-2 headings: `## Summary`, `## Goal`, `## Approach` (the decisions taken ' +
  'and the options you rejected, with reasons), `## Steps` (a numbered list; each step names the files it touches and how to ' +
  'check it), `## Risks` and `## Open questions`. Name the conventions of this repository that the plan follows.';

export const PLAN: Deliverable = {
  plan: [
    { key: 'triage', role: 'prioritizer', dependsOn: [] },
    { key: 'spec', role: 'analyst', dependsOn: ['triage'] },
    { key: 'research', role: 'researcher', dependsOn: ['spec'] },
    { key: 'dev', role: 'architect', dependsOn: ['research'] },
    { key: 'review', role: 'reviewer', dependsOn: ['dev'] },
    { key: 'integration', role: 'documenter', dependsOn: ['review'] },
  ],
  skipsIntegration: () => false,
  prompt(input) {
    const { step, task, out, section, history } = input;
    let prompt = `## Task\n\n${task.prompt}\n\nRepository: your current directory (${step.workdir ?? task.workdir}).`;
    const spec = section('Specification', out('spec'));
    const research = section('Research brief', out('research'));
    const plan = section('Plan', out('dev'));
    switch (step.key) {
      case 'triage':
        prompt += section(
          'Kind of task',
          'This is a PLAN task: the team writes an implementation plan for a change to this repository; nobody writes production ' +
            'code. Its steps are spec, research, dev (the Architect, who writes the plan), review and integration (the Documenter, ' +
            'who writes the final document). Plan only those steps; ignore tech_design, visual_design, tests, security, docs, ' +
            'process and metrics. Turn research on only if the task needs outside references.',
        );
        prompt += section('History of results from earlier tasks', history);
        break;
      case 'spec':
        prompt += section(
          'This is a plan task',
          'Write the specification as: the goal, the scope, what the repository already has that the change must follow, the ' +
            'constraints, and the open questions whose answers would change the plan. Read the repository; do not invent facts.',
        );
        break;
      case 'research':
        prompt += spec;
        break;
      case 'dev':
        prompt += spec + research + section(
          'Your job in this task',
          'Write the complete implementation plan. Read the repository and follow its conventions. Do not write production code ' +
            'and do not edit any file. Keep the assumptions and open questions visible.\n\n' + PLAN_TEMPLATE,
        );
        break;
      case 'review':
        prompt += spec + plan + section(
          'What to check',
          'You are the critic of this plan. Check that: it answers the goal in the specification; every step is concrete, ordered, ' +
            'names the files it touches and says how to check it; it follows the conventions of this repository; nothing it ' +
            'relies on is assumed without saying so; and nothing important is missing or contradictory. Finish with ' +
            '`VERDICT: APPROVED` or `VERDICT: REJECTED` and, if rejected, the exact changes needed.',
        );
        break;
      case 'integration':
        prompt += spec + plan + section('Review notes', out('review')) + section(
          'Your job in this task',
          'This is not a code task: do not edit any file. Reply with the complete final document in Markdown and nothing else: ' +
            'start with a title, then the plan with the review notes applied. Do not add anything the plan does not support.\n\n' +
            PLAN_TEMPLATE,
        );
        break;
    }
    return withFeedback(input, prompt, previousVersion);
  },
};
