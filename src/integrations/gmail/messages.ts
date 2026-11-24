import type { FailureDetail, NotificationEvent } from '../channel.ts';

/** `html`, when present, is sent as the rich version; `text` stays as the plain fallback. */
export interface Email { subject: string; text: string; html?: string }

const MAX_SUBJECT = 120;
const oneLine = (s: string) => String(s).replace(/\s+/g, ' ').trim();
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const cap = (s: string) => (s.length > MAX_SUBJECT ? `${s.slice(0, MAX_SUBJECT - 1)}…` : s);

/** What to try next, from what is known about the failure. Suggestions, not diagnoses. */
export function actionItems(d: FailureDetail | undefined): string[] {
  const items = [d?.step ? `Open the board and read the output of the failed step "${oneLine(d.step.title)}".` : 'Open the board and read the output of the failed task.'];
  if (d?.reason) items.push('Check the reason above: fix what it names (access, missing input, a broken check) before retrying.');
  if (d?.step && d.step.attempt > 1) items.push(`The step already failed ${d.step.attempt} attempts in a row: a retry alone is unlikely to help, so change the request or the inputs.`);
  items.push('Resume the task from the board once the cause is fixed, or edit the request and create it again.');
  if (d?.branch) items.push(`Work done so far is on branch ${d.branch}, in ${d.workdir}.`);
  return items;
}

function failedEmail(taskTitle: string, d: FailureDetail | undefined): Email {
  const task = oneLine(taskTitle);
  const rows: [string, string][] = [['Task', task]];
  if (d?.step) rows.push(['Failed step', `${oneLine(d.step.title)} (${oneLine(d.step.role)}, round ${d.step.round}, attempt ${d.step.attempt})`]);
  if (d) rows.push(['Priority', `${d.priority} (1 = urgent, 5 = can wait)`]);
  if (d?.branch) rows.push(['Branch', d.branch]);
  const reason = d?.reason ? clip(d.reason.trim(), 1500) : 'No reason was recorded.';
  const request = d?.prompt ? clip(d.prompt.trim(), 1500) : '';
  const items = actionItems(d);

  const text = [
    'The task failed.',
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    'Reason:',
    reason,
    ...(request ? ['', 'Request:', request] : []),
    '',
    'Suggested next steps:',
    ...items.map((i, n) => `${n + 1}. ${i}`),
    '',
  ].join('\n');

  const cell = 'padding:6px 0;font-size:14px;vertical-align:top';
  const block = (label: string, body: string) =>
    `<p style="margin:20px 0 6px;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#616e7c">${label}</p>${body}`;
  const pre = (t: string) => `<pre style="margin:0;padding:12px;background:#f4f5f7;border-radius:6px;font:13px/1.45 Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word">${escapeHtml(t)}</pre>`;
  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1f2933">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;border:1px solid #e4e7eb">
<tr><td style="padding:16px 24px;background:#d64545;color:#ffffff;border-radius:8px 8px 0 0;font-size:16px;font-weight:600">Task failed</td></tr>
<tr><td style="padding:24px">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rows
    .map(([k, v]) => `<tr><td style="${cell};width:110px;color:#616e7c">${escapeHtml(k)}</td><td style="${cell};font-weight:${k === 'Task' ? 600 : 400}">${escapeHtml(v)}</td></tr>`)
    .join('')}</table>
${block('Reason', pre(reason))}
${request ? block('Request', pre(request)) : ''}
${block('Suggested next steps', `<ol style="margin:0;padding-left:20px;font-size:14px;line-height:1.5">${items.map((i) => `<li style="margin:4px 0">${escapeHtml(i)}</li>`).join('')}</ol>`)}
</td></tr>
<tr><td style="padding:12px 24px;border-top:1px solid #e4e7eb;font-size:12px;color:#9aa5b1">Agent pool</td></tr>
</table></body></html>
`;
  return { subject: cap(`Agent pool: task failed: ${task}`), text, html };
}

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
    case 'failed': return failedEmail(event.task, event.detail);
  }
}

export const TEST_EMAIL: Email = {
  subject: 'Agent pool: test email',
  text: 'This is a test email. Gmail notifications are working.\n',
};
