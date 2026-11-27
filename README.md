# Agent Pool

A team of Claude agents that takes a task, prioritizes it, writes the spec, designs, develops, tests, reviews and prepares a pull request, on local repositories. It includes a web board with a pixel-art office that shows what each agent is doing, and a chat with the Director by keyboard or voice.

It runs on your **Claude Code** session (subscription), with no API key: each agent is a `claude -p` process.

## Screenshots

![A task in flight: the Prioritizer, Product Analyst, Architect and Visual Designer are done, the Developer is working, and the Tester, Code Reviewer and Documenter wait for it](docs/screenshots/tasks.jpg)

![The office: every agent has a desk, and bubbles show who is working, waiting or needs your approval](docs/screenshots/office.jpg)

![The agents: each role with what it does and the skills it uses](docs/screenshots/agents.jpg)

![Projects live: your deployed apps and profile links, editable from the board](docs/screenshots/projects-live.jpg)

![Telemetry for the last 30 days: task totals and cost, plain-language insights, tasks per day, tasks by status, the most common failure reasons, and when the agents are busy](docs/screenshots/telemetry.jpg)

The screenshots use a clean copy of the board with placeholder data. In the task screenshot the agents are simulated (no Claude session ran), the Director chat is hidden to fit the whole flow, and the Integrator step is just off the right edge. The telemetry screenshot shows a made-up month of tasks (`e2e/telemetry.pw.ts`), folded into the report by the board's own telemetry code.

## Requirements

- Node 22.18 or later
- Claude Code installed and signed in (`claude`)
- Git repositories with at least one commit
- Optional: the GitHub CLI (`gh`) to open pull requests

## Usage

```bash
npm install
npm start            # board at http://localhost:4317
```

On the board: pick a project and ask the Director for the task. The list shows the git repositories found in your projects folder (the folder that contains this one, or the folders in `AGENTS_POOL_PROJECTS_DIRS`, comma-separated; only repositories with at least one commit). **New…** creates a folder there with a local git repository (branch `main`, first commit) and no remote; **Add…** registers a repository from any other folder. You can also start a task from the terminal:

```bash
npm run task -- --repo /path/to/repo "task description"
```

Terminal options: `--concurrency <n>`, `--approve spec`, `--rounds <n>`, `--in-place`.

## The board

- **Board and History:** the Board tab lists current tasks and the History tab the archived ones, ten per page. **Archive** moves a finished task to the history (or **Archive N finished** moves them all); an archived task can be restored, or deleted for good after a second click.
- **Failed tasks:** **Reprocess** runs the task again, routed from the failure comments. You can also talk to the Director about a failed task and let it rewrite the specification before the retry.
- **Tabs:** besides the tasks and the Knowledge base, the board has **Billing**, **Claude usage** and **Telemetry** (tasks, failure reasons, model escalations, agent occupancy and approved documents for a period), plus a **Projects live** tab (see below).
- **Phones:** the layout works at phone width; the Office tab is hidden there and the chat can be collapsed.
- **Projects live:** links to your deployed apps and to your profiles (GitHub, LinkedIn or any other site). Press **Edit links** to add, change or remove them, then **Save**. Only `http://` and `https://` addresses are accepted, up to 50 links per section. The links are saved in `data/links.json` (not versioned), so they are yours and never part of the code; the tab starts empty until you add some.

## How it works

```
triage → spec → research → tech design   ┐   (code tasks)
                         → visual design ┴→ dev → tests    ┐
                                                → review   ├→ docs → integration
                                                → security ┘
```

