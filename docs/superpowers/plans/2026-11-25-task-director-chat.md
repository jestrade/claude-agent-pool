# Talk to the Director about a failed task — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A failed task gets a dialog where the user talks with the Director about that task only; the Director advises and never acts.

**Architecture:** `chat` rows get an optional `task_id`; `askDirector` and the chat service take an optional `taskId` that switches the prompt (task comments instead of team state, advise-only rules) and keeps threads isolated. The HTTP layer adds two routes; the board adds a dialog that listens to the existing live events.

**Tech Stack:** Node ≥ 22.18 (native TypeScript, `node:sqlite`, `node:test`), plain-JS browser UI in `public/`.

**Spec:** `docs/superpowers/specs/2026-11-25-task-director-chat-design.md`

## Global Constraints

- All code, comments, UI text and the fixed off-topic line are in English.
- No pattern is introduced: an optional `taskId` parameter, no Director subclass or strategy.
- The global chat (`/api/chat`, `state.chat`, speech, Clear chat) behaves exactly as today.
- In task scope the Director's actions are ignored, except `off_topic`.
- Off-topic fixed line (exact): `We're talking about the failed task "<title>". Ask me about it, or close this window.`
- Commits only when the user asks; each task ends with a checkpoint (`npm run typecheck`, `npm test`) and the message to use if a commit is requested.
- Known sandbox failure unrelated to this work: `test/knowledge.test.ts` "approving an advisory task…" fails with EPERM on `/Users/Shared`; ignore it.

## Review Focus

- A database created before this change (no `task_id` column) must open and keep its global messages → test in Task 1.
- Task messages must never appear in the global chat snapshot, and Clear chat must not delete task threads → test in Task 1.
- An off-topic message must not reach the Director's later prompts → test in Task 3.
- If the model emits an action in task scope (`cancel`, `resume`, …) nothing runs and the task is unchanged → test in Task 3.
- Posting to an unknown task (404), to a task that is not failed (409) or with empty text (400) must not call the Director → test in Task 4.

---

### Task 1: Task-scoped chat storage

**Files:**
- Modify: `src/infrastructure/db.ts` (ChatMessage, Store, `openStore`)
- Modify: `test/helpers.ts`, `test/pool.test.ts:15` (move `answer` into helpers and export it)
- Create: `test/task-chat.test.ts`

**Interfaces:**
- Produces: `ChatMessage.taskId?: string`; `Store.addChat(from, text, taskId?: string): ChatMessage`; `Store.chat(limit?: number, taskId?: string): ChatMessage[]` (no `taskId` = global rows only, `task_id IS NULL`); `Store.removeChat(id: number): void`; `Store.clearChat()` deletes global rows only. Test helper `answer(key: string): StepResult` exported from `test/helpers.ts`.

- [ ] **Step 1: Move `answer` from `test/pool.test.ts` to `test/helpers.ts`** (export it, import it in `pool.test.ts`). Run `npm test`; same results as before.
- [ ] **Step 2: Write failing tests in `test/task-chat.test.ts`** (use `openStore(':memory:')`):
  - `'task threads are separate from each other and from the global chat'`: add a global message and one message in task `a` and one in `b`; `chat()` returns only the global one, `chat(12, 'a')` only a's, and every returned message has the right `taskId` (undefined for global).
  - `'clearChat leaves the task threads'`: after `clearChat()`, `chat()` is `[]` and `chat(12, 'a')` still has its message.
  - `'removeChat deletes one message'`.
  - `'a database from before task threads opens and keeps its messages'`: create a file DB in a temp dir with `node:sqlite` using the old `chat` table (no `task_id`), insert one row, then `openStore(file)`; `chat()` returns that row and `addChat('user', 'x', 't1')` works.
- [ ] **Step 3: Run `node --disable-warning=ExperimentalWarning --test test/task-chat.test.ts`; expect FAIL** (types/methods missing).
- [ ] **Step 4: Implement in `db.ts`.** After the `CREATE TABLE` block, add the column when `PRAGMA table_info(chat)` lacks `task_id` (`ALTER TABLE chat ADD COLUMN task_id TEXT`); also add the new `CREATE TABLE` definition's `task_id TEXT`. Queries filter `task_id IS NULL` or `task_id = ?`; rows map `taskId` only when not null.
- [ ] **Step 5: Run the file again, then `npm run typecheck && npm test`; expect PASS** (aside from the known sandbox failure).
- [ ] **Step 6: Checkpoint.** Commit message if asked: `Store chat messages per task`.

