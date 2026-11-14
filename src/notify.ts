import { execFile } from 'node:child_process';

/**
 * A macOS notification for things that need your attention when the board is
 * not in view. Turn it off with AGENTS_POOL_NOTIFY=0.
 */
export function notify(title: string, message: string): void {
  if (process.env.AGENTS_POOL_NOTIFY === '0' || process.platform !== 'darwin') return;
  const quote = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').slice(0, 200));
  const script = `display notification ${quote(message)} with title ${quote(title)}`;
  execFile('osascript', ['-e', script], () => {
    // A notification that could not be shown must not affect the pool.
  });
}
