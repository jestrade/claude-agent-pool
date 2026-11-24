/** What is known about a failed task, for channels that have room for more than a title. */
export interface FailureDetail {
  /** The task's request, as the user wrote it. */
  prompt: string;
  /** Why the task failed (the task's own error, else the failed step's). */
  reason: string | null;
  /** The step that failed, when one did. */
  step: { title: string; role: string; attempt: number; round: number } | null;
  branch: string | null;
  workdir: string;
  priority: number;
}

/** What the pool tells the user about, independent of how it is delivered. */
export type NotificationEvent =
  | { kind: 'approval'; agent: string; step: string; task: string }
  | { kind: 'done'; task: string }
  | { kind: 'failed'; task: string; detail?: FailureDetail };

/**
 * One way of delivering a NotificationEvent: a macOS notification, a WhatsApp
 * message, an email. Each channel turns the event into its own format and
 * handles its own failures: notify() is fire-and-forget and never throws, so
 * one broken channel cannot affect the pool or the other channels.
 */
export interface NotificationChannel {
  notify(event: NotificationEvent): void;
}