- **Parallelism:** steps that do not depend on each other run at once, up to a global limit (2 by default, `AGENTS_POOL_CONCURRENCY`). The board shows who is waiting for whom. No new agent starts while the machine has less than 20% of its memory available (`AGENTS_POOL_MIN_FREE_PERCENT`, 0 turns it off), and the agents' test runners are capped at 2 workers (`VITEST_MAX_WORKERS` and its siblings, set in your environment to override).
- **Optional steps:** the Prioritizer skips research, the designs, security and docs when a task does not need them.
- **Split development:** if the Architect divides the work into 2 to 4 parts with different files, each part is done by a Developer in its own copy of the repository. They are then integrated into the task's copy; if they clash, a Developer resolves the conflicts.
- **Cheapest model:** the Prioritizer picks the model (`haiku`, `sonnet`, `opus`) and effort per step. If a step fails or a check rejects, it is repeated one tier up. The Prioritizer receives the history of how often each model had to be escalated per role.
- **Isolation:** each task works in a git worktree on the branch `agents/<id>`.
- **Approvals:** a step can wait until you approve it or reject it with feedback.
- **Integration:** the Integrator commits the approved changes on the task branch and writes the pull request. The branch is pushed and the pull request opened **only when you approve that step**.
- **Cancel and resume:** a running task can be cancelled (its agents stop). A cancelled, failed or interrupted task resumes keeping the finished work; if it failed on rejections, it gets one more round.
- **Voice:** the Speak button (Alt+M) dictates (it keeps listening through pauses until you press it again; the text stays in the box until you press Send, and Clear empties it), and the Voice option reads replies and alerts aloud. It uses the browser's speech features; best in Chrome or Safari.
- **Notifications:** macOS notifications when a step needs your approval or a task finishes or fails (`AGENTS_POOL_NOTIFY=0` turns them off), and optional WhatsApp messages and Gmail emails when a step needs your approval or a task is done or fails (see [WhatsApp notifications](#whatsapp-notifications) and [Gmail notifications](#gmail-notifications)).

## Dashboards

Ask the Director for a dashboard and give it the data: full paths of files or folders (CSV, Excel, JSON, text, PDF…). A dashboard does not need a project.

```
triage → spec → research → Dashboard Builder → review → Publisher
```

- The data is copied into a folder of its own for the task (`sources/`); your originals are never touched. Up to 200 MB and 500 files.
- The Dashboard Builder writes one self-contained `dashboard.html` (dark mode, phone layout, figures computed from the data, no invented numbers). The Code Reviewer rechecks figures against the sources and the page rules; if it rejects, the builder redoes the page.
- The Publisher prepares the title, a one-sentence description and a list of the sources and caveats, then **waits for your approval**. Only when you approve, a short session with the `Artifact` tool and nothing else publishes the page as a Claude artifact, private to you until you share it. The link appears on the task.
- Research (web pages mentioned in the task) is off unless the Prioritizer asks for it.

## Advisory tasks

Ask the Director for a written proposal about how to organize or improve something, for example how a project office should work: its standards, processes and indicators. Give it the context you have (organization charts, descriptions, data) as full paths of files or folders; they are copied into a folder of the task, like the data of a dashboard. No project is needed.

```
triage → spec → research → Process Designer ∥ Portfolio Analyst → PMO Strategist → review → Documenter
```

- The Product Analyst writes the goal, the assumptions and the open questions: nothing is presented as a fact the team was not told.
- The Process Designer (lifecycle, artifacts, request flow) and the Portfolio Analyst (indicators, follow-up rhythm) work in parallel; the Prioritizer can skip either when the task does not involve it.
- The PMO Strategist combines both with its own design of the organization into one proposal. The Code Reviewer acts as its critic; if it rejects, the proposal is redone.
- The Documenter writes the final document and the task **waits for your approval**. Approving saves it as `proposal.md` in the task folder. Nothing is published outside.

## Plan tasks

Ask the Director for a design or implementation plan for a change in the active project (a feature, a refactor, a system change). A plan needs a project: the team works in an isolated copy of the repository, reads the code and changes nothing.

```
triage → spec → research → Architect → review → Documenter
```

- The Architect writes the plan; the Code Reviewer checks that every step is concrete, ordered, names the files it touches and says how to check it. If it rejects, the plan is redone.
- The Documenter writes the final document (Summary, Goal, Approach, Steps, Risks and Open questions) and the task **waits for your approval**. Approving saves it in the project's knowledge base as `<date>-<task>.plan.md`. Nothing is pushed or published.
- Open the plan in the **Knowledge** section and talk it over with the Director until it is right. Then press **Execute plan** in the document's Actions menu: it starts one normal code task on the project, and that task's specification follows the approved plan. Nothing runs on its own when you approve a plan. The document lists the tasks it started; pressing Execute plan again asks for a second click.

## Agents

Each role is a file in [`roles/`](roles/): the header sets name, permissions (`tools`), default model and effort, and `skills`; the body is its instructions.

| Role              | Permissions                                    | Skills                                                                                                                          |
| ----------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Director          | none (conversation only)                       | —                                                                                                                               |
| Prioritizer       | read-only                                      | —                                                                                                                               |
| Product Analyst   | read-only                                      | `brainstorming`                                                                                                                 |
| Researcher        | read-only + web                                | —                                                                                                                               |
| Architect         | read-only                                      | `brainstorming`, `writing-plans`                                                                                                |
| Visual Designer   | read-only                                      | `brainstorming`                                                                                                                 |
| Developer         | read, edit, terminal                           | `executing-plans`, `test-driven-development`, `systematic-debugging`, `receiving-code-review`, `verification-before-completion` |
| Tester            | read, edit, terminal                           | `test-driven-development`, `systematic-debugging`, `verification-before-completion`                                             |
| Code Reviewer     | read-only                                      | `requesting-code-review`, `verification-before-completion`                                                                      |
| Security Reviewer | read-only                                      | `verification-before-completion`                                                                                                |
| Documenter        | read, edit, terminal                           | —                                                                                                                               |
| Integrator        | read, edit, terminal                           | —                                                                                                                               |
| Dashboard Builder | read, edit, terminal                           | `verification-before-completion`                                                                                                |
| Publisher         | read-only (publishes only after your approval) | —                                                                                                                               |
| PMO Strategist    | read-only                                      | `brainstorming`                                                                                                                 |
| Process Designer  | read-only                                      | —                                                                                                                               |
| Portfolio Analyst | read-only                                      | —                                                                                                                               |

Skills come from the [superpowers](https://github.com/obra/superpowers) plugin (`claude plugin install superpowers@claude-plugins-official`). Agents start **without your global plugins and settings** (`--setting-sources project,local`): each one gets only its role's skills, in a plugin the pool builds at startup under `data/agent-plugins/`. A declared skill that is not installed is shown struck through on the board.

## The office

The board shows a pixel-art office where every agent has a desk. It has two rooms, in tabs: **Engineering** (the software team) and **Projects** (the project office). Each tab shows how many of its agents are busy, so you do not miss activity in the room you are not looking at. Both rooms belong to the same pool and the same Director.

| What you see                 | What it means                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Seated with the monitor on   | Working on a step                                                                                                                                                              |
| **!** bubble                 | Needs your approval                                                                                                                                                            |
| **…** bubble                 | Waiting for another agent                                                                                                                                                      |
| **✓** or **✗** bubble        | Just finished or failed                                                                                                                                                        |
| Free time                    | Free: makes coffee, waters the plants, watches TV or reads on the sofa, reads at the bookshelf, chats with a colleague, or rests at the desk; it walks only between activities |
| Director with **♪** or **?** | Speaking or listening to you                                                                                                                                                   |

### Meet Leia 🐶

Yes, we also have a lovely dog. Leia is the only member of the team with no role, no skills and no pull requests, and she has never once been blocked on a code review. She is in charge of morale, naps and testing whether the floor is still there. She has not been asked to approve anything. Nobody is sure she would.

![Leia, the office dog, lying down in the Projects room while the Process Designer, PMO Strategist and Portfolio Analyst walk around](docs/screenshots/leia.png)

**Leia**, the Projects office's dog, walks around on its own, sits and naps (a "z" appears while it sleeps). Free people sometimes walk over to pet it: it stays still, and a heart shows while they do. Its art is original, drawn from the text grids in `public/office-dog.js`.

Hover a character to see what it is doing; click it to change its name, description and character. The art comes from [pixel-agents](https://github.com/pixel-agents-hq/pixel-agents) (MIT), based on Metro City by JIK-A-4; characters are generated with `scripts/build-pixel-assets.mjs` (see `public/office/NOTICE.md`).

## Remote access (Tailscale)

To use the board from your phone or another computer, publish it on your private Tailscale network. Nothing becomes public: only devices signed in to your tailnet can reach it.

1. Install [Tailscale](https://tailscale.com/download) on this Mac and on the device you will use, and sign in to the same account.
2. In the Tailscale admin console, enable MagicDNS and HTTPS certificates (DNS → HTTPS Certificates).
3. Run:

```bash
npm run remote
```

It starts the pool, publishes it with `tailscale serve`, and prints a link like `https://<your-mac>.<tailnet>.ts.net/?token=…`. Open that link once on the remote device: it stores a cookie and drops the token from the address. Stopping the command (Ctrl+C) also stops publishing.

- The server still listens only on `127.0.0.1`; Tailscale forwards to it.
- Remote requests must carry the token (generated once in `data/remote-token`, or set `AGENTS_POOL_TOKEN`, at least 16 characters). Delete the file to issue a new one.
- Voice needs HTTPS, which `tailscale serve` provides.
- This Mac must stay on and awake. Agents run here, with your Claude Code session.
- To allow other host names yourself, set `AGENTS_POOL_ALLOWED_HOSTS` (comma-separated) before `npm start`.

## ClickUp

With these variables, the server watches a ClickUp list and creates in the pool the tasks that carry the tag. It comments in ClickUp when it picks a task up, when a step needs approval and when the task finishes or fails.

| Variable              |                                                                       |
| --------------------- | --------------------------------------------------------------------- |
| `CLICKUP_TOKEN`       | Personal token (ClickUp → Settings → Apps → API Token)                |
| `CLICKUP_LIST_ID`     | List to watch                                                         |
| `CLICKUP_REPO`        | Local repository the agents work on                                   |
| `CLICKUP_TAG`         | Tag that marks tasks for the pool (default `agents`)                  |
| `CLICKUP_DONE_STATUS` | Status to move the task to when it finishes (optional, e.g. `review`) |
| `CLICKUP_INTERVAL`    | Seconds between checks (default 60, minimum 15)                       |

## Billing

The **Billing** tab shows what each Google Cloud project (Firebase ones included) cost per month, from the Cloud Billing export to BigQuery. Costs are net of credits and come from the `bq` command, so it needs `gcloud auth login` on the machine that runs the server.

1. In Cloud Console → Billing → Billing export → Standard usage cost, turn the export on and pick a dataset. The table `gcp_billing_export_v1_…` appears a few hours later, empty at first, and only holds data from the day the export was turned on.
2. Start the server with the tables and the datasets' region. Each billing account exports to its own table, so list one per account, separated by commas; the tab adds them up into one view:

```bash
BILLING_TABLES=proj-a.firebase_billing.gcp_billing_export_v1_AAAAAA_AAAAAA_AAAAAA,proj-b.firebase_billing.gcp_billing_export_v1_BBBBBB_BBBBBB_BBBBBB BILLING_LOCATION=southamerica-east1 npm start
```

| Variable           |                                                                         |
| ------------------ | ----------------------------------------------------------------------- |
| `BILLING_TABLES`   | Export tables as `project.dataset.table`, comma-separated. Without it the tab says billing is not set up. `BILLING_TABLE` (one table) still works |
| `BILLING_LOCATION` | Region of the export datasets (default `US`); all the tables must be in it |

If one table fails (not found, no permission), the whole tab shows the error with that table's name instead of a partial total.

## Claude usage

The **Claude usage** tab, next to Billing, shows what Claude Code consumed on this machine: total cost, tokens and cache hit rate, then the cost by model, by project (split by model), per day, and the most expensive sessions. Pick the last 7, 30 or 90 days, or all time.

It needs no setup. It reads the session transcripts in `~/.claude/projects` and uses the cost Claude Code itself recorded for each model, so there is no price table to keep up to date. Notes:

- A session counts on the day it started, and its sub-agents are included in its total.
- All `agent-pool` worktrees are shown as one project, `agent-pool (worktrees)`.
- Transcripts with no cost record (very old or empty sessions) are left out; the tab says how many.
- It only sees this machine's transcripts, not usage from other devices or from the claude.ai apps.

## WhatsApp notifications

The pool can send a WhatsApp message to your phone when a step is waiting for your approval and when a task is done or fails. It uses the **Meta WhatsApp Business Cloud API** (Graph API): one `POST /{version}/{phone-number-id}/messages` call with Node's built-in `fetch`, no extra dependency.

**The 24-hour rule.** Meta lets a business message a person freely only within 24 hours of that person's last message to the number. A notification that arrives later has to start the conversation with an **approved message template**. So there are two modes:

- **With a template** (recommended): the notification is sent as the template, with the text as its one variable. It always arrives.
- **Without one:** it is sent as free text, and arrives only if you messaged the number in the last 24 hours.

**What you need to provide**

1. A Meta developer app with the WhatsApp product (Meta for Developers). It comes with a free test number.
2. The **Phone number ID** (WhatsApp → API Setup). It is the ID of the sending number, not the phone number.
3. Your own number as an allowed recipient (API Setup → "To" → add it; a code arrives on WhatsApp). Needed with the test number.
4. An **access token**, as the environment variable `WHATSAPP_ACCESS_TOKEN`. The one in API Setup lasts about 24 hours; for something permanent create a system user in Business Settings and a token with the `whatsapp_business_messaging` permission. The token is read only from the environment: it is never saved, logged or shown in the board.
5. A **message template** whose body has exactly one variable and does not start or end with it, for example `Agent pool update: {{1}}`. Create it in WhatsApp Manager, wait for approval, and enter its name.
6. **Your WhatsApp number** in international (E.164) format, e.g. `+34600111222`.

**Setting it up**

```sh
export WHATSAPP_ACCESS_TOKEN=your-token
npm start
```

Then click **WhatsApp** in the board's header, fill in the phone number ID, your number and the template, press **Save** and then **Send test message**. The test first reads the sending number with the [WhatsApp Account Number API](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-account-number/whatsapp-account-number-api) (so a wrong ID or an expired token is reported as that), then sends. The settings are saved in `data/whatsapp.json` (not versioned, readable only by you); the header shows `WhatsApp on` when the ID, the number and the token are set.

| Variable                     |                                                                          |
| ---------------------------- | ------------------------------------------------------------------------ |
| `WHATSAPP_ACCESS_TOKEN`      | Access token (required; environment only)                                |
| `WHATSAPP_PHONE_NUMBER_ID`   | Phone number ID (optional; overrides the saved value)                    |
| `AGENTS_POOL_WHATSAPP_TO`    | Your number, e.g. `+34600111222` (optional; overrides the saved value)   |
| `WHATSAPP_TEMPLATE`          | Template name (optional; overrides the saved value)                      |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Template language, default `en_US` (optional; overrides the saved value) |
| `WHATSAPP_API_VERSION`       | Graph API version, default `v25.0` (optional)                            |

When a variable is set it wins over the value saved in the board, and that field is shown as "From env" and cannot be edited there. A message that cannot be sent is logged (`[whatsapp] …`) with Meta's error code and a hint for the common ones, and never affects the pool or the macOS notification. A task that fails sends a message too; cancelled and interrupted tasks do not.

## Gmail notifications

The pool can email you when a step is waiting for your approval and when a task is done or fails, one email per event. It signs in to `smtp.gmail.com` (port 465, TLS) with a Google **app password**. There is no extra dependency: the pool speaks the few SMTP commands it needs.

**What you need**

1. A Google account with **2-Step Verification** turned on.
2. An **app password**: Google Account → Security → App passwords, create one named "Agent pool". Set it as the environment variable `GMAIL_APP_PASSWORD` (the four groups of four letters, spaces do not matter). It is read only from the environment: never saved, logged or shown in the board. Revoking it in your Google Account stops the emails.
3. Your **Gmail address**, and optionally another address to send to (by default the emails go to yourself).

```sh
export GMAIL_APP_PASSWORD=your-app-password
npm start
```

Then click **Gmail** in the board's header, fill in the address, press **Save** and then **Send test email**. The settings are saved in `data/gmail.json` (not versioned, readable only by you); the header shows `Gmail on` when the address and the password are set.

| Variable                | |
| ----------------------- | ------------------------------------------------------------ |
| `GMAIL_APP_PASSWORD`    | App password (required; environment only)                    |
| `GMAIL_USER`            | Gmail address (optional; overrides the saved value)          |
| `AGENTS_POOL_EMAIL_TO`  | Recipient, default the Gmail address (optional; overrides the saved value) |

An email that cannot be sent is logged (`[gmail] …`) with the server's reply and a hint for a rejected password, and never affects the pool or the other channels.

## Structure

Dependencies point inwards: `interfaces` → `application` → `domain`; `infrastructure` and `integrations` depend on `domain` (and `integrations` on `application` types), never the other way round.

| Path                                                 | Contents                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `roles/`                                             | Instructions, permissions, model and skills of each role                                      |
| `src/domain/`                                        | Pure task logic: types, models, roles, the scheduler (dependencies, queue, concurrency, escalation, cancel, resume), the pipeline (Prioritizer decision, parts, rework) and `deliverables/` (one file per kind of task: steps and prompts) |
| `src/application/pool/`                              | The pool: `pool.ts` wires everything; `task-factory`, `closers` (what approving the last step does per kind), `artifact-publisher`, `part-integration` and `profiles` |
| `src/application/`                                   | `director.ts` (the conversational Director) and `director-chat.ts` (its message queue and actions) |
| `src/infrastructure/`                                | Outside world: `db`, `runner` (starts Claude Code), `workspace` (isolated git copies, push, PR), `skills`, `sources`, `knowledge`, `projects` (finds repositories, creates projects), `links` (the Projects live links), `access` (token) |
| `src/integrations/`                                  | ClickUp; `notifications.ts` (when to tell the user) and `channel.ts` (the `NotificationChannel` each way of telling implements); the channels: macOS (`notify.ts`), `whatsapp/` (settings, Meta client, messages) and `gmail/` (settings, SMTP client, messages) |
| `src/interfaces/`                                    | Entry points: `server.ts` (configuration and wiring), `cli.ts`, and `http/` (route table, live events, one file per resource in `routes/`) |
| `public/office-rooms.js`                             | The office rooms: maps, desks, furniture, places for free time                                |
| `public/office-dog.js`                               | Leia, the Projects office's dog: its pixel art and how it moves                               |
| `scripts/remote.mjs`                                 | The Tailscale launcher for remote access                                                      |
| `public/`                                            | Web board; `public/office.js` is the office engine and `public/office/` its art               |
| `data/`                                              | Local database and built skills (not versioned)                                               |

## Notes

- If your home folder ends in a dot or a space, Claude Code blocks automatic edits under it; working copies are then created in `/Users/Shared/agent-pool/worktrees` (set `AGENTS_POOL_WORKTREES` to change it).
- The cost shown is a dollar equivalent; with a subscription nothing is charged, but it counts against your plan limit.
- The server only accepts local connections unless you enable remote access (see above).

## Tests

```bash
npm test
npm run typecheck
```

Some tests start a local server or write under `/Users/Shared`; in a restricted sandbox they can fail with `EPERM` for that reason only.

## Privacy and what stays local

- Everything runs on your machine. The database, the access token, the saved WhatsApp and Gmail settings, your Projects live links, the knowledge base and the built skills live in `data/`, which is not versioned.
- Secrets (`CLICKUP_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `GMAIL_APP_PASSWORD`, `AGENTS_POOL_TOKEN`) are read from the environment and never written to the repository, logs or the board.

## Internals

### Publishing artifacts

Claude Code only offers the `Artifact` tool to sessions whose entry point is the Claude desktop app. The pool starts the one publication session with `CLAUDE_CODE_ENTRYPOINT=claude-desktop` so that it works from any terminal; the other agents are unaffected. This relies on an internal detail of Claude Code and may change.

### Agent isolation

Roles that can run shell commands (`Bash`) run inside Claude Code's sandbox: they can write only in the task's folder, the repository's git directory and the package caches (`~/.npm`, `~/.cache`); they cannot read credentials (`~/.ssh`, `~/.aws`, `~/.config/gh`, the pool's own `data/` folder with the database and access token); and the network is limited to package registries. Add hosts with `AGENTS_POOL_ALLOWED_DOMAINS=host1,host2`, or turn the sandbox off with `AGENTS_POOL_SANDBOX=off` (not recommended). Pushing and opening pull requests is done by the pool itself, outside the agents.

Agents read only the user-level and local settings (`--setting-sources local`), never a repository's own `.claude/settings.json`, so a cloned repository cannot run hooks through them.

### Knowledge base

When an advisory or plan task is approved, its final document is also saved in `data/knowledge/<project>/`, organized by the project that was selected when the task was created (documents of tasks without a project go to "General"). The **Knowledge** section of the board lists them per project with the goals that were set and the decisions taken; opening one shows the full document.

The final document has a fixed shape: Summary, Goals, Analysis, Proposal, Decisions and Open questions. Each decision records what was decided, why, the alternatives considered, the evidence and when to revisit it, so you can see why it was taken. The next advisory task of the same project receives the goals and decisions of the earlier documents (not their full text) as reference data, so the team builds on what was approved instead of starting over. Only documents you approved enter the base, and agents never read the folder themselves: it is outside their sandbox.

## Credits

- **Characters (agent avatars), floors, walls and furniture**: [pixel-agents](https://github.com/pixel-agents-hq/pixel-agents) by Pablo De Lucca, MIT license ([`public/office/LICENSE-pixel-agents.txt`](public/office/LICENSE-pixel-agents.txt)). The character sheets in `public/office/characters/` are generated from it with `scripts/build-pixel-assets.mjs`.
- **Character art**: pixel-agents' characters are based on [Metro City – Free Topdown Character Pack](https://jik-a-4.itch.io/metrocity-free-topdown-character-pack) by JIK-A-4.
- **Leia, the office dog**: original art, drawn in `public/office-dog.js`.

See [`public/office/NOTICE.md`](public/office/NOTICE.md) for how the assets are built.

## License

[MIT](LICENSE). The pixel art in `public/office/` keeps its own license (see [Credits](#credits)).
