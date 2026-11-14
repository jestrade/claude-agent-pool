export type ModelTier = 'haiku' | 'sonnet' | 'opus';
export type Effort = 'low' | 'medium' | 'high';
export type Verdict = 'approved' | 'rejected';

/**
 * waiting            esperando a que otro agente termine (ver Scheduler.waitingOn)
 * queued             listo, sin cupo de concurrencia
 * running            trabajando
 * awaiting_approval  terminó y espera el visto bueno del usuario
 */
export type StepStatus =
  | 'waiting'
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'done'
  | 'failed'
  | 'skipped';

/** interrupted: el servidor se cerró con la tarea en curso; se puede reanudar. */
export type TaskStatus = 'active' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/** Una parte del desarrollo que un Desarrollador hace en paralelo con otros. */
export interface DevPart {
  titulo: string;
  descripcion: string;
  archivos: string[];
}

/** De dónde vino la tarea, si no la creó el usuario en el tablero. */
export interface TaskSource {
  kind: 'clickup';
  id: string;
  url: string;
}

export interface Step {
  id: string;
  taskId: string;
  /** Clave del paso dentro de la tarea: spec, desarrollo, pruebas… */
  key: string;
  role: string;
  title: string;
  dependsOn: string[];
  status: StepStatus;
  model: ModelTier;
  /** Modelo con el que se planeó el paso, antes de cualquier escalada. */
  initialModel: ModelTier;
  effort: Effort;
  modelReason: string;
  /** Carpeta propia del paso (copia aislada de una parte); si no, la de la tarea. */
  workdir?: string;
  /** Si es una parte del desarrollo en paralelo: qué le toca. */
  part?: DevPart;
  /** En el paso de desarrollo: ids de las partes que debe integrar en su primera vuelta. */
  parts?: string[];
  /** Vueltas de retrabajo pedidas por el Tester o el Revisor. */
  round: number;
  /** Intentos dentro de la vuelta actual (fallos de ejecución). */
  attempt: number;
  /** Si es true, al terminar espera aprobación del usuario. */
  gate: boolean;
  feedback: string[];
  output: string;
  verdict: Verdict | null;
  error: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  lastActivity: string;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  repo: string;
  /** Directorio donde trabajan los agentes (worktree aislado o el propio repo). */
  workdir: string;
  branch: string | null;
  /** 1 = urgente … 5 = puede esperar. */
  priority: number;
  status: TaskStatus;
  error: string | null;
  createdAt: number;
  /** Vueltas de retrabajo permitidas; reanudar una tarea rechazada concede una más. */
  roundsAllowed?: number;
  source?: TaskSource;
}

export interface StepResult {
  ok: boolean;
  output: string;
  error?: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface RunContext {
  onActivity: (text: string) => void;
  /** Se activa si el usuario cancela la tarea: el agente debe detenerse. */
  signal: AbortSignal;
}

export type RunFn = (step: Step, task: Task, ctx: RunContext) => Promise<StepResult>;
