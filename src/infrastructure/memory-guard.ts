import { execFileSync } from 'node:child_process';
import { freemem, platform, totalmem } from 'node:os';

/** Below this share of available memory, no new agent starts. */
export const DEFAULT_MIN_FREE_PERCENT = 20;

/**
 * The share of memory (0–100) the system can still hand to new work.
 * macOS: its own memory-pressure level, because `os.freemem()` counts only
 * never-used pages and reads near zero on a healthy machine.
 */
export function availableMemoryPercent(): number {
  if (platform() === 'darwin') {
    try {
      const level = Number(
        execFileSync('sysctl', ['-n', 'kern.memorystatus_level'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(),
      );
      if (Number.isFinite(level)) return level;
    } catch {
      // Fall back to the portable reading below.
    }
  }
  return (freemem() / totalmem()) * 100;
}

export interface MemoryGuardOptions {
  /** Hold new agents while available memory is below this share. 0 turns the guard off. */
  minPercent: number;
  /** Where the reading comes from; the system by default. */
  read?: () => number;
  /** Told once when the guard starts holding and once when it lets go. */
  log?: (message: string) => void;
}

/**
 * An admission check for the scheduler: true when there is enough memory to
 * start another agent. Agents already running are never touched.
 */
export function createMemoryGuard(opts: MemoryGuardOptions): () => boolean {
  const read = opts.read ?? availableMemoryPercent;
  const log = opts.log ?? ((m: string) => console.warn(m));
  let holding = false;
  return () => {
    if (opts.minPercent <= 0) return true;
    const available = read();
    const enough = available >= opts.minPercent;
    if (!enough && !holding) log(`Memory guard: ${available.toFixed(0)}% available (minimum ${opts.minPercent}%). Holding new agents.`);
    if (enough && holding) log(`Memory guard: ${available.toFixed(0)}% available. Starting agents again.`);
    holding = !enough;
    return enough;
  };
}

/** The guard the server and the terminal use: AGENTS_POOL_MIN_FREE_PERCENT sets the minimum (0 = off). */
export function memoryGuardFromEnv(env: NodeJS.ProcessEnv = process.env): () => boolean {
  const raw = env.AGENTS_POOL_MIN_FREE_PERCENT;
  const minPercent = raw === undefined || raw.trim() === '' || !Number.isFinite(Number(raw)) ? DEFAULT_MIN_FREE_PERCENT : Number(raw);
  return createMemoryGuard({ minPercent });
}
