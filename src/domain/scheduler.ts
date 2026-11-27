import { EventEmitter } from 'node:events';
import { nextTier } from './models.ts';
import type { RunFn, Step, StepResult, Task } from './types.ts';

export interface SchedulerOptions {
  /** Maximum agents working at once, across all tasks. */
  maxConcurrency: number;
  /** Attempts per step on execution failures; each retry moves one model tier up. */
  maxAttempts: number;
  run: RunFn;
  /** Asked before each step starts; false holds the queue (not enough memory, for example) until it is asked again. */
  canStart?: () => boolean;
  /** How long to wait before asking again while `canStart` says no. 15 s by default. */
  holdRetryMs?: number;
  /** Interprets a finished step's output (its verdict, for example) before it is announced. */
  annotate?: (step: Step) => void;
  /** Called when a step finishes successfully, before the steps that depend on it are unblocked. */
  onStepFinished?: (step: Step, scheduler: Scheduler) => void;
}

/**
 * Runs the steps of every task respecting dependencies, priority and a global
 * concurrency limit. Emits:
 *   'step'     (step)        whenever a step's state changes
 *   'activity' (step, text)  the latest thing the step's agent did
 *   'task'     (task)        when a task is created, finishes, fails, is cancelled or resumed
 *   'task-deleted' (taskId)  when a task is removed for good
 */
export class Scheduler extends EventEmitter {
  readonly tasks = new Map<string, Task>();
  readonly steps = new Map<string, Step>();
  private readonly running = new Map<string, AbortController>();
  private readonly opts: SchedulerOptions;
  private holdTimer: NodeJS.Timeout | null = null;

  constructor(opts: SchedulerOptions) {
    super();
    this.opts = opts;
  }

  addTask(task: Task, steps: Step[]): void {
    this.tasks.set(task.id, task);
    for (const s of steps) this.steps.set(s.id, s);
    // Announce the whole task, including the steps still waiting for others.
    this.emit('task', task);
    for (const s of steps) this.emit('step', s);
    this.tick();
  }

  /** Forgets a task and its steps for good. The caller decides when that is allowed. Emits 'task-deleted' (taskId). */
  deleteTask(taskId: string): void {
    this.mustTask(taskId);
    this.tasks.delete(taskId);
    for (const s of this.stepsOf(taskId)) this.steps.delete(s.id);
    this.emit('task-deleted', taskId);
  }

  /** Adds steps to a running task (the parallel parts of the development, for example). */
  addSteps(steps: Step[]): void {
    for (const s of steps) {
      this.mustTask(s.taskId);
      this.steps.set(s.id, s);
      this.emit('step', s);
    }
  }

  stepsOf(taskId: string): Step[] {
    return [...this.steps.values()].filter((s) => s.taskId === taskId);
  }

  /**
   * The steps this one still depends on: who it is waiting for. A skipped step
   * does not unblock by itself: it waits for what that step depended on.
   */
  waitingOn(step: Step): Step[] {
    const pending = new Map<string, Step>();
    const visit = (ids: string[]) => {
      for (const id of ids) {
        const dep = this.steps.get(id);
        if (!dep || dep.status === 'done') continue;
        if (dep.status === 'skipped') visit(dep.dependsOn);
        else pending.set(dep.id, dep);
      }
    };
    visit(step.dependsOn);
    return [...pending.values()];
  }

  /** Resolves when the task stops running (done, failed or cancelled). */
  whenFinished(taskId: string): Promise<Task> {
    const task = this.mustTask(taskId);
    if (task.status !== 'active') return Promise.resolve(task);
    return new Promise((resolve) => {
      const onTask = (t: Task) => {
        if (t.id !== taskId || t.status === 'active') return;
        this.off('task', onTask);
        resolve(t);
      };
      this.on('task', onTask);
    });
  }

  /** Skips one or more steps, then lets the next ones start (once, after all of them are skipped). */
  skip(...stepIds: string[]): void {
    for (const stepId of stepIds) {
      const step = this.mustStep(stepId);
      if (step.status === 'running') throw new Error(`A running step cannot be skipped: ${stepId}`);
      step.status = 'skipped';
      this.emit('step', step);
    }
    this.tick();
  }

