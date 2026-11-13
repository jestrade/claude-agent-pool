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
      scheduler.on('task', (task: Task) => {
        putTask(task);
        addEvent.run(Date.now(), task.id, null, 'task', JSON.stringify({ status: task.status, error: task.error }));
      });
    },

    restore(scheduler) {
      const interrupted = new Set<string>();
      for (const row of db.prepare('SELECT data FROM tasks').all()) {
        const task = JSON.parse(String(row.data)) as Task;
        if (task.status === 'active') {
          task.status = 'failed';
          task.error = 'Interrumpida: el servidor se cerró mientras la tarea estaba en curso.';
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

    setProfile(role, profile) {
      db.prepare('INSERT OR REPLACE INTO agents (role, data) VALUES (?, ?)').run(role, JSON.stringify(profile));
    },
  };
}
