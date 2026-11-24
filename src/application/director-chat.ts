import type { ChatMessage } from '../infrastructure/db.ts';
import { askDirector, type DirectorAction } from './director.ts';
import type { Pool } from './pool/pool.ts';

export const DEFAULT_REJECTION = 'The user asked for it to be redone.';

/** What the chat tells whoever is listening (the board, over live events). */
export type ChatEvent =
  | { type: 'chat'; message: ChatMessage }
  | { type: 'director'; busy: boolean };

export interface DirectorChat {
  /** True while the Director is answering. */
  readonly busy: boolean;
  /** Handles a user message. Messages are processed one at a time, in order. */
  send(text: string, activeProject: string | null): void;
}

export function createDirectorChat(pool: Pool, publish: (event: ChatEvent) => void): DirectorChat {
  const { store } = pool;
  let busy = false;
  let queue: Promise<void> = Promise.resolve();

  function say(from: ChatMessage['from'], text: string): void {
    publish({ type: 'chat', message: store.addChat(from, text) });
  }

  async function perform(action: DirectorAction, activeProject: string | null): Promise<string | null> {
    switch (action.type) {
      case 'create_task':
        if (action.kind) {
          pool.createTask({
            repo: activeProject ?? '',
            prompt: action.description,
            gates: action.approve_spec ? ['spec'] : [],
            kind: action.kind,
            sources: action.sources,
          });
          return null;
        }
        if (!activeProject) return 'I did not create the task: pick a project first.';
        pool.createTask({
          repo: activeProject,
          prompt: action.description,
          gates: action.approve_spec ? ['spec'] : [],
        });
        return null;
      case 'cancel':
        pool.cancelTask(action.task);
        return null;
      case 'resume':
        pool.resumeTask(action.task);
        return null;
      case 'approve':
        await pool.approveStep(action.step);
        return null;
      case 'reject':
        pool.rejectStep(action.step, action.reason ?? DEFAULT_REJECTION);
        return null;
    }
  }

  return {
    get busy() {
      return busy;
    },

    send(text, activeProject) {
      say('user', text);
      queue = queue.then(async () => {
        busy = true;
        publish({ type: 'director', busy: true });
        try {
          const reply = await askDirector(pool, store.chat(12), activeProject);
          let note: string | null = null;
          if (reply.action) {
            try {
              note = await perform(reply.action, activeProject);
            } catch (err) {
              note = `I could not do it: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
          say('director', [reply.text, note].filter(Boolean).join('\n\n') || 'Done.');
        } catch (err) {
          say('director', `I could not reply: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          busy = false;
          publish({ type: 'director', busy: false });
        }
      });
    },
  };
}
