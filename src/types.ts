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

export type TaskStatus = 'active' | 'done' | 'failed';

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
  effort: Effort;
  modelReason: string;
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
}

export type RunFn = (step: Step, task: Task, ctx: RunContext) => Promise<StepResult>;
