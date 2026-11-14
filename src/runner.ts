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
  /** Uso del límite del plan que informa Claude Code (fracción 0–1 por ventana). */
  onRateLimit?: (limits: PlanLimits) => void;
  /** Si se activa, el proceso del agente se detiene. */
  signal?: AbortSignal;
  /** Ejecutable de Claude Code; por defecto `claude` del PATH. */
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
  return `${role.systemPrompt}\n\nTienes estas skills; úsalas cuando apliquen a tu trabajo: ` +
    `${role.availableSkills.join(', ')}. No hay nadie a quien preguntar durante tu trabajo: ` +
    'si una skill pide consultar al usuario, decide tú con lo que tienes y anota el supuesto en tu respuesta.';
}

/**
 * Lanza un agente como proceso de Claude Code en modo no interactivo (usa la
 * sesión iniciada de Claude Code, sin clave de API) y lee su flujo de eventos.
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
    // Sin los ajustes ni plugins globales del usuario: el agente solo recibe lo que su rol declara.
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
    child.on('error', (err) => resolve(fail(`No se pudo lanzar Claude Code: ${err.message}`)));
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.signal?.aborted) resolve(fail('Detenido: la tarea se canceló.'));
      else if (result) resolve(result);
      else resolve(fail(`Claude Code terminó sin resultado (código ${code}). ${oneLine(stderr, 400)}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(opts.prompt);
  });
}
