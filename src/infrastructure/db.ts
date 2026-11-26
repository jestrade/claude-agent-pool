import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Scheduler } from '../domain/scheduler.ts';
import type { Step, Task } from '../domain/types.ts';

export interface ChatMessage {
  id: number;
  ts: number;
  from: 'user' | 'director';
  text: string;
  /** The task whose thread this message belongs to; absent in the global chat. */
  taskId?: string;
}

/** How an agent is presented on the board. It does not change its instructions. */
export interface AgentProfile {
  name: string;
  /** Id of the agent's pixel-art character (public/office/characters). */
  avatar: string;
  description: string;
}

export interface Store {
  /** Saves every scheduler change as it happens. */
  attach(scheduler: Scheduler): void;
  /** Loads the task history. Tasks left halfway are marked as interrupted. */
  restore(scheduler: Scheduler): void;
  addChat(from: ChatMessage['from'], text: string, taskId?: string): ChatMessage;
  /** The latest messages of the global chat, or of one task's thread when `taskId` is given. */
  chat(limit?: number, taskId?: string): ChatMessage[];
  removeChat(id: number): void;
  /** Deletes the global conversation with the Director; the task threads stay. */
  clearChat(): void;
  addProject(path: string): void;
  projects(): string[];
  /** Profiles customized by the user, by role name. */
  profiles(): Record<string, AgentProfile>;
  setProfile(role: string, profile: AgentProfile): void;
  /** Summary of past results by role and model, so the Prioritizer chooses better. */
  history(): string;
  /** Link between ClickUp tasks and pool tasks. */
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
  // Databases created before the task threads have no task_id column.
  if (!db.prepare('PRAGMA table_info(chat)').all().some((c) => c.name === 'task_id')) {
    db.exec('ALTER TABLE chat ADD COLUMN task_id TEXT');
  }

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
      const dropTask = (id: string) => {
        db.prepare('DELETE FROM steps WHERE task_id = ?').run(id);
        db.prepare('DELETE FROM events WHERE task_id = ?').run(id);
        db.prepare('DELETE FROM chat WHERE task_id = ?').run(id);
        db.prepare('DELETE FROM clickup_links WHERE task_id = ?').run(id);
        db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      };
      scheduler.on('task-deleted', dropTask);
      const addOutcome = db.prepare(
        `INSERT INTO outcomes (ts, task_id, role, step_key, initial_model, final_model, effort, rounds, cost, task_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      scheduler.on('task', (task: Task) => {
        putTask(task);
        addEvent.run(Date.now(), task.id, null, 'task', JSON.stringify({ status: task.status, error: task.error }));
        // When a task ends, record how each step did, for the history.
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
          task.error = 'Interrupted: the server stopped while the task was running. You can resume it.';
          interrupted.add(task.id);
          putTask(task);
        }
        scheduler.tasks.set(task.id, task);
      }
      for (const row of db.prepare('SELECT data FROM steps').all()) {
        const step = JSON.parse(String(row.data)) as Step;
        if (interrupted.has(step.taskId) && step.status === 'running') {
          step.status = 'failed';
          step.error = 'Interrupted when the server stopped.';
          putStep(step);
        }
        scheduler.steps.set(step.id, step);
      }
    },

    addChat(from, text, taskId) {
      const ts = Date.now();
      const { lastInsertRowid } = db
        .prepare('INSERT INTO chat (ts, sender, text, task_id) VALUES (?, ?, ?, ?)')
        .run(ts, from, text, taskId ?? null);
      return { id: Number(lastInsertRowid), ts, from, text, ...(taskId ? { taskId } : {}) };
    },

    chat(limit = 200, taskId) {
      const rows = taskId
        ? db.prepare('SELECT id, ts, sender, text, task_id FROM chat WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(taskId, limit)
        : db.prepare('SELECT id, ts, sender, text, task_id FROM chat WHERE task_id IS NULL ORDER BY id DESC LIMIT ?').all(limit);
      return rows.reverse().map((r) => ({
        id: Number(r.id), ts: Number(r.ts), from: String(r.sender) as ChatMessage['from'], text: String(r.text),
        ...(r.task_id ? { taskId: String(r.task_id) } : {}),
      }));
    },

    removeChat(id) {
      db.prepare('DELETE FROM chat WHERE id = ?').run(id);
    },

    clearChat() {
      db.prepare('DELETE FROM chat WHERE task_id IS NULL').run();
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

    history() {
      const rows = db.prepare(`
        SELECT role, initial_model AS model, COUNT(*) AS n,
               SUM(CASE WHEN final_model <> initial_model THEN 1 ELSE 0 END) AS escalated,
               AVG(cost) AS cost
        FROM (SELECT * FROM outcomes ORDER BY id DESC LIMIT 300)
        GROUP BY role, initial_model ORDER BY role, initial_model`).all();
      return rows
        .map((r) => `- ${r.role} starting with ${r.model}: ${r.n} steps, ${r.escalated} had to be escalated, ` +
          `average cost $${Number(r.cost).toFixed(3)}`)
        .join('\n');
    },

    linkClickUp(clickupId, taskId) {
      db.prepare('INSERT OR REPLACE INTO clickup_links (clickup_id, task_id) VALUES (?, ?)').run(clickupId, taskId);
    },

    clickUpTask(clickupId) {
      const row = db.prepare('SELECT task_id FROM clickup_links WHERE clickup_id = ?').get(clickupId);
      return row ? String(row.task_id) : null;
    },
  };
}