  approve(stepId: string): void {
    const step = this.mustStep(stepId);
    if (step.status !== 'awaiting_approval') throw new Error(`The step is not waiting for approval: ${stepId}`);
    step.status = 'done';
    step.error = null;
    this.emit('step', step);
    this.tick();
  }

  /** The user rejects a step that was waiting for approval: it is redone with their feedback. */
  reject(stepId: string, feedback: string): void {
    const step = this.mustStep(stepId);
    if (step.status !== 'awaiting_approval') throw new Error(`The step is not waiting for approval: ${stepId}`);
    this.rework(stepId, feedback);
  }

  /** Replaces what a finished step produced (the user decided it should say something else). */
  amendOutput(stepId: string, output: string): void {
    const step = this.mustStep(stepId);
    if (step.status === 'running') throw new Error(`A running step cannot be amended: ${stepId}`);
    step.output = output;
    this.emit('step', step);
  }

  /** Records a problem on a step without changing its state (a failed publish, for example). */
  note(stepId: string, error: string | null): void {
    const step = this.mustStep(stepId);
    step.error = error;
    this.emit('step', step);
  }

  /**
   * Sends a step back to be redone with feedback, one model tier up, and puts
   * the steps in `alsoReset` (the ones that must be repeated afterwards) back to waiting.
   */
  rework(stepId: string, feedback: string, alsoReset: string[] = []): void {
    const step = this.mustStep(stepId);
    if (step.status === 'running') throw new Error(`A running step cannot be redone: ${stepId}`);
    step.round += 1;
    step.attempt = 0;
    step.feedback.push(feedback);
    step.verdict = null;
    step.error = null;
    this.escalate(step, `escalated after rejection (round ${step.round})`);
    step.status = 'waiting';
    this.emit('step', step);
    for (const id of alsoReset) {
      const other = this.mustStep(id);
      if (other.status === 'running') throw new Error(`A running step cannot be reset: ${id}`);
      if (other.status === 'skipped') continue;
      other.status = 'waiting';
      other.verdict = null;
      other.attempt = 0;
      this.emit('step', other);
    }
    this.tick();
  }

  failTask(taskId: string, error: string): void {
    this.stop(taskId, 'failed', error);
  }

  /** Stops a running task: the agents still working are interrupted. */
  cancel(taskId: string): void {
    const task = this.mustTask(taskId);
    if (task.status !== 'active') throw new Error('Only a running task can be cancelled');
    this.stop(taskId, 'cancelled', 'Cancelled by the user.');
  }

  private stop(taskId: string, status: 'failed' | 'cancelled', error: string): void {
    const task = this.mustTask(taskId);
    if (task.status !== 'active') return;
    task.status = status;
    task.error = error;
    for (const step of this.stepsOf(taskId)) this.running.get(step.id)?.abort();
    this.emit('task', task);
    this.tick();
  }

  /**
   * Restarts a stopped task. Steps that did not finish are repeated from the
   * start; finished work is kept. Starts nothing by itself: the caller decides
   * whether anything else is needed and then calls tick().
   * Returns how many steps were reset.
   */
  reactivate(taskId: string): number {
    const task = this.mustTask(taskId);
    if (task.status === 'active' || task.status === 'done') throw new Error('The task is not stopped');
    if ([...this.running.keys()].some((id) => this.steps.get(id)?.taskId === taskId)) {
      throw new Error('Some of this task\'s agents are still stopping; try again in a few seconds');
    }
    task.status = 'active';
    task.error = null;
    let reset = 0;
    for (const step of this.stepsOf(taskId)) {
      if (step.status === 'failed' || step.status === 'running' || step.status === 'queued') {
        step.status = 'waiting';
        step.attempt = 0;
        step.error = null;
        reset += 1;
      }
    }
    this.emit('task', task);
    for (const step of this.stepsOf(taskId)) this.emit('step', step);
    return reset;
  }

