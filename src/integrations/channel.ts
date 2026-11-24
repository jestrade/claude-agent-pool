/** What the pool tells the user about, independent of how it is delivered. */
export type NotificationEvent =
  | { kind: 'approval'; agent: string; step: string; task: string }
  | { kind: 'done'; task: string }
  | { kind: 'failed'; task: string };

/**
 * One way of delivering a NotificationEvent: a macOS notification, a WhatsApp
 * message, an email. Each channel turns the event into its own format and
 * handles its own failures: notify() is fire-and-forget and never throws, so
 * one broken channel cannot affect the pool or the other channels.
 */
export interface NotificationChannel {
  notify(event: NotificationEvent): void;
}
