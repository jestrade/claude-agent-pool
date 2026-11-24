import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withPreset, type Role } from '../../domain/roles.ts';
import type { PlanLimits } from '../../infrastructure/runner.ts';
import type { AgentFn, PublishArtifactFn } from './types.ts';

interface ArtifactPublisherDeps {
  agent: AgentFn;
  roles: Map<string, Role>;
  onRateLimit: (limits: PlanLimits) => void;
}

/** Publishes the dashboard page as a Claude artifact, in a short session that may use `Artifact` and nothing else. */
export function createArtifactPublisher({ agent, roles, onRateLimit }: ArtifactPublisherDeps): PublishArtifactFn {
  return async (task, title, description) => {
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
      onRateLimit,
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
  };
}
