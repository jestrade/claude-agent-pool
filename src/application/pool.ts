import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore, type AgentProfile, type Store } from '../infrastructure/db.ts';
import {
  annotateStep,
  buildPrompt,
  buildSteps,
  makeStepHook,
  parsePullRequest,
  resumeTask,
} from '../domain/pipeline.ts';
import { loadRoles, withPreset, type Role } from '../domain/roles.ts';
import { runClaude, type PlanLimits, type RunClaudeOptions } from '../infrastructure/runner.ts';
import { Scheduler } from '../domain/scheduler.ts';
import { buildRolePlugin } from '../infrastructure/skills.ts';
import { contextFor, saveEntry } from '../infrastructure/knowledge.ts';
import { copySources } from '../infrastructure/sources.ts';
import type { RunContext, RunFn, Step, StepResult, Task, TaskKind, TaskSource } from '../domain/types.ts';
import {
  assertGitRepo,
  commitsAhead,
  createPartWorktree,
  createWorktree,
  defaultWorktreesDir,
  dropPartWorktree,
  hasBlockedPathSegment,
  integrateParts,
  publishBranch,
} from '../infrastructure/workspace.ts';

export type AgentFn = (opts: RunClaudeOptions) => Promise<StepResult>;
export type PublishFn = (task: Task, title: string, body: string) => string;
/** Publishes a dashboard task's page as a Claude artifact and returns its link. */
export type PublishArtifactFn = (task: Task, title: string, description: string) => Promise<string>;

export interface PoolOptions {
  /** The agent-pool project folder (where roles/ and data/ live). */
  root: string;
  maxConcurrency?: number;
  maxRounds?: number;
  dbFile?: string;
  /** Replaces everything a step does (for flow tests). */
  run?: RunFn;
  /** Replaces only how an agent is launched; part integration stays real (for tests). */
  agent?: AgentFn;
  /** Replaces publishing the branch and opening the pull request (for tests). */
  publish?: PublishFn;
  /** Replaces publishing the dashboard as a Claude artifact (for tests). */
  publishArtifact?: PublishArtifactFn;
  /** Where the knowledge base lives; `<root>/data/knowledge` by default. */
  knowledgeDir?: string;
}

export interface NewTask {
  /** The project repository. Dashboard tasks do not need one. */
  repo: string;
  prompt: string;
  /** Steps that wait for the user's approval, e.g. ['spec']. */
  gates?: string[];
  /** Work directly in the repository instead of an isolated copy. */
  inPlace?: boolean;
  source?: TaskSource;
  /** What the task delivers; code changes by default. */
  kind?: TaskKind;
  /** Dashboard tasks: files or folders with the data, copied into the task folder. */
  sources?: string[];
}

export interface Pool {
  scheduler: Scheduler;
  roles: Map<string, Role>;
  store: Store;
  /** Emits 'limits' when Claude Code reports the plan usage. */
  events: EventEmitter;
  limits: PlanLimits | null;
  maxConcurrency: number;
  /** The knowledge base: approved advisory documents, by project. */
  knowledgeDir: string;
  createTask(input: NewTask): Task;
  cancelTask(taskId: string): void;
  /** Moves a finished task to the history, or back to the board. */
  archiveTask(taskId: string, archived: boolean): void;
  /** Resumes a cancelled, failed or interrupted task, keeping the finished work. */
  resumeTask(taskId: string): void;
  /**
   * Approves a step waiting for approval. For the integration step this is the
   * moment the branch is pushed and the pull request opened, or the dashboard
   * published as an artifact (that one is asynchronous).
   */
  approveStep(stepId: string): void | Promise<void>;
  rejectStep(stepId: string, feedback: string): void;
  /** Each agent's name, character and description: what the user saved, or the default. */
  profiles(): Record<string, AgentProfile>;
}

const DEFAULT_NAMES: Record<string, string> = {
  director: 'Dana',
  prioritizer: 'Pablo',
  analyst: 'Ana',
  researcher: 'Remy',
  architect: 'Ariel',
  designer: 'Dalia',
  developer: 'Dario',
  tester: 'Tess',
  reviewer: 'Rita',
  security: 'Sam',
  documenter: 'Dora',
  integrator: 'Iris',
  dashboard: 'Dani',
  publisher: 'Paula',
  pmo: 'Marta',
  process: 'Nora',
  metrics: 'Hugo',
};

