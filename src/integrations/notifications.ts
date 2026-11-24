import type { Step, Task } from '../domain/types.ts';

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
