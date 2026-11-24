import type { Scheduler } from '../domain/scheduler.ts';
import type { Step, Task } from '../domain/types.ts';
import { notify } from './notify.ts';
import { sendWhatsApp } from './whatsapp/client.ts';
import { formatApproval, formatDone, formatFailed } from './whatsapp/messages.ts';
import type { WhatsAppSettings } from './whatsapp/settings.ts';

/** A step has just started waiting for approval (not a repeat of the same status). */
export function shouldNotifyStep(before: Step['status'] | undefined, status: Step['status']): boolean {
  return status === 'awaiting_approval' && before !== 'awaiting_approval';
}

/** A running task has just failed. Cancelled (by the user) and interrupted (server stop) do not count. */
export function shouldNotifyFailed(before: Task['status'] | undefined, status: Task['status']): boolean {
  return before === 'active' && status === 'failed';
}

/** A running task has just finished well. Failed, cancelled and interrupted do not count. */
export function shouldNotifyDone(before: Task['status'] | undefined, status: Task['status']): boolean {
  return before === 'active' && status === 'done';
}

interface NotificationDeps {
  scheduler: Scheduler;
  /** The display name of an agent, by role. */
  nameOf(role: string): string | undefined;
  whatsapp: WhatsAppSettings;
}

/**
 * Tells the user about what needs attention when the board is not in view: a
 * macOS notification and a WhatsApp message. Only on state changes, not every
 * time an event repeats. WhatsApp sends are fire-and-forget: a failure is
 * logged and never affects the pool.
 */
export function watchNotifications({ scheduler, nameOf, whatsapp }: NotificationDeps): void {
  const lastStepStatus = new Map<string, Step['status']>();
  const lastTaskStatus = new Map<string, Task['status']>();
  for (const s of scheduler.steps.values()) lastStepStatus.set(s.id, s.status);
  for (const t of scheduler.tasks.values()) lastTaskStatus.set(t.id, t.status);

  scheduler.on('step', (step: Step) => {
    const before = lastStepStatus.get(step.id);
    lastStepStatus.set(step.id, step.status);
    if (shouldNotifyStep(before, step.status)) {
      const name = nameOf(step.role) ?? step.title;
      notify('Agent pool', `${name} (${step.title}) is waiting for your approval`);
      const taskTitle = scheduler.tasks.get(step.taskId)?.title ?? '';
      void sendWhatsApp(whatsapp.config(), formatApproval(name, step.title, taskTitle));
    }
  });
  scheduler.on('task', (task: Task) => {
    const before = lastTaskStatus.get(task.id);
    lastTaskStatus.set(task.id, task.status);
    if (before !== 'active') return;
    if (task.status === 'done') notify('Task done', task.title);
    if (shouldNotifyDone(before, task.status)) void sendWhatsApp(whatsapp.config(), formatDone(task.title));
    if (task.status === 'failed') notify('Task failed', task.title);
    if (shouldNotifyFailed(before, task.status)) void sendWhatsApp(whatsapp.config(), formatFailed(task.title));
  });
}
