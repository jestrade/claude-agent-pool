import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Role } from './roles.ts';
import type { Effort, ModelTier, StepResult } from './types.ts';

export interface RunClaudeOptions {
  cwd: string;
  prompt: string;
  role: Role;
  model: ModelTier;
  effort: Effort;
  onActivity?: (text: string) => void;
  /** Plan usage reported by Claude Code (fraction 0–1 per window). */
  onRateLimit?: (limits: PlanLimits) => void;
  /** When it fires, the agent's process is stopped. */
  signal?: AbortSignal;
  /** Claude Code executable; `claude` from PATH by default. */
  bin?: string;
}

export interface PlanLimits {
  fiveHour: number | null;
  sevenDay: number | null;
  status: string;
}

function oneLine(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function describeToolUse(name: string, input: Record<string, unknown>): string {
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.description ?? '';
  return oneLine(`${name}: ${String(detail)}`);
}

function systemPrompt(role: Role): string {
  if (!role.availableSkills?.length) return role.systemPrompt;
  return `${role.systemPrompt}\n\nYou have these skills; use them when they apply to your work: ` +
    `${role.availableSkills.join(', ')}. There is nobody to ask while you work: ` +
    'if a skill tells you to ask the user, decide with what you have and state the assumption in your answer.';
}

/**
 * Starts an agent as a non-interactive Claude Code process (it uses the signed-in
 * Claude Code session, no API key) and reads its event stream.
 */
export function runClaude(opts: RunClaudeOptions): Promise<StepResult> {
  const { role } = opts;
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', opts.model,
    '--effort', opts.effort,
    '--permission-mode', role.permissionMode,
    '--strict-mcp-config',
    // Without the user's global settings and plugins: the agent only gets what its role declares.
    '--setting-sources', 'project,local',
    '--append-system-prompt', systemPrompt(role),
  ];
  const allowed = [...role.allowedTools];
  if (role.pluginDir) {
    args.push('--plugin-dir', role.pluginDir);
    allowed.push('Skill');
  }
  if (role.disallowedTools.length) args.push('--disallowedTools', role.disallowedTools.join(','));
  if (allowed.length) args.push('--allowedTools', allowed.join(','));

  return new Promise((resolve) => {
    const child = spawn(opts.bin ?? 'claude', args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let result: StepResult | null = null;
    const onAbort = () => child.kill('SIGTERM');
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });

    createInterface({ input: child.stdout }).on('line', (line) => {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === 'assistant') {
        for (const block of event.message?.content ?? []) {
          if (block.type === 'tool_use') opts.onActivity?.(describeToolUse(block.name, block.input ?? {}));
          else if (block.type === 'text' && block.text?.trim()) opts.onActivity?.(oneLine(block.text));
        }
      } else if (event.type === 'rate_limit_event') {
        const info = event.rate_limit_info ?? {};
        const windows = info.unifiedWindows ?? {};
        opts.onRateLimit?.({
          fiveHour: windows.five_hour?.utilization ?? null,
          sevenDay: windows.seven_day?.utilization ?? null,
          status: String(info.status ?? ''),
        });
      } else if (event.type === 'result') {
        const usage = event.usage ?? {};
        const ok = event.subtype === 'success' && !event.is_error;
        result = {
          ok,
          output: typeof event.result === 'string' ? event.result : '',
          error: ok ? undefined : oneLine(String(event.result ?? event.subtype ?? 'error'), 400),
          costUsd: Number(event.total_cost_usd ?? 0),
          inputTokens:
            Number(usage.input_tokens ?? 0) +
            Number(usage.cache_creation_input_tokens ?? 0) +
            Number(usage.cache_read_input_tokens ?? 0),
          outputTokens: Number(usage.output_tokens ?? 0),
        };
      }
    });

    const fail = (error: string): StepResult => ({
      ok: false, output: '', error, costUsd: 0, inputTokens: 0, outputTokens: 0,
    });
    child.on('error', (err) => resolve(fail(`Could not start Claude Code: ${err.message}`)));
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.signal?.aborted) resolve(fail('Stopped: the task was cancelled.'));
      else if (result) resolve(result);
      else resolve(fail(`Claude Code exited without a result (code ${code}). ${oneLine(stderr, 400)}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(opts.prompt);
  });
}