### Task 2: The Director in task scope

**Files:**
- Modify: `src/application/director.ts`, `src/application/pool/types.ts` (add `agent: AgentFn` to `Pool`), `src/application/pool/pool.ts` (set `pool.agent = agent`)
- Test: `test/task-chat.test.ts`

**Interfaces:**
- Consumes: `Store.chat(limit, taskId)` from Task 1.
- Produces: `DirectorAction` gains `{ type: 'off_topic' }` and `parseDirectorReply` parses `{"type":"off_topic"}`; `describeTask(pool: Pool, taskId: string): string`; `askDirector(pool, history, activeProject, taskId?: string): Promise<DirectorReply>`, which calls `pool.agent` (not `runClaude`) so tests can inject it.

- [ ] **Step 1: Write failing tests.** Helper in the test file: `failedTask()` builds `createPool({ root: ROOT, dbFile: ':memory:', run, agent })` where `run` returns `ok(REJECTED('query() leaks the connection'))` for `review`, `ok(triage())` for `triage` and `answer(key)` otherwise, and waits for `whenFinished` to be `failed`; `agent` is a recording stub.
  - `'describeTask lists the failure comments'`: the text contains the task title, `task.error`, the reviewer's report (`query() leaks the connection`) and each step's state.
  - `'parseDirectorReply reads off_topic'`: `parseDirectorReply('x\n```action\n{"type":"off_topic"}\n```')` gives `action: { type: 'off_topic' }`.
  - `'askDirector in task scope sends the task and its thread, not the team state'`: the stub's received prompt contains the report text and the advise-only rules, and does not contain `Registered projects:`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.** `describeTask`: title, prompt, status, `task.error`, one line per step (name, state; for a failed step its `error`), then for each check with `verdict === 'rejected'` its report (`step.output`) capped at 6000 characters (my call). Task-scope prompt = a `TASK_RULES` constant (advise only; never emit an action block except `{"type":"off_topic"}` for a message not about this task; plain text, brief) + `describeTask` + the conversation (same last-12 format). Global scope keeps today's prompt unchanged.
- [ ] **Step 4: Run tests and `npm run typecheck`; expect PASS.**
- [ ] **Step 5: Checkpoint.** `Let the Director discuss one task`.

### Task 3: Task messages in the chat service

**Files:**
- Modify: `src/application/director-chat.ts`
- Test: `test/task-chat.test.ts`

**Interfaces:**
- Consumes: `askDirector(..., taskId)`, `Store.addChat/chat/removeChat`.
- Produces: `DirectorChat.send(text: string, activeProject: string | null, taskId?: string): void`; `taskChatNote(title: string): string` returning the exact fixed line; `ChatEvent` gains `{ type: 'chat-removed'; id: number; taskId: string }`, `{ type: 'task-chat-note'; taskId: string; text: string }`, and `{ type: 'director'; busy: boolean; taskId?: string }`. `DirectorChat.busy` stays true only while a **global** message is being answered.

- [ ] **Step 1: Write failing tests** with `createDirectorChat(pool, events.push)` and a stub agent:
  - `'a task message is stored in its thread and the reply is too'`: after the stub replies `Try Reprocess.`, `store.chat(12, id)` holds both, `store.chat()` is empty, and the published `chat` events carry `message.taskId`.
  - `'an off-topic message is removed, announced with the fixed line, and never reaches the Director again'`: stub replies with the `off_topic` block; the thread is empty, a `chat-removed` and a `task-chat-note` event with `taskChatNote(title)` were published, and a second message's prompt (captured by the stub) does not contain the first text.
  - `'actions in task scope are ignored'`: stub replies with a `cancel` or `resume` block for the task; the task status is unchanged and the reply text is stored.
  - `'a Director failure is shown in the thread'`: stub returns `fail('boom')`; the thread's last message is from the Director and contains `boom`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement.** `send` stores the user message with `taskId`, then, in the same promise queue, asks with `store.chat(12, taskId)`. Task scope never calls `perform`. `off_topic` → `store.removeChat(userMessage.id)`, publish `chat-removed` and `task-chat-note`; otherwise store the Director reply with `taskId`. The `director` busy events carry `taskId`; the `busy` getter ignores task runs.
