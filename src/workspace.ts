import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
