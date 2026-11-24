import { previousVersion, sourcesNote, withFeedback, type Deliverable } from './shared.ts';

// ── Dashboard: one HTML page built from data, published as a Claude artifact ─

export const DASHBOARD: Deliverable = {
  plan: [
    { key: 'triage', role: 'prioritizer', dependsOn: [] },
    { key: 'spec', role: 'analyst', dependsOn: ['triage'] },
    { key: 'research', role: 'researcher', dependsOn: ['spec'] },
    { key: 'dev', role: 'dashboard', dependsOn: ['research'] },
    { key: 'review', role: 'reviewer', dependsOn: ['dev'] },
    { key: 'integration', role: 'publisher', dependsOn: ['review'] },
  ],
  skipsIntegration: () => false,
  prompt(input) {
    const { step, task, out, section, history } = input;
    let prompt = `## Task\n\n${task.prompt}\n\nYour current directory is the task folder (${step.workdir ?? task.workdir}).`;
    prompt += section('Data sources', sourcesNote(task));
    const spec = section('Specification', out('spec'));
    const research = section('Research brief', out('research'));
    const builder = section('Dashboard Builder report', out('dev'));
    switch (step.key) {
      case 'triage':
        prompt += section(
          'Kind of task',
          'This is a DASHBOARD task: the team builds one HTML page from data sources and publishes it as a Claude artifact. ' +
            'Its steps are spec, research, dev (the Dashboard Builder), review and integration (the Publisher). ' +
            'Plan only those steps; ignore tech_design, visual_design, tests, security and docs. ' +
            'Turn research on only if the task refers to web pages or information that is not in the files.',
        );
        prompt += section('History of results from earlier tasks', history);
        break;
      case 'research':
        prompt += spec;
        break;
      case 'dev':
        prompt += spec + research;
        break;
      case 'review':
        prompt += spec + builder + section(
          'What to check',
          'This is a dashboard, not a code change. Open `dashboard.html` and the files in `sources/`. Check that: ' +
            'the key figures match the sources (recompute at least three yourself); nothing is invented; every chart and ' +
            'figure has a unit and a period; the page answers the questions in the specification; and the page rules of the ' +
            'Dashboard Builder hold (title of two to four words, color tokens on `:root` with a dark-mode variant, explicit body ' +
            'background, external scripts only from the allowed CDNs with exact versions, phone-width layout). ' +
            'Finish with `VERDICT: APPROVED` or `VERDICT: REJECTED` and, if rejected, the exact changes needed.',
        );
        break;
      case 'integration':
        prompt += spec + builder + section('Review notes', out('review'));
        break;
    }
    return withFeedback(input, prompt, (s) =>
      s.key === 'dev' ? 'Your earlier page is still in the directory as `dashboard.html`.' : previousVersion(s));
  },
};
