# Review rules

Rules for reviewing changes in this repo. Conventions that apply to all code belong in `CLAUDE.md`; this file covers only what a review checks and how loudly it reports. Each rule below came up in at least two of the pool's own reviews of this repo.

## What counts as Important

- A spec criterion that is not met, or that is marked passed without evidence.
- A UI criterion that was not run in a browser. Reading the code or the CSS does not count as passing it.
- A change that lets an agent read credentials, write outside its task folder, or reach the pool's `data/` folder.
- A change that writes to `data/pool.db` from a path meant to be read-only.

Everything else is a Nit.

## Always check

### Evidence

- The report separates what was run (with the command and its result) from what was only read. Anything not run is listed under "Not verified".
- UI criteria (layout at 360–375 px and desktop, themes, focus, hit areas) are checked with `npm run check:browser`, run as the whole command. A sandbox error (`listen EPERM`, Chrome failing to start) means the check did not run: report it as not verified, not as a code defect.
- Tests that fail with `listen EPERM` are environmental. The report says so and says whether they also fail on the base commit; they still block approval when the spec asks for them.
- When the worktree has no `node_modules` and the typecheck fails on missing types, the report says so instead of skipping the typecheck silently.

### Scope

- The diff touches only what the spec names. A new file outside the spec's list (a helper script, a test) is named in the report and either accepted with a reason or removed.
- Departures from the visual design or the spec are named in the report, with the reason, even when they are improvements.
- Uncommitted work in the target checkout that the task did not make is named, with whose it is, and is never deployed or merged as part of the task.
- Values the task derives rather than reads (a status mapping, a field computed from another) are stated in the report.

### Data and security

- Anything that reads `pool.db` opens it read-only, and the report does not claim byte-identical results while the live pool is writing.
- Task titles and prompts can hold local paths or secrets: exports and pages that include them stay git-ignored and are never sent off the machine.
- Data embedded in HTML inside `<script>` escapes `<`, `>` and `&`.
- Endpoints that trigger paid or outbound sends (WhatsApp, email) have a rate limit or a reason why they do not need one.

### Front end (`public/`)

- Retry and restart loops (speech recognition, reconnects) have a delay or a cap.
- New interactive elements have a visible `:focus-visible` style.
- Menus and popovers are not clipped by a scrolling parent such as `.board`.
- `overflow-x: hidden` is not used to hide a layout overflow instead of fixing it.
- Colors are checked for contrast in both themes, using the values actually in the CSS.

## Keep it quiet

- Report at most five Nits per review, most useful first.
- Do not re-report a gap that already exists on `main` and that the change does not touch. Mention it once as out of scope.
- Do not flag something the developer already disclosed in their report, unless the disclosure is wrong.
- Leave naming and style preferences out unless they hide a bug.
