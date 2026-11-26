import type { ChatMessage } from '../infrastructure/db.ts';
import { readEntry, writeEntry } from '../infrastructure/knowledge.ts';
import { askDirector, askDirectorAboutDocument, type DirectorAction } from './director.ts';
import type { Pool } from './pool/pool.ts';

export const DEFAULT_REJECTION = 'The user asked for it to be redone.';

/** What the chat tells whoever is listening (the board, over live events). */
export type ChatEvent =
  | { type: 'chat'; message: ChatMessage }
  | { type: 'director'; busy: boolean; taskId?: string }
  /** A message in a task or document conversation that was not about it: it is deleted. */
  | { type: 'chat-removed'; id: number; taskId: string }
  /** A line shown in a task or document conversation only; it is not kept. */
  | { type: 'task-chat-note'; taskId: string; text: string }
  /** The Director rewrote an approved document. */
  | { type: 'document-updated'; key: string; file: string };

/**
 * The thread key of a document conversation. Threads are keyed by the `taskId` field
 * of the chat, so the key carries a prefix no task id can have and never mixes with one.
 */
export const documentThread = (key: string, file: string) => `doc:${key}/${file}`;

/** What the user is told when a message in a document conversation is not about the document. */
export const documentChatNote = (title: string) =>
  `We're talking about the document "${title}". Ask me about it, or close the chat.`;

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
  /** Handles a user message in the conversation about one approved document, where the Director can rewrite it. */
  sendAboutDocument(text: string, key: string, file: string): void;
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

  /** The Director's answer in a document conversation: advice, or a rewrite once the user agreed. */
  function answerAboutDocument(key: string, file: string, userMessage: ChatMessage, reply: Awaited<ReturnType<typeof askDirector>>): void {
    const thread = documentThread(key, file);
    if (reply.action?.type === 'off_topic') {
      store.removeChat(userMessage.id);
      publish({ type: 'chat-removed', id: userMessage.id, taskId: thread });
      publish({ type: 'task-chat-note', taskId: thread, text: documentChatNote(file) });
      return;
    }
    if (reply.action?.type === 'update_document') {
      let note: string;
      try {
        if (!writeEntry(pool.knowledgeDir, key, file, reply.action.markdown)) throw new Error('the document is no longer there');
        publish({ type: 'document-updated', key, file });
        note = 'I updated the document.';
      } catch (err) {
        note = `I could not update the document: ${err instanceof Error ? err.message : String(err)}`;
      }
      say('director', [reply.text, note].filter(Boolean).join('\n\n'), thread);
      return;
    }
    say('director', reply.text || 'I have nothing to add.', thread);
  }

  async function perform(action: DirectorAction, activeProject: string | null): Promise<string | null> {
    switch (action.type) {
      case 'create_task':
        if (action.kind === 'plan') {
          if (!activeProject) return 'I did not create the task: pick a project first.';
          pool.createTask({ repo: activeProject, prompt: action.description, gates: action.approve_spec ? ['spec'] : [], kind: 'plan' });
          return null;
        }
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
      case 'off_topic': // only meaningful in a task or document conversation
      case 'update_spec':
      case 'update_document':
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

    sendAboutDocument(text, key, file) {
      const thread = documentThread(key, file);
      const userMessage = say('user', text, thread);
      queue = queue.then(async () => {
        publish({ type: 'director', busy: true, taskId: thread });
        try {
          // Read at the moment of answering, so the Director sees the latest text after an earlier rewrite.
          const markdown = readEntry(pool.knowledgeDir, key, file);
          if (markdown === null) throw new Error('the document is no longer there');
          answerAboutDocument(key, file, userMessage, await askDirectorAboutDocument(pool, store.chat(12, thread), markdown));
        } catch (err) {
          say('director', `I could not reply: ${err instanceof Error ? err.message : String(err)}`, thread);
        } finally {
          publish({ type: 'director', busy: false, taskId: thread });
        }
      });
    },
  };
}