/** Each role's default pixel-art character (public/office/characters). */
const DEFAULT_AVATARS: Record<string, string> = {
  director: 'char_23',
  prioritizer: 'char_09',
  analyst: 'char_13',
  researcher: 'char_21',
  architect: 'char_16',
  designer: 'char_06',
  developer: 'char_20',
  tester: 'char_15',
  reviewer: 'char_03',
  security: 'char_18',
  documenter: 'char_17',
  integrator: 'char_14',
  dashboard: 'char_11',
  publisher: 'char_08',
  pmo: 'char_04',
  process: 'char_05',
  metrics: 'char_07',
};

/** Builds the scheduler, roles and persistence: what the terminal and the server share. */
export function createPool(opts: PoolOptions): Pool {
  const roles = loadRoles(join(opts.root, 'roles'));
  for (const role of roles.values()) {
    if (!role.skills.length) continue;
    const plugin = buildRolePlugin(join(opts.root, 'data', 'agent-plugins'), role.name, role.skills);
    role.pluginDir = plugin.dir;
    role.availableSkills = plugin.available;
    if (plugin.missing.length) {
      console.warn(`Role ${role.name}: skills not installed, skipping: ${plugin.missing.join(', ')}`);
    }
  }
  const store = openStore(opts.dbFile ?? join(opts.root, 'data', 'pool.db'));
  const events = new EventEmitter();
  const maxConcurrency = opts.maxConcurrency ?? 3;
  const maxRounds = opts.maxRounds ?? 2;
  const agent: AgentFn = opts.agent ?? runClaude;
  const publish: PublishFn = opts.publish ?? ((task, title, body) => publishBranch(task, title, body));
  const publishing = new Set<string>();

  /** Publishes the dashboard page as a Claude artifact, in a short session that may use `Artifact` and nothing else. */
  const publishArtifact: PublishArtifactFn =
    opts.publishArtifact ??
    (async (task, title, description) => {
      const page = join(task.workdir, 'dashboard.html');
      if (!existsSync(page)) throw new Error(`There is no dashboard to publish: ${page} does not exist.`);
      const result = await agent({
        cwd: task.workdir,
        // The Publisher's own prompt says it publishes nothing: this session has its own instructions.
        role: {
          ...withPreset(roles.get('publisher')!, 'publish'),
          systemPrompt: 'You publish one finished HTML page as a Claude artifact by calling the Artifact tool. ' +
            'The user has already approved the publication. Call the tool; do not describe the page or answer with a summary.',
        },
        model: 'haiku',
        effort: 'low',
        // Claude Code only offers `Artifact` to sessions started from the desktop app, and the server usually
        // runs in a plain terminal: this one session is started as the desktop app would start it.
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
        onRateLimit: (limits) => pool.events.emit('limits', limits),
        prompt:
          `Publish the page ${page} as a Claude artifact with the Artifact tool, exactly as it is: pass that path as ` +
          `file_path and do not edit it. Use this title: "${title}". Use this one-sentence description: "${description}". ` +
          'Use the icon "chart". Do not pass url, files or capabilities. When it is published, end your answer with the ' +
          'artifact link on its own line, like `URL: https://claude.ai/...`. If the tool refuses, report its message and publish nothing.',
      });
      if (!result.ok) throw new Error(result.error ?? 'Publishing the artifact failed.');
      const url = /https:\/\/claude\.ai\/\S+/.exec(result.output)?.[0]?.replace(/[)>.,`]+$/, '');
      if (!url) {
        const hint = /not available|no artifact tool|isn't available/i.test(result.output)
          ? ' (Claude Code did not offer Artifact to the publication session; see the README)'
          : '';
        throw new Error(`The artifact was not published${hint}: ${result.output.trim().slice(0, 300) || 'no answer'}`);
      }
      return url;
    });

  /**
   * What approving the last step does for each kind of task: the external action
   * (push and pull request, publish the artifact, save the document), recorded on
   * the task. May be asynchronous.
   */
  type Closer = (task: Task, step: Step) => void | Promise<void>;
  const closers: Record<TaskKind, Closer> = {
    code(task, step) {
      if (task.baseBranch && commitsAhead(task.workdir, task.baseBranch) === 0 && !opts.publish) {
        return; // The Integrator found nothing to commit: there is nothing to publish.
      }
      const { title, body } = parsePullRequest(step.output, task.title);
      const url = publish(task, title, body);
      task.prUrl = url;
      step.output = `${step.output.trim()}\n\nPull request: ${url}`;
    },

    dashboard(task, step) {
      if (/^\s*`?PROBLEM:/i.test(step.output)) {
        throw new Error('The Publisher found a problem with the page. Reject this step with what to change.');
      }
      const { title, body } = parsePullRequest(step.output, task.title);
      const description = body.split('\n').find((l) => l.trim() && !l.startsWith('-')) ?? task.title;
      return publishArtifact(task, title, description.replace(/^[#*\s]+/, '').trim()).then((url) => {
        task.artifactUrl = url;
        step.output = `${step.output.trim()}\n\nArtifact: ${url}`;
      });
    },

    advisory(task, step) {
      const file = join(task.workdir, 'proposal.md');
      writeFileSync(file, `${step.output.trim()}\n`);
      task.documentPath = file;
      // The approved document also goes to the project's knowledge base, where it can be read and built upon.
      const saved = saveEntry(knowledgeDir, { project: task.project ?? null, taskId: task.id, markdown: step.output });
      task.knowledgeEntry = `${saved.key}/${saved.file}`;
      step.output = `${step.output.trim()}\n\nSaved: ${file}`;
    },
  };

  const knowledgeDir = opts.knowledgeDir ?? join(opts.root, 'data', 'knowledge');

  const pool: Pool = {
    knowledgeDir,
    roles,
    store,
    events,
    limits: null,
    maxConcurrency,
    scheduler: undefined as unknown as Scheduler,

    profiles() {
      const saved = store.profiles();
      const out: Record<string, AgentProfile> = {};
      for (const role of roles.values()) {
        out[role.name] = saved[role.name] ?? {
          name: DEFAULT_NAMES[role.name] ?? role.title,
          avatar: DEFAULT_AVATARS[role.name] ?? 'char_01',
          description: role.description,
        };
      }
      return out;
    },

    createTask(input) {
      const folderTask = input.kind === 'dashboard' || input.kind === 'advisory'; // not a change to a repository
      const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      let repo = input.repo;
      let ws: { workdir: string; branch: string | null; baseBranch: string | null };
      if (folderTask) {
        // It gets a folder of its own, with a copy of the files the user supplied.
        const workdir = join(defaultWorktreesDir(opts.root), id);
        mkdirSync(workdir, { recursive: true });
        ws = { workdir, branch: null, baseBranch: null };
        repo = input.repo || workdir;
      } else {
        repo = input.inPlace ? input.repo : assertGitRepo(input.repo);
        ws = input.inPlace
          ? { workdir: repo, branch: null, baseBranch: null }
          : createWorktree(repo, defaultWorktreesDir(opts.root), id);
      }
      if (hasBlockedPathSegment(ws.workdir)) {
        throw new Error(
          `Agents cannot edit files in ${ws.workdir}: the path has a folder ending in a dot or a space, ` +
            'and Claude Code asks for manual approval there. Use an isolated copy or set AGENTS_POOL_WORKTREES.',
        );
      }
      let sources: string[] | undefined;
      if (folderTask && input.sources?.length) {
        try {
          sources = copySources(input.sources, ws.workdir);
        } catch (err) {
          rmSync(ws.workdir, { recursive: true, force: true }); // the folder was created just above
          throw err;
        }
      }
      const task: Task = {
        id,
        title: input.prompt.replace(/\s+/g, ' ').slice(0, 80),
        prompt: input.prompt,
        repo,
        workdir: ws.workdir,
        branch: ws.branch,
        baseBranch: ws.baseBranch,
        priority: 3,
        status: 'active',
        error: null,
        createdAt: Date.now(),
        source: input.source,
        ...(folderTask ? { kind: input.kind, sources } : {}),
        ...(input.kind === 'advisory' && input.repo ? { project: input.repo } : {}),
      };
      pool.scheduler.addTask(task, buildSteps(task, roles, { gates: input.gates }));
      return task;
    },

    cancelTask(taskId) {
      pool.scheduler.cancel(taskId);
    },

    archiveTask(taskId, archived) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (archived && task.status === 'active') throw new Error('A running task cannot be archived. Cancel it first.');
      if (archived) task.archivedAt = Date.now();
      else delete task.archivedAt;
      pool.scheduler.emit('task', task);
    },

    resumeTask(taskId) {
      const task = pool.scheduler.tasks.get(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (!existsSync(task.workdir)) {
        throw new Error(`Cannot resume: the working folder no longer exists: ${task.workdir}`);
      }
      resumeTask(taskId, pool.scheduler, maxRounds);
    },

    approveStep(stepId) {
      const step = pool.scheduler.steps.get(stepId);
      if (!step) throw new Error(`Unknown step: ${stepId}`);
      if (step.status !== 'awaiting_approval') throw new Error(`The step is not waiting for approval: ${stepId}`);
      if (step.key !== 'integration') {
        pool.scheduler.approve(stepId);
        return;
      }
      const task = pool.scheduler.tasks.get(step.taskId)!;
      if (publishing.has(stepId)) throw new Error('This task is already being published');
      publishing.add(stepId);
      // On failure the step stays waiting for approval, with the problem shown, so the user can fix it and retry.
      const failed = (err: unknown): never => {
        publishing.delete(stepId);
        pool.scheduler.note(stepId, err instanceof Error ? err.message : String(err));
        throw err;
      };
      const finish = () => {
        publishing.delete(stepId);
        pool.scheduler.approve(stepId);
      };
      let closing: void | Promise<void>;
      try {
        closing = closers[task.kind ?? 'code'](task, step);
      } catch (err) {
        return failed(err);
      }
      if (closing) return closing.then(finish, failed);
      finish();
    },

    rejectStep(stepId, feedback) {
      pool.scheduler.reject(stepId, feedback);
    },
  };

  const reportLimits = (limits: PlanLimits) => {
    pool.limits = limits;
    events.emit('limits', limits);
  };

  const launch = (step: Step, task: Task, ctx: RunContext, prompt: string, cwd: string) =>
    agent({
      cwd,
      prompt,
      role: roles.get(step.role)!,
      model: step.model,
      effort: step.effort,
      onActivity: ctx.onActivity,
      onRateLimit: reportLimits,
      signal: ctx.signal,
    });

  /** First round of a split development: brings the parts together in the task's copy. */
  const integrate = async (step: Step, task: Task, ctx: RunContext): Promise<StepResult> => {
    const parts = step.parts!.map((id) => pool.scheduler.steps.get(id)!);
    ctx.onActivity(`Integrating ${parts.length} parts`);
    const result = integrateParts(
      task.workdir,
      parts.map((p) => ({ key: p.key, workdir: p.workdir! })),
    );
    const summary = parts
      .map((p) => `### ${p.title}: ${p.part?.title ?? ''}\n\n${p.output.trim()}`)
      .join('\n\n');

    let output = `Integrated ${result.applied.length} of ${parts.length} parts in ${task.workdir}.` +
      (result.empty.length ? ` No changes: ${result.empty.join(', ')}.` : '') +
      `\n\n${summary}`;
    let cost = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    if (result.conflicts.length) {
      ctx.onActivity(`Conflicts while integrating: ${result.conflicts.map((c) => c.key).join(', ')}`);
      const prompt =
        buildPrompt(step, task, pool.scheduler) +
        '\n\n## Integration with conflicts\n\nSeveral developers worked in parallel and their changes are ' +
        'already in your directory, but some clashed. Resolve the conflicts (look for <<<<<<< markers and ' +
        '*.rej files), leave the code working and run the tests.\n\n' +
        result.conflicts.map((c) => `- ${c.key}: ${c.detail}`).join('\n') +
        `\n\n## Summaries of the parts\n\n${summary}`;
      const fixed = await launch(step, task, ctx, prompt, task.workdir);
      if (!fixed.ok) return fixed;
      output += `\n\n### Conflict resolution\n\n${fixed.output}`;
      cost = fixed.costUsd;
      inputTokens = fixed.inputTokens;
      outputTokens = fixed.outputTokens;
    }

    for (const p of parts) dropPartWorktree(task, p.workdir!, p.key);
    return { ok: true, output, costUsd: cost, inputTokens, outputTokens };
  };

  const run: RunFn =
    opts.run ??
    (async (step, task, ctx) => {
      if (step.parts?.length && step.round === 0) return integrate(step, task, ctx);
      if (step.part && !step.workdir) step.workdir = createPartWorktree(task, step.key);
      const history = step.key === 'triage' ? store.history() : '';
      const knowledge = task.kind === 'advisory' ? contextFor(knowledgeDir, task.project) : '';
      return launch(step, task, ctx, buildPrompt(step, task, pool.scheduler, history, knowledge), step.workdir ?? task.workdir);
    });

  pool.scheduler = new Scheduler({
    maxConcurrency,
    maxAttempts: 2,
    annotate: annotateStep,
    onStepFinished: makeStepHook({ maxRounds }),
    run,
  });
  store.restore(pool.scheduler);
  store.attach(pool.scheduler);
  return pool;
}
