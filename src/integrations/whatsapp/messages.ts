import type { NotificationEvent } from '../channel.ts';

const MAX_TEXT = 300;

export const clean = (s: string) => String(s).replace(/\s+/g, ' ').trim();
const cap = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

export function formatApproval(agent: string, step: string, task: string): string {
  const head = `Agent pool: ${clean(agent)} (${clean(step)}) needs your approval.`;
  return cap(task ? `${head} Task: ${clean(task)}` : head);
}

export function formatDone(task: string): string {
  return cap(`Agent pool: task done: ${clean(task)}`);
}

export function formatFailed(task: string): string {
  return cap(`Agent pool: task failed: ${clean(task)}`);
}

export function formatEvent(event: NotificationEvent): string {
  switch (event.kind) {
    case 'approval': return formatApproval(event.agent, event.step, event.task);
    case 'done': return formatDone(event.task);
    case 'failed': return formatFailed(event.task);
  }
}

export const TEST_MESSAGE = 'Agent pool: test message. WhatsApp notifications are working.';