- [ ] **Step 4: Run tests and typecheck; expect PASS.**
- [ ] **Step 5: Checkpoint.** `Answer task messages without acting`.

### Task 4: HTTP routes

**Files:**
- Create: `src/interfaces/http/routes/task-chat.ts`
- Modify: `src/interfaces/server.ts` (register `...taskChatRoutes(ctx)`)
- Test: `test/task-chat.test.ts`

**Interfaces:**
- Consumes: `AppContext` (`pool`, `chat`), `DirectorChat.send`.
- Produces: `taskChatRoutes(ctx: AppContext): Route[]` with `POST /^\/api\/tasks\/([^/]+)\/chat$/` (body `{ text }`: 400 empty, 404 unknown task, 409 `Only a failed task can be discussed with the Director` unless `task.status === 'failed'`, else 202 `{ ok: true }`) and `GET` of the same path (404 unknown, else 200 `{ messages }` from `store.chat(200, id)`).

- [ ] **Step 1: Write failing tests.** A small `call(routes, method, path, body)` helper in the test file finds the matching route and runs `handle` with a fake `res` that records `writeHead` status and the `end` body. Cases: unknown task → 404, empty text → 400, active task → 409 (none of the three calls `chat.send`, checked with a spy), failed task → 202 and the message appears in `GET`.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement the two routes** following `routes/tasks.ts` (decode the id; reuse `json`). Register them in `server.ts` next to the other route groups.
- [ ] **Step 4: Run tests and typecheck; expect PASS.**
- [ ] **Step 5: Checkpoint.** `Add the task chat endpoints`.

### Task 5: Task dialog in the board

**Files:**
- Modify: `public/index.html` (add `<dialog id="task-chat-dialog"><div id="task-chat-body"></div></dialog>`), `public/style.css` (width `min(640px, 94vw)`; reuse `.msg`, `.msg-row`), `public/app.js`

**Interfaces:**
- Consumes: `GET`/`POST /api/tasks/:id/chat` and the live events `chat` (with `message.taskId`), `chat-removed`, `task-chat-note`, `director` (with `taskId`), `task`.
- Produces: `openTaskChat(taskId)`, `renderTaskChat()`, `state.taskChats: Map<taskId, { messages, notes, busy }>`.

- [ ] **Step 1: Button.** In `renderTask`, next to Reprocess, a `Talk to Director` button on `failed` tasks that calls `openTaskChat(task.id)`.
- [ ] **Step 2: Dialog.** `openTaskChat` loads the thread with `GET`, then shows: header (task title, Close), the task error, the thread (user and Director bubbles like the global chat, notes in the muted style), a typing hint while `busy`, a textarea with Send, and **Reprocess** and **Resume** buttons that call `taskAction` and close the dialog. Send posts `{ text }` and shows server errors with `alert`, as the rest of the board does.
- [ ] **Step 3: Live events.** In the SSE handler: a `chat` event with `message.taskId` goes only to that task's thread (never `state.chat`, never `speak`); `chat-removed` drops the message; `task-chat-note` appends a note; `director` with `taskId` sets that thread's `busy` and must not touch `state.directorBusy`; a `task` event for the open task re-renders it, disabling the composer when the task is no longer `failed`.
- [ ] **Step 4: Verify.** This project has no `check:browser` script, so say so in the report. Run `npm run typecheck && npm test`, restart `npm run remote`, and check by hand in the app: open a failed task's dialog, ask about the failure (answer mentions the failure comments), ask something unrelated (message disappears, fixed line shown), press Reprocess (dialog closes, task runs), and confirm the global chat shows none of it. Report what was and was not exercised.
- [ ] **Step 5: Checkpoint.** `Add the Talk to Director dialog for failed tasks`.
