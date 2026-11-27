import type { EventEmitter } from 'node:events';
import type { Role } from '../../domain/roles.ts';
import type { Scheduler } from '../../domain/scheduler.ts';
import type { RunFn, StepResult, Task, TaskKind, TaskSource } from '../../domain/types.ts';
import type { AgentProfile, Store } from '../../infrastructure/db.ts';
import type { PlanLimits, RunClaudeOptions } from '../../infrastructure/runner.ts';

export type AgentFn = (opts: RunClaudeOptions) => Promise<StepResult>;
export type PublishFn = (task: Task, title: string, body: string) => string;
/** Publishes a dashboard task's page as a Claude artifact and returns its link. */
export type PublishArtifactFn = (task: Task, title: string, description: string) => Promise<string>;

export interface PoolOptions {
  /** The agent-pool project folder (where roles/ and data/ live). */
  root: string;
  maxConcurrency?: number;
  maxRounds?: number;
  /** Asked before each agent starts; false holds the queue (see the memory guard). Always true by default. */
  canStart?: () => boolean;
  dbFile?: string;
  /** Replaces everything a step does (for flow tests). */
  run?: RunFn;
  /** Replaces only how an agent is launched; part integration stays real (for tests). */
  agent?: AgentFn;
  /** Replaces publishing the branch and opening the pull request (for tests). */
  publish?: PublishFn;
  /** Replaces publishing the dashboard as a Claude artifact (for tests). */
  publishArtifact?: PublishArtifactFn;
  /** Where the knowledge base lives; `<root>/data/knowledge` by default. */
  knowledgeDir?: string;
}

export interface NewTask {
  /** The project repository. Dashboard tasks do not need one. */
  repo: string;
  prompt: string;
  /** Steps that wait for the user's approval, e.g. ['spec']. */
  gates?: string[];
  /** Work directly in the repository instead of an isolated copy. */
  inPlace?: boolean;
  source?: TaskSource;
  /** What the task delivers; code changes by default. */
  kind?: TaskKind;
  /** Dashboard tasks: files or folders with the data, copied into the task folder. */
  sources?: string[];
  /** Code tasks that execute an approved plan: where that plan is in the knowledge base (`<project key>/<file>`). */
  planEntry?: string;
  /** With `planEntry`: the plan text, copied onto the task. */
  planText?: string;
}

export interface Pool {
  scheduler: Scheduler;
  roles: Map<string, Role>;
  store: Store;
  /** Emits 'limits' when Claude Code reports the plan usage. */
  events: EventEmitter;
  limits: PlanLimits | null;
  maxConcurrency: number;
  /** Launches an agent: the Claude Code runner, or the one replaced for tests. */
  agent: AgentFn;
  /** The knowledge base: approved advisory documents, by project. */
  knowledgeDir: string;
  createTask(input: NewTask): Task;
  cancelTask(taskId: string): void;
  /** Moves a finished task to the history, or back to the board. */
  archiveTask(taskId: string, archived: boolean): void;
  /** Deletes an archived task for good, with its steps and history. Only archived tasks can be deleted. */
  deleteTask(taskId: string): void;
  /** Resumes a cancelled, failed or interrupted task, keeping the finished work. */
  resumeTask(taskId: string): void;
  /**
   * Sends a failed task back using the comments it left (the error of the step that
   * crashed, or the reports of the checks that rejected it). Returns the titles of the
   * agents it was assigned to.
   */
  reprocessTask(taskId: string): string[];
  /** Replaces the specification of a failed task; the steps that run afterwards read the new one. */
  updateSpec(taskId: string, spec: string): void;
  /**
   * Approves a step waiting for approval. For the integration step this is the
   * moment the branch is pushed and the pull request opened, or the dashboard
   * published as an artifact (that one is asynchronous).
   */
  approveStep(stepId: string): void | Promise<void>;
  rejectStep(stepId: string, feedback: string): void;
  /** Each agent's name, character and description: what the user saved, or the default. */
  profiles(): Record<string, AgentProfile>;
}
