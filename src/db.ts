import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Scheduler } from './scheduler.ts';
import type { Step, Task } from './types.ts';

export interface ChatMessage {
  id: number;
  ts: number;
  from: 'user' | 'director';
  text: string;
}

/** Cómo se presenta un agente en el tablero. No cambia sus instrucciones. */
export interface AgentProfile {
  name: string;
  /** Semilla a partir de la cual se dibuja el avatar. */
  avatar: string;
  description: string;
}

export interface Store {
  /** Guarda cada cambio del planificador al momento. */
  attach(scheduler: Scheduler): void;
  /** Carga el historial de tareas. Las que quedaron a medias se marcan como interrumpidas. */
  restore(scheduler: Scheduler): void;
  addChat(from: ChatMessage['from'], text: string): ChatMessage;
  chat(limit?: number): ChatMessage[];
  addProject(path: string): void;
  projects(): string[];
  /** Perfiles personalizados por el usuario, por nombre de rol. */
  profiles(): Record<string, AgentProfile>;
  setProfile(role: string, profile: AgentProfile): void;
  /** Resumen de resultados pasados por rol y modelo, para que el Priorizador elija mejor. */
  history(): string;
  /** Relación entre tareas de ClickUp y tareas del pool. */
  linkClickUp(clickupId: string, taskId: string): void;
  clickUpTask(clickupId: string): string | null;
}

export function openStore(file: string): Store {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS steps (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
      task_id TEXT NOT NULL, step_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_task ON events (task_id, id);
    CREATE TABLE IF NOT EXISTS chat (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (path TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS agents (role TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, task_id TEXT NOT NULL, role TEXT NOT NULL,
      step_key TEXT NOT NULL, initial_model TEXT NOT NULL, final_model TEXT NOT NULL, effort TEXT NOT NULL,
      rounds INTEGER NOT NULL, cost REAL NOT NULL, task_status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS clickup_links (clickup_id TEXT PRIMARY KEY, task_id TEXT NOT NULL);
  `);

  const saveTask = db.prepare('INSERT OR REPLACE INTO tasks (id, status, data) VALUES (?, ?, ?)');
  const saveStep = db.prepare('INSERT OR REPLACE INTO steps (id, task_id, status, data) VALUES (?, ?, ?, ?)');
  const addEvent = db.prepare('INSERT INTO events (ts, task_id, step_id, type, payload) VALUES (?, ?, ?, ?, ?)');
  const putTask = (t: Task) => saveTask.run(t.id, t.status, JSON.stringify(t));
  const putStep = (s: Step) => saveStep.run(s.id, s.taskId, s.status, JSON.stringify(s));

  return {
    attach(scheduler) {
      scheduler.on('step', (step: Step) => {
        putStep(step);
        const task = scheduler.tasks.get(step.taskId);
        if (task) putTask(task);
        addEvent.run(Date.now(), step.taskId, step.id, 'step', JSON.stringify({
          status: step.status, model: step.model, effort: step.effort, round: step.round,
          attempt: step.attempt, waitingOn: scheduler.waitingOn(step).map((s) => s.key),
        }));
      });
      scheduler.on('activity', (step: Step, text: string) => {
        addEvent.run(Date.now(), step.taskId, step.id, 'activity', JSON.stringify({ text }));
      });
      const addOutcome = db.prepare(
        `INSERT INTO outcomes (ts, task_id, role, step_key, initial_model, final_model, effort, rounds, cost, task_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      scheduler.on('task', (task: Task) => {
        putTask(task);
        addEvent.run(Date.now(), task.id, null, 'task', JSON.stringify({ status: task.status, error: task.error }));
        // Al terminar una tarea se guarda cómo le fue a cada paso, para el historial.
        if (task.status === 'done' || task.status === 'failed') {
          for (const s of scheduler.stepsOf(task.id)) {
            if (s.status === 'skipped' || s.key === 'triage' || (s.parts?.length && s.round === 0)) continue;
            addOutcome.run(Date.now(), task.id, s.role, s.key, s.initialModel ?? s.model, s.model, s.effort,
              s.round, s.costUsd, task.status);
          }
        }
      });
    },

    restore(scheduler) {
      const interrupted = new Set<string>();
      for (const row of db.prepare('SELECT data FROM tasks').all()) {
        const task = JSON.parse(String(row.data)) as Task;
        if (task.status === 'active') {
          task.status = 'interrupted';
          task.error = 'Interrumpida: el servidor se cerró mientras la tarea estaba en curso. Puedes reanudarla.';
          interrupted.add(task.id);
          putTask(task);
        }
        scheduler.tasks.set(task.id, task);
      }
      for (const row of db.prepare('SELECT data FROM steps').all()) {
        const step = JSON.parse(String(row.data)) as Step;
        if (interrupted.has(step.taskId) && step.status === 'running') {
          step.status = 'failed';
          step.error = 'Interrumpido al cerrarse el servidor.';
          putStep(step);
        }
        scheduler.steps.set(step.id, step);
      }
    },

    addChat(from, text) {
      const ts = Date.now();
      const { lastInsertRowid } = db.prepare('INSERT INTO chat (ts, sender, text) VALUES (?, ?, ?)').run(ts, from, text);
      return { id: Number(lastInsertRowid), ts, from, text };
    },

    chat(limit = 200) {
      const rows = db.prepare('SELECT id, ts, sender, text FROM chat ORDER BY id DESC LIMIT ?').all(limit);
      return rows.reverse().map((r) => ({
        id: Number(r.id), ts: Number(r.ts), from: String(r.sender) as ChatMessage['from'], text: String(r.text),
      }));
    },

    addProject(path) {
      db.prepare('INSERT OR IGNORE INTO projects (path, added_at) VALUES (?, ?)').run(path, Date.now());
    },

    projects() {
      return db.prepare('SELECT path FROM projects ORDER BY added_at').all().map((r) => String(r.path));
    },

    profiles() {
      const out: Record<string, AgentProfile> = {};
      for (const row of db.prepare('SELECT role, data FROM agents').all()) {
        out[String(row.role)] = JSON.parse(String(row.data)) as AgentProfile;
      }
      return out;
    },

    history() {
      const rows = db.prepare(`
        SELECT role, initial_model AS model, COUNT(*) AS n,
               SUM(CASE WHEN final_model <> initial_model THEN 1 ELSE 0 END) AS escalated,
               AVG(cost) AS cost
        FROM (SELECT * FROM outcomes ORDER BY id DESC LIMIT 300)
        GROUP BY role, initial_model ORDER BY role, initial_model`).all();
      return rows
        .map((r) => `- ${r.role} empezando con ${r.model}: ${r.n} pasos, ${r.escalated} tuvieron que subir de modelo, ` +
          `costo medio $${Number(r.cost).toFixed(3)}`)
        .join('\n');
    },

    linkClickUp(clickupId, taskId) {
      db.prepare('INSERT OR REPLACE INTO clickup_links (clickup_id, task_id) VALUES (?, ?)').run(clickupId, taskId);
    },

    clickUpTask(clickupId) {
      const row = db.prepare('SELECT task_id FROM clickup_links WHERE clickup_id = ?').get(clickupId);
      return row ? String(row.task_id) : null;
    },

    setProfile(role, profile) {
      db.prepare('INSERT OR REPLACE INTO agents (role, data) VALUES (?, ?)').run(role, JSON.stringify(profile));
    },
  };
}
