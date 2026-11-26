import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePullRequest } from '../../domain/pipeline.ts';
import type { Step, Task, TaskKind } from '../../domain/types.ts';
import { saveEntry } from '../../infrastructure/knowledge.ts';
import { commitsAhead } from '../../infrastructure/workspace.ts';
import type { PublishArtifactFn, PublishFn } from './types.ts';

/**
 * What approving the last step does for one kind of task: the external action
 * (push and pull request, publish the artifact, save the document), recorded on
 * the task. May be asynchronous.
 */
export type Closer = (task: Task, step: Step) => void | Promise<void>;

interface ClosersDeps {
  publish: PublishFn;
  /** True when `publish` was supplied by the caller (tests): the "nothing to publish" shortcut is skipped. */
  publishOverridden: boolean;
  publishArtifact: PublishArtifactFn;
  knowledgeDir: string;
}

export function createClosers({ publish, publishOverridden, publishArtifact, knowledgeDir }: ClosersDeps): Record<TaskKind, Closer> {
  return {
    code(task, step) {
      if (task.baseBranch && commitsAhead(task.workdir, task.baseBranch) === 0 && !publishOverridden) {
        return; // The Integrator found nothing to commit: there is nothing to publish.
      }
      const { title, body } = parsePullRequest(step.output, task.title);
      const url = publish(task, title, body);
      task.prUrl = url;
      step.output = `${step.output.trim()}\n\nPull request: ${url}`;
    },

    dashboard(task, step) {
      if (/^\s*`?PROBLEM:/i.test(step.output)) {
        throw new Error('The Publisher found a problem with the page. Reject this step with what to change.');
      }
      const { title, body } = parsePullRequest(step.output, task.title);
      const description = body.split('\n').find((l) => l.trim() && !l.startsWith('-')) ?? task.title;
      return publishArtifact(task, title, description.replace(/^[#*\s]+/, '').trim()).then((url) => {
        task.artifactUrl = url;
        step.output = `${step.output.trim()}\n\nArtifact: ${url}`;
      });
    },

    advisory(task, step) {
      const file = join(task.workdir, 'proposal.md');
      writeFileSync(file, `${step.output.trim()}\n`);
      task.documentPath = file;
      // The approved document also goes to the project's knowledge base, where it can be read and built upon.
      const saved = saveEntry(knowledgeDir, { project: task.project ?? null, taskId: task.id, markdown: step.output });
      task.knowledgeEntry = `${saved.key}/${saved.file}`;
      step.output = `${step.output.trim()}\n\nSaved: ${file}`;
    },

    // Temporary: replaced by the real plan closer in Task 2.
    plan(task, step) {
      const file = join(task.workdir, 'proposal.md');
      writeFileSync(file, `${step.output.trim()}\n`);
      task.documentPath = file;
      // The approved document also goes to the project's knowledge base, where it can be read and built upon.
      const saved = saveEntry(knowledgeDir, { project: task.project ?? null, taskId: task.id, markdown: step.output });
      task.knowledgeEntry = `${saved.key}/${saved.file}`;
      step.output = `${step.output.trim()}\n\nSaved: ${file}`;
    },
  };
}
