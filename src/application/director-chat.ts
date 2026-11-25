import type { ChatMessage } from '../infrastructure/db.ts';
import { askDirector, type DirectorAction } from './director.ts';
import type { Pool } from './pool/pool.ts';

export const DEFAULT_REJECTION = 'The user asked for it to be redone.';

/** What the chat tells whoever is listening (the board, over live events). */
export type ChatEvent =
  | { type: 'chat'; message: ChatMessage }
  | { type: 'director'; busy: boolean; taskId?: string }
  /** A task conversation message that was not about the task: it is deleted. */
  | { type: 'chat-removed'; id: number; taskId: string }
  /** A line shown in a task conversation only; it is not kept. */
  | { type: 'task-chat-note'; taskId: string; text: string };

/** What the user is told when a message in a task conversation is not about the task. */
export const taskChatNote = (title: string) =>
  `We're talking about the failed task "${title}". Ask me about it, or close this window.`;

export interface DirectorChat {
  /** True while the Director is answering the global chat (task conversations do not count). */
  readonly busy: boolean;
  /**
   * Handles a user message. Messages are processed one at a time, in order. With a
   * `taskId` the message belongs to that task's conversation, where the Director advises and can rewrite the specification.
   */
  send(text: string, activeProject: string | null, taskId?: string): void;
}

export function createDirectorChat(pool: Pool, publish: (event: ChatEvent) => void): DirectorChat {
  const { store } = pool;
  let busy = false;
  let queue: Promise<void> = Promise.resolve();

  function say(from: ChatMessage['from'], text: string, taskId?: string): ChatMessage {
    const message = store.addChat(from, text, taskId);
    publish({ type: 'chat', message });
    return message;
  }

  /** The Director's answer in a task conversation: advice only, so any action is ignored. */
  function answerAboutTask(taskId: string, userMessage: ChatMessage, reply: Awaited<ReturnType<typeof askDirector>>): void {
    if (reply.action?.type === 'off_topic') {
      store.removeChat(userMessage.id);
      publish({ type: 'chat-removed', id: userMessage.id, taskId });
      const title = pool.scheduler.tasks.get(taskId)?.title ?? taskId;
      publish({ type: 'task-chat-note', taskId, text: taskChatNote(title) });
      return;
    }
    if (reply.action?.type === 'update_spec') {
      let note: string;
      try {
        pool.updateSpec(taskId, reply.action.spec);
        note = 'I updated the specification. Press Reprocess or Resume to continue with it.';
      } catch (err) {
        note = `I could not update the specification: ${err instanceof Error ? err.message : String(err)}`;
      }
      say('director', [reply.text, note].filter(Boolean).join('\n\n'), taskId);
      return;
    }
    // Any other action is ignored: the rest of the decision is the user's, with the buttons.
    say('director', reply.text || 'I have nothing to add.', taskId);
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
      case 'off_topic': // only meaningful in a task conversation
      case 'update_spec':
        return null;
    }
  }

  return {
    get busy() {
      return busy;
    },

    send(text, activeProject, taskId) {
      const userMessage = say('user', text, taskId);
      const scope = taskId ? { taskId } : {};
      queue = queue.then(async () => {
        if (!taskId) busy = true;
        publish({ type: 'director', busy: true, ...scope });
        try {
          const reply = await askDirector(pool, store.chat(12, taskId), activeProject, taskId);
          if (taskId) return answerAboutTask(taskId, userMessage, reply);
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
          say('director', `I could not reply: ${err instanceof Error ? err.message : String(err)}`, taskId);
        } finally {
          if (!taskId) busy = false;
          publish({ type: 'director', busy: false, ...scope });
        }
      });
    },
  };
}
