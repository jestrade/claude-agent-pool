import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Ejecuta git pasando datos por la entrada estándar; devuelve si terminó bien y su salida de error. */
function gitInput(cwd: string, input: string, ...args: string[]): { ok: boolean; stderr: string } {
  try {
    execFileSync('git', ['-C', cwd, ...args], { input, stdio: ['pipe', 'pipe', 'pipe'] });
    return { ok: true, stderr: '' };
  } catch (err: any) {
    return { ok: false, stderr: String(err?.stderr ?? err?.message ?? '') };
  }
}

/** Comprueba que la carpeta es un repositorio git con al menos un commit y devuelve su ruta absoluta. */
export function assertGitRepo(repo: string): string {
  const root = resolve(repo);
  if (!existsSync(root)) throw new Error(`No existe la carpeta: ${root}`);
  try {
    git(root, 'rev-parse', '--verify', 'HEAD');
  } catch {
    throw new Error(`${root} no es un repositorio git con al menos un commit.`);
  }
  return root;
}

export interface Workspace {
  workdir: string;
  branch: string | null;
}

/**
 * Crea una copia aislada del repositorio (worktree de git en una rama nueva)
 * para que los agentes de una tarea no pisen el trabajo del usuario ni el de
 * otras tareas. No modifica la rama actual del repo.
 */
export function createWorktree(repo: string, worktreesDir: string, taskId: string): Workspace {
  const root = assertGitRepo(repo);
  const branch = `agents/${taskId}`;
  const workdir = resolve(worktreesDir, taskId);
  mkdirSync(dirname(workdir), { recursive: true });
  git(root, 'worktree', 'add', '-b', branch, workdir, 'HEAD');
  return { workdir, branch };
}

/**
 * Claude Code exige aprobación manual para editar archivos cuya ruta tiene una
 * carpeta terminada en punto o espacio (patrón sospechoso en Windows), así que
 * un agente no interactivo no puede escribir ahí.
 */
export function hasBlockedPathSegment(path: string): boolean {
  return resolve(path).split(sep).some((part) => /[. ]$/.test(part) && part !== '.' && part !== '..');
}

/**
 * Carpeta donde se crean las copias de trabajo. Se puede fijar con la variable
 * AGENTS_POOL_WORKTREES; si no, se usa data/worktrees del proyecto, salvo que esa
 * ruta esté bloqueada para edición, en cuyo caso se usa /Users/Shared.
 */
export function defaultWorktreesDir(projectRoot: string): string {
  const fromEnv = process.env.AGENTS_POOL_WORKTREES;
  if (fromEnv) return resolve(fromEnv);
  const local = join(projectRoot, 'data', 'worktrees');
  return hasBlockedPathSegment(local) ? '/Users/Shared/agents-pool/worktrees' : local;
}

/**
 * Copia aislada para una parte del desarrollo en paralelo, creada desde la rama
 * de la tarea. Si ya existe (un reintento), se reutiliza.
 */
export function createPartWorktree(task: { repo: string; workdir: string; branch: string | null }, key: string): string {
  if (!task.branch) throw new Error('Las partes en paralelo necesitan una tarea en copia aislada');
  const workdir = `${task.workdir}-${key}`;
  if (existsSync(workdir)) return workdir;
  git(task.repo, 'worktree', 'add', '-b', `${task.branch}-${key}`, workdir, task.branch);
  return workdir;
}

/** Quita la copia aislada de una parte y su rama, con git. No falla si ya no existen. */
export function dropPartWorktree(task: { repo: string; branch: string | null }, workdir: string, key: string): void {
  try {
    git(task.repo, 'worktree', 'remove', '--force', workdir);
  } catch {
    // ya no existe
  }
  try {
    if (task.branch) git(task.repo, 'branch', '-D', `${task.branch}-${key}`);
  } catch {
    // ya no existe
  }
}

export interface IntegrationResult {
  /** Partes aplicadas sin conflicto. */
  applied: string[];
  /** Partes sin cambios. */
  empty: string[];
  /** Partes con conflicto y el detalle de git. */
  conflicts: { key: string; detail: string }[];
}

/**
 * Lleva los cambios de cada parte a la copia de la tarea, como cambios sin
 * confirmar. Si una parte choca con otra, quedan marcas de conflicto en los
 * archivos para que un Desarrollador las resuelva.
 */
export function integrateParts(taskWorkdir: string, parts: { key: string; workdir: string }[]): IntegrationResult {
  const result: IntegrationResult = { applied: [], empty: [], conflicts: [] };
  for (const part of parts) {
    git(part.workdir, 'add', '-A');
    const patch = execFileSync('git', ['-C', part.workdir, 'diff', '--cached', '--binary', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!patch.trim()) {
      result.empty.push(part.key);
      continue;
    }
    const applied = gitInput(taskWorkdir, patch, 'apply', '--3way', '--whitespace=nowarn');
    if (applied.ok) result.applied.push(part.key);
    else result.conflicts.push({ key: part.key, detail: applied.stderr.trim() });
  }
  // Deja todo como cambios sin preparar, igual que si lo hubiera hecho un solo desarrollador.
  git(taskWorkdir, 'reset', '-q');
  return result;
}
