export type ModelTier = 'haiku' | 'sonnet' | 'opus';
export type Effort = 'low' | 'medium' | 'high';
export type Verdict = 'approved' | 'rejected';

/**
 * waiting            waiting for another agent to finish (see Scheduler.waitingOn)
 * queued             ready, but no free concurrency slot
 * running            working
 * awaiting_approval  finished and waiting for the user's approval
 */
export type StepStatus =
  | 'waiting'
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'done'
  | 'failed'
  | 'skipped';

/** interrupted: the server stopped while the task was running; it can be resumed. */
/** What a task delivers: code changes (a pull request), a dashboard (a Claude artifact), a written proposal or an implementation plan. */
export type TaskKind = 'code' | 'dashboard' | 'advisory' | 'plan';

export type TaskStatus = 'active' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/** A slice of the development work that one Developer does in parallel with others. */
export interface DevPart {
  title: string;
  description: string;
  files: string[];
}

/** Where the task came from, when the user did not create it on the board. */
export interface TaskSource {
  kind: 'clickup';
  id: string;
  url: string;
}

export interface Step {
  id: string;
  taskId: string;
  /** The step's key within its task: spec, dev, tests… */
  key: string;
  role: string;
  title: string;
  dependsOn: string[];
  status: StepStatus;
  model: ModelTier;
  /** The model the step was planned with, before any escalation. */
  initialModel: ModelTier;
  effort: Effort;
  modelReason: string;
  /** The step's own folder (the isolated copy of a part); otherwise the task's. */
  workdir?: string;
  /** For a parallel part of the development: what it covers. */
  part?: DevPart;
  /** On the dev step: ids of the parts it integrates in its first round. */
  parts?: string[];
  /** Rework rounds requested by the checks or the user. */
  round: number;
  /** Attempts within the current round (execution failures). */
  attempt: number;
  /** When true, the step waits for the user's approval when it finishes. */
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
  /** Folder the agents work in (an isolated worktree, or the repository itself). */
  workdir: string;
  branch: string | null;
  /** The repository branch the task started from; the pull request targets it. */
  baseBranch: string | null;
  /** 1 = urgent … 5 = can wait. */
  priority: number;
  status: TaskStatus;
  error: string | null;
  createdAt: number;
  /** Rework rounds allowed; resuming a rejected task grants one more. */
  roundsAllowed?: number;
  /** URL of the pull request, once published. */
  prUrl?: string;
  source?: TaskSource;
  /** What the task delivers. Tasks without it are code tasks. */
  kind?: TaskKind;
  /** Dashboard and advisory tasks: the names of the files copied into the task folder (`sources/`). */
  sources?: string[];
  /** Dashboard tasks: the link of the published artifact. */
  artifactUrl?: string;
  /** Advisory tasks: where the final document was saved. */
  documentPath?: string;
  /** Advisory tasks: the project the analysis belongs to (a repository path); the knowledge base is organized by it. */
  project?: string;
  /** Advisory tasks: where the approved document is in the knowledge base (`<project key>/<file>`). */
  knowledgeEntry?: string;
  /** Code tasks that execute an approved plan: where that plan is in the knowledge base (`<project key>/<file>`). */
  planEntry?: string;
  /** Code tasks that execute an approved plan: the plan as it was when the task started, so later edits or a delete do not change it. */
  planText?: string;
  /** When the user archived the task (finished tasks only); archived tasks live in the history. */
  archivedAt?: number;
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
  /** Fires when the user cancels the task: the agent must stop. */
  signal: AbortSignal;
}

export type RunFn = (step: Step, task: Task, ctx: RunContext) => Promise<StepResult>;
