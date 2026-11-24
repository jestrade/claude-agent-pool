import type { NotificationEvent } from '../channel.ts';

export interface Email { subject: string; text: string }

const MAX_SUBJECT = 120;
const oneLine = (s: string) => String(s).replace(/\s+/g, ' ').trim();
const cap = (s: string) => (s.length > MAX_SUBJECT ? `${s.slice(0, MAX_SUBJECT - 1)}…` : s);

/** One email per event: a subject that says what happened, and a body with the details. */
export function formatEmail(event: NotificationEvent): Email {
  switch (event.kind) {
    case 'approval': {
      const agent = oneLine(event.agent);
      const step = oneLine(event.step);
      const task = oneLine(event.task);
      return {
        subject: cap(`Agent pool: ${agent} needs your approval`),
        text: `${agent} (${step}) is waiting for your approval.${task ? `\n\nTask: ${task}` : ''}\n`,
      };
    }
    case 'done':
      return { subject: cap(`Agent pool: task done: ${oneLine(event.task)}`), text: `The task finished:\n\n${oneLine(event.task)}\n` };
    case 'failed':
      return { subject: cap(`Agent pool: task failed: ${oneLine(event.task)}`), text: `The task failed:\n\n${oneLine(event.task)}\n` };
  }
}

export const TEST_EMAIL: Email = {
  subject: 'Agent pool: test email',
  text: 'This is a test email. Gmail notifications are working.\n',
};
