import { execFile } from 'node:child_process';

/**
 * Aviso del sistema (macOS) para lo que necesita tu atención aunque no tengas
 * el tablero a la vista. Se desactiva con AGENTS_POOL_NOTIFY=0.
 */
export function notify(title: string, message: string): void {
  if (process.env.AGENTS_POOL_NOTIFY === '0' || process.platform !== 'darwin') return;
  const quote = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').slice(0, 200));
  const script = `display notification ${quote(message)} with title ${quote(title)}`;
  execFile('osascript', ['-e', script], () => {
    // Un aviso que no se pudo mostrar no debe afectar al pool.
  });
}
