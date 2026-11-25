# Talk to the Director about a failed task

Status: awaiting approval. Size: small-to-medium change (short design).

## Intent and why

When a task fails, the user wants to decide what to do next (Reprocess, Resume, cancel, change the request) by
talking it through with the Director, who already knows the whole team. The conversation is about that one task.

## Goals

- A **Talk to Director** button on `failed` tasks opens a task dialog with a conversation about that task only.
- The Director sees the task's failure comments: the task error, the error of the step that crashed, and the reports
  of the checks that rejected the work (the same comments Reprocess uses).
- The Director advises and runs nothing, with one exception (added after the first version): once the user
  agrees in the conversation, it can **rewrite the task's specification** (the `spec` step's output). It sends the
  complete new text between `<updated_spec>` tags; the system replaces the spec of a `failed` task. It never
  restarts the task: the user still presses Reprocess or Resume, and the development and checks that run next read
  the new spec. What was derived from the old spec (research, technical design) is not redone.
- A message outside the task's context is not answered and not kept: the user sees a fixed line saying we are
  talking about this task.

## Non-goals / anti-goals

- No other actions from the Director here (no reprocess, resume, cancel, approve, create): they are ignored.
  The user presses the buttons.
- The global chat does not change, and does not show or speak the task conversations.
- Not a general assistant: a conversation that drifts away from the task must not leak into the Director's context.

## Approaches

1. **Task-scoped thread in the existing chat** (chosen): `chat` gets a nullable `task_id`; `askDirector` and
   `send` take an optional `taskId`. Reuses the Director role, queue, persistence and live events.
2. A separate Director session/service per task: more isolation, but duplicates the queue, storage and events for
   no second variant that exists today.
3. Reuse the global chat and tag the task in each message: the global thread would mix topics and the Director
   would carry unrelated history into the task.

Design patterns
- Forces: the scope (global vs one task), the context given to the Director and the actions allowed vary; the
  Director run, the queue, the persistence and the live events stay the same.
- Pattern: none. An optional `taskId` parameter is enough; there is no second variant to justify a strategy.
- Cost accepted: one nullable column and a few `if (taskId)` branches in the chat code.
- Considered and rejected: a Director subclass or strategy per scope (inheritance for one variant).

## Design

**Data.** `chat.task_id TEXT NULL` (added to existing databases when missing). Global reads and `clearChat` only
touch rows with `task_id IS NULL`. `ChatMessage` gains optional `taskId`.

**Director (task scope).** The prompt gets, instead of the whole team state, a task section: title, prompt,
status, task error, each step with its state, the error of the step that crashed, and the full reports of the
checks that rejected, followed by the last 12 messages of that task's thread. Extra rules for the role in this
scope: advise only, no action blocks; if the message is not about this task, answer with the single block
`{"type":"off_topic"}`. Any other action the model emits is ignored.

**Off-topic.** When the reply is `off_topic`, the system stores the user's message as hidden (it is not shown after
a reload and never enters the Director's context) and shows the fixed line "We're talking about the failed task
<title>. Ask me about it, or close this window." as a system-style Director message that is not stored in the
context either.

**API.** `POST /api/tasks/:id/chat` `{text}` (202; only for a `failed` task, 404 for an unknown one) and
`GET /api/tasks/:id/chat` (the thread). Live updates reuse the event hub: `chat` events carry `taskId`; the global
chat ignores them, and the busy indicator is per task.

**UI.** `Talk to Director` button on failed tasks opens a new dialog: task title and error on top, the thread,
a textarea with Send, and **Reprocess** and **Resume** buttons (my call: they put the decision next to the
conversation; they reuse `taskAction`). Task replies are not read aloud.

## Left to the builder

Exact wording of the Director's task rules, dialog styling (follow the existing dialogs), the schema migration
mechanism of `db.ts`, and tests: the prompt carries the failure comments, an off-topic message is dropped and
shown with the fixed line, threads of two tasks and the global chat stay isolated.