  private escalate(step: Step, reason: string): void {
    const up = nextTier(step.model);
    if (!up) return;
    step.modelReason = `${up}: ${reason} (was ${step.model})`;
    step.model = up;
  }

  tick(): void {
    const active = [...this.steps.values()].filter(
      (s) => this.tasks.get(s.taskId)?.status === 'active',
    );

    for (const step of active) {
      if (step.status === 'waiting' && this.waitingOn(step).length === 0) {
        step.status = 'queued';
        this.emit('step', step);
      }
    }

    const queue = active
      .filter((s) => s.status === 'queued')
      .sort((a, b) => {
        const ta = this.tasks.get(a.taskId)!;
        const tb = this.tasks.get(b.taskId)!;
        return ta.priority - tb.priority || ta.createdAt - tb.createdAt;
      });
    for (const step of queue) {
      if (this.running.size >= this.opts.maxConcurrency) break;
      if (this.opts.canStart && !this.opts.canStart()) {
        this.retryLater();
        break;
      }
      this.start(step);
    }

    for (const task of this.tasks.values()) {
      if (task.status !== 'active') continue;
      const steps = this.stepsOf(task.id);
      if (steps.length > 0 && steps.every((s) => s.status === 'done' || s.status === 'skipped')) {
        task.status = 'done';
        this.emit('task', task);
      }
    }
  }

  /** Nothing else would call tick() while the queue is held, so ask again after a while. */
  private retryLater(): void {
    if (this.holdTimer) return;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.tick();
    }, this.opts.holdRetryMs ?? 15_000);
  }

  private start(step: Step): void {
    const task = this.mustTask(step.taskId);
    step.status = 'running';
    step.attempt += 1;
    step.startedAt = Date.now();
    step.finishedAt = null;
    step.lastActivity = '';
    const controller = new AbortController();
    this.running.set(step.id, controller);
    this.emit('step', step);

    const ctx = {
      signal: controller.signal,
      onActivity: (text: string) => {
        step.lastActivity = text;
        this.emit('activity', step, text);
      },
    };
    Promise.resolve()
      .then(() => this.opts.run(step, task, ctx))
      .catch(
        (err: unknown): StepResult => ({
          ok: false,
          output: '',
          error: err instanceof Error ? err.message : String(err),
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        }),
      )
      .then((result) => this.finish(step, result));
  }

  private finish(step: Step, result: StepResult): void {
    this.running.delete(step.id);
    step.finishedAt = Date.now();
    step.costUsd += result.costUsd;
    step.inputTokens += result.inputTokens;
    step.outputTokens += result.outputTokens;

    // The task stopped while this agent was working: keep what it did, without moving the flow on.
    if (this.tasks.get(step.taskId)?.status !== 'active') {
      if (result.ok) {
        step.error = null;
        step.output = result.output;
        this.opts.annotate?.(step);
        step.status = 'done';
      } else {
        step.status = 'failed';
        step.error = result.error ?? 'Stopped';
      }
      this.emit('step', step);
      this.tick();
      return;
    }

    if (!result.ok) {
      step.error = result.error ?? 'failed without details';
      if (step.attempt < this.opts.maxAttempts) {
        this.escalate(step, `escalated after a failure (attempt ${step.attempt})`);
        step.status = 'queued';
        this.emit('step', step);
      } else {
        step.status = 'failed';
        this.emit('step', step);
        this.failTask(step.taskId, `${step.title} failed: ${step.error}`);
      }
      this.tick();
      return;
    }

    step.error = null;
    step.output = result.output;
    this.opts.annotate?.(step);
    step.status = step.gate ? 'awaiting_approval' : 'done';
    this.emit('step', step);
    try {
      this.opts.onStepFinished?.(step, this);
    } catch (err) {
      this.failTask(step.taskId, err instanceof Error ? err.message : String(err));
    }
    this.tick();
  }

  private mustStep(id: string): Step {
    const s = this.steps.get(id);
    if (!s) throw new Error(`Unknown step: ${id}`);
    return s;
  }

  private mustTask(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`Unknown task: ${id}`);
    return t;
  }
}
