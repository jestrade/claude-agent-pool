import type { Scheduler } from '../domain/scheduler.ts';
import type { Step, Task } from '../domain/types.ts';
import type { NotificationChannel, NotificationEvent } from './channel.ts';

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
  /** Where each event is delivered: macOS, WhatsApp, email… Each handles its own failures. */
  channels: NotificationChannel[];
}

/**
 * Tells the user about what needs attention when the board is not in view, on
 * every channel. Only on state changes, not every time an event repeats.
 */
export function watchNotifications({ scheduler, nameOf, channels }: NotificationDeps): void {
  const emit = (event: NotificationEvent) => {
    for (const channel of channels) {
      try {
        channel.notify(event);
      } catch (err) {
        console.error(`[notifications] a channel failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  const lastStepStatus = new Map<string, Step['status']>();
  const lastTaskStatus = new Map<string, Task['status']>();
  for (const s of scheduler.steps.values()) lastStepStatus.set(s.id, s.status);
  for (const t of scheduler.tasks.values()) lastTaskStatus.set(t.id, t.status);

  scheduler.on('step', (step: Step) => {
    const before = lastStepStatus.get(step.id);
    lastStepStatus.set(step.id, step.status);
    if (shouldNotifyStep(before, step.status)) {
      emit({
        kind: 'approval',
        agent: nameOf(step.role) ?? step.title,
        step: step.title,
        task: scheduler.tasks.get(step.taskId)?.title ?? '',
      });
    }
  });
  scheduler.on('task', (task: Task) => {
    const before = lastTaskStatus.get(task.id);
    lastTaskStatus.set(task.id, task.status);
    if (shouldNotifyDone(before, task.status)) emit({ kind: 'done', task: task.title });
    if (shouldNotifyFailed(before, task.status)) {
      const failed = [...scheduler.steps.values()].find((s) => s.taskId === task.id && s.status === 'failed');
      emit({
        kind: 'failed',
        task: task.title,
        detail: {
          prompt: task.prompt,
          reason: task.error ?? failed?.error ?? null,
          step: failed ? { title: failed.title, role: nameOf(failed.role) ?? failed.role, attempt: failed.attempt, round: failed.round } : null,
          branch: task.branch,
          workdir: task.workdir,
          priority: task.priority,
        },
      });
    }
  });
}
