import { EventEmitter } from 'node:events';
import { nextTier } from './models.ts';
import type { RunFn, Step, StepResult, Task } from './types.ts';

export interface SchedulerOptions {
  /** Máximo de agentes trabajando a la vez, entre todas las tareas. */
  maxConcurrency: number;
  /** Intentos por paso ante fallos de ejecución; cada reintento sube un nivel de modelo. */
  maxAttempts: number;
  run: RunFn;
  /** Interpreta la salida de un paso recién terminado (p. ej. su veredicto) antes de anunciarlo. */
  annotate?: (step: Step) => void;
  /** Se llama cuando un paso termina bien, antes de desbloquear a los que dependen de él. */
  onStepFinished?: (step: Step, scheduler: Scheduler) => void;
}

/**
 * Ejecuta los pasos de todas las tareas respetando dependencias, prioridad y un
 * límite global de concurrencia. Emite:
 *   'step'     (step)        cada vez que cambia el estado de un paso
 *   'activity' (step, text)  lo último que hizo el agente de ese paso
 *   'task'     (task)        cuando una tarea se crea, termina o falla
 */
export class Scheduler extends EventEmitter {
  readonly tasks = new Map<string, Task>();
  readonly steps = new Map<string, Step>();
  private readonly running = new Set<string>();
  private readonly opts: SchedulerOptions;

  constructor(opts: SchedulerOptions) {
    super();
    this.opts = opts;
  }

  addTask(task: Task, steps: Step[]): void {
    this.tasks.set(task.id, task);
    for (const s of steps) this.steps.set(s.id, s);
    // Se anuncia la tarea completa, incluidos los pasos que aún esperan a otros.
    this.emit('task', task);
    for (const s of steps) this.emit('step', s);
    this.tick();
  }

  stepsOf(taskId: string): Step[] {
    return [...this.steps.values()].filter((s) => s.taskId === taskId);
  }

  /**
   * Pasos de los que este aún depende: a quién está esperando. Un paso omitido
   * no desbloquea por sí solo: se espera a aquello de lo que él dependía.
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

  /** Resuelve cuando la tarea termina o falla. */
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

  skip(stepId: string): void {
    const step = this.mustStep(stepId);
    if (step.status === 'running') throw new Error(`No se puede omitir un paso en ejecución: ${stepId}`);
    step.status = 'skipped';
    this.emit('step', step);
    this.tick();
  }

  approve(stepId: string): void {
    const step = this.mustStep(stepId);
    if (step.status !== 'awaiting_approval') throw new Error(`El paso no espera aprobación: ${stepId}`);
    step.status = 'done';
    this.emit('step', step);
    this.tick();
  }

  /** El usuario rechaza un paso que esperaba aprobación: se rehace con sus comentarios. */
  reject(stepId: string, feedback: string): void {
    const step = this.mustStep(stepId);
    if (step.status !== 'awaiting_approval') throw new Error(`El paso no espera aprobación: ${stepId}`);
    this.rework(stepId, feedback);
  }

  /**
   * Manda un paso a rehacerse con observaciones, subiendo un nivel de modelo, y
   * devuelve a 'waiting' los pasos de `alsoReset` (los que deben repetirse después).
   */
  rework(stepId: string, feedback: string, alsoReset: string[] = []): void {
    const step = this.mustStep(stepId);
    if (step.status === 'running') throw new Error(`No se puede rehacer un paso en ejecución: ${stepId}`);
    step.round += 1;
    step.attempt = 0;
    step.feedback.push(feedback);
    step.verdict = null;
    step.error = null;
    this.escalate(step, `subido tras rechazo (vuelta ${step.round})`);
    step.status = 'waiting';
    this.emit('step', step);
    for (const id of alsoReset) {
      const other = this.mustStep(id);
      if (other.status === 'running') throw new Error(`No se puede reiniciar un paso en ejecución: ${id}`);
      other.status = 'waiting';
      other.verdict = null;
      other.attempt = 0;
      this.emit('step', other);
    }
    this.tick();
  }

  failTask(taskId: string, error: string): void {
    const task = this.mustTask(taskId);
    if (task.status !== 'active') return;
    task.status = 'failed';
    task.error = error;
    this.emit('task', task);
  }

  private escalate(step: Step, reason: string): void {
    const up = nextTier(step.model);
    if (!up) return;
    step.modelReason = `${up}: ${reason} (antes ${step.model})`;
    step.model = up;
  }

  private tick(): void {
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

  private start(step: Step): void {
    const task = this.mustTask(step.taskId);
    step.status = 'running';
    step.attempt += 1;
    step.startedAt = Date.now();
    step.finishedAt = null;
    step.lastActivity = '';
    this.running.add(step.id);
    this.emit('step', step);

    const ctx = {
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

    if (!result.ok) {
      step.error = result.error ?? 'fallo sin detalle';
      if (step.attempt < this.opts.maxAttempts) {
        this.escalate(step, `subido tras fallo (intento ${step.attempt})`);
        step.status = 'queued';
        this.emit('step', step);
      } else {
        step.status = 'failed';
        this.emit('step', step);
        this.failTask(step.taskId, `${step.title} falló: ${step.error}`);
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
    if (!s) throw new Error(`Paso desconocido: ${id}`);
    return s;
  }

  private mustTask(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`Tarea desconocida: ${id}`);
    return t;
  }
}
