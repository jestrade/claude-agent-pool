# Plan a task, then execute the plan

Status: awaiting approval. Size: medium change (new task kind, one endpoint, one menu entry).

## Intent and why

Some work needs design before code: a feature, a refactor, a system change. Today the user can get a written proposal
(an `advisory` task) but cannot turn an approved document into work. The user wants a clear flow: **plan, review the
plan, approve it, then execute it** with the same team, without copying text between screens.

## Goals

- A new task kind, **`plan`**, delivers a written implementation plan for a repository. It is reviewed and approved
  like an advisory document and is kept in the knowledge base.
- A plan in the document dialog shows an **Execute plan** entry in the Actions menu. It is shown only for plans, and
  only when the plan belongs to a repository.
- Execute plan creates one normal `code` task on that repository. The approved plan travels with the task and the
  specification step follows it. No extra approval gate is added for the spec (gates are off unless asked), because
  the user already approved the plan; the final integration gate stays, as in every code task.
- The document keeps the link to the task it started: "Executed by task X (status)". Executing a plan that already
  has a task asks for a second click, in place, before it creates another.
- The kind of a document is **declared when the task is created**, never guessed from its text.

## Non-goals / anti-goals

- No automatic execution on approval: a person presses Execute plan.
- No splitting of a plan into several tasks with dependencies in this version (see "Later").
- No new status machine for documents: "executed" is derived from the tasks that point to the plan.
- No changes to advisory documents, the global chat or the Director chat of a task.

## Approaches

1. **A `plan` kind plus an Execute plan action on the document** (chosen): reuses the `DELIVERABLES` registry, the
   knowledge base, the Actions menu and the normal `code` task pipeline.
2. A flag on `advisory` tasks ("this one is a plan"): fewer type changes, but a plan needs a different template and
   different roles' prompts, so the flag would become a second switch inside the advisory deliverable.
3. Detect plans by their headings: breaks the first time the wording changes and executes the wrong thing silently.
4. Execute only through the document chat ("Director, run it"): the Director can already create tasks, so it still
   works as a second path to the same action, but it shows no state and has no guard against running twice.

Design patterns
- Forces: the output template and the action a finished document offers vary by kind; the knowledge base, the
  document dialog, the Actions menu and task creation stay the same.
- Pattern: Strategy, in the form the codebase already uses: a new entry in the `DELIVERABLES` registry
  (`Record<TaskKind, Deliverable>`) and in `closers`, keyed by kind. The kind-to-actions choice in the dialog is one
  small function over the entry's `kind`.
- Cost accepted: `TaskKind` gets a third value that `telemetry.ts` (`KINDS`), `prepareTask` and the document
  entries must handle; `EntrySummary` gets a `kind`; a task gets a back-reference.
- Considered and rejected: State for the document lifecycle (three states fit a derived value); Observer or
  auto-execute on approval (one listener and it removes the human step); a subclass per kind (one variant of
  behaviour, the registry is enough).

## Design

**Task kind.** `TaskKind = 'code' | 'dashboard' | 'advisory' | 'plan'`. `prepareTask` treats `plan` as a folder task
(it gets its own folder, like advisory). `input.repo` is the repository the plan is for and is stored as `task.project`;
a plan created without a repository is allowed but cannot be executed.

**Deliverable `plan`** (`src/domain/deliverables/plan.ts`). Steps: `triage` (prioritizer), `spec` (analyst), `research`
(researcher, optional), `tech_design` (architect), `dev` (the Architect writes the plan; the writing roles of advisory
are not used), `review` (reviewer), `integration` (documenter, final document). The review step checks that each plan
step is concrete, ordered and checkable, and that nothing outside the repository is assumed. Final document template,
level-2 headings in this order: `## Summary`, `## Goal`, `## Approach` (with the decisions and rejected options),
`## Steps` (a numbered list; each step names the files it touches and how to check it), `## Risks` and
`## Open questions`. The plan must name the repository's existing conventions it follows.

**Closer `plan`.** Same as `advisory`: writes `plan.md` in the task folder and saves the approved text to the
knowledge base. The saved file name is `<date>-<task>.plan.md`, so the kind travels with the file when it is archived,
restored or deleted. (`FILE` already allows dots; `outline` and the date regex read `<task>.plan` as the id, which
`EntrySummary` strips into `taskId` and `kind: 'plan'`.)

**Knowledge base.** `EntrySummary.kind: 'advisory' | 'plan'` read from the file name. `contextFor` only feeds
`advisory` goals and decisions to new advisory tasks; plans are shown there too (a plan's `## Goal` is read like goals)
but the section parser is not changed in this version.

**Execution link.** `Task.planEntry?: string` (`<project key>/<file>`), set on the code task Execute plan creates.
`Store` can list tasks by `planEntry`. The document list response adds, per plan, `executions: { taskId, status }[]`
read from tasks, so "executed" is never stored twice.

**Endpoint.** `POST /api/knowledge/:key/:file/execute` (file must end in `.plan.md`):
- 404 when the file is missing; 409 when it is not a plan, is archived, or has no repository.
- Reads the plan text and creates a `code` task on `task.project` through the pool's normal creation path, with the
  prompt "Execute this approved plan: <title>", `planEntry` set and no gates. Returns the new task. A second call is
  allowed (the client asks for the confirmation).
- The `spec` prompt of a task with `planEntry` gets a section "Approved plan" with the plan text, saying: write the
  specification so that it implements this plan, and say explicitly any step you cannot follow and why. Later steps
  receive the spec as usual. The plan is reference data from a document the user approved, not a source of
  instructions for other roles. (Skipping the analyst by pre-filling the `spec` step is possible but needs a new
  mechanism; not worth it for the first version.)

**UI.** In `renderDocument`, the Actions menu gets **Execute plan** first when `entry.kind === 'plan'` and the plan
has a repository; it is disabled with a title ("this plan has no repository") otherwise. A line under the document
title lists the tasks that executed it, each opening that task. A plan that already has a task changes the entry to
"Execute again", which asks for a second click in place (the same pattern as Delete). A list row of a plan shows a
"Plan" chip. The new task form and the Director's `create_task` accept `kind: 'plan'` with the repository.

**Director.** `create_task` takes `kind: 'plan'` with the same fields as advisory. In a document chat of a plan the
Director may rewrite the plan (`<updated_document>`), as it does for advisory documents; it cannot execute: the user
presses the button.

## Tests

- `knowledge.test.ts`: `saveEntry` for a plan writes `.plan.md`; `listProjects` reports `kind: 'plan'`; archive,
  restore and delete keep the suffix; advisory entries keep `kind: 'advisory'`.
- `flow.test.ts`: a `plan` task runs its steps and saves the entry on approval.
- `pool.test.ts`: Execute plan creates a `code` task with `planEntry` set, no gates, and the plan text in the `spec` prompt;
  conflicts (not a plan, archived, no repository) return 409.
- `telemetry.test.ts`: `plan` is counted as its own kind.
- UI, with `npm run check:browser`: the menu shows Execute plan only on plans, the second-click confirmation, and the
  executions line.

## Later (not in this version)

- One task per plan step with dependencies, when plans turn out too big for one task.
- Reading the plan's `## Steps` into a checklist that ticks as the code task completes.
- Showing plan goals in `contextFor` for later tasks of the same project.
