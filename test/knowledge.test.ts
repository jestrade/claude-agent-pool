import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contextFor, deleteEntry, listProjects, outline, projectKey, readEntry, saveEntry, setArchived } from '../src/infrastructure/knowledge.ts';
import { stepId } from '../src/domain/pipeline.ts';
import { createPool } from '../src/application/pool/pool.ts';
import { renderMarkdown } from '../public/markdown.js';
import { APPROVED, ok, ROOT, sleep, triage } from './helpers.ts';

const DOC = `# Project office proposal

## Summary
Short.

## Goals
- Every project reports status weekly
- **Reduce** reporting time by 30%

## Analysis
Text with a table:

| a | b |
|---|---|
| 1 | 2 |

## Decisions

### D1. One template for all projects
- Decision: use a single status template
- Why: the PMs report differently today
- Alternatives considered: one template per area
- Evidence: org chart, interview notes
- Revisit if: areas diverge

### D2. Monthly portfolio review
- Decision: hold it on the first Monday

## Open questions
- Who owns the template?
`;

test('outline reads the title, goals and decisions of the advisory template', () => {
  const o = outline(DOC);
  assert.equal(o.title, 'Project office proposal');
  assert.deepEqual(o.goals, ['Every project reports status weekly', 'Reduce reporting time by 30%']);
  assert.deepEqual(o.decisions, [
    { title: 'One template for all projects', decision: 'use a single status template' },
    { title: 'Monthly portfolio review', decision: 'hold it on the first Monday' },
  ]);
  assert.deepEqual(outline('no headings').goals, []);
});

test('the knowledge base keeps documents by project and rejects paths outside it', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-'));
  const a = saveEntry(root, { project: '/work/alpha', taskId: 't1', markdown: DOC, date: new Date('2026-11-01') });
  saveEntry(root, { project: '/work/beta', taskId: 't2', markdown: '# Other\n\n## Goals\n- one', date: new Date('2026-11-05') });
  saveEntry(root, { project: null, taskId: 't3', markdown: '# Loose', date: new Date('2026-11-06') });
  assert.equal(a.key, projectKey('/work/alpha'));
  assert.notEqual(projectKey('/work/alpha'), projectKey('/other/alpha'), 'same folder name, different projects');
  assert.deepEqual(listProjects(root).map((p) => p.name), ['General', 'beta', 'alpha']);
  assert.equal(listProjects(root).find((p) => p.name === 'alpha')!.entries[0]!.decisions.length, 2);
  assert.match(readEntry(root, a.key, a.file)!, /Project office proposal/);
  assert.equal(readEntry(root, '..', a.file), null);
  assert.equal(readEntry(root, a.key, '../project.json'), null);
  assert.equal(readEntry(root, a.key, 'missing.md'), null);
});

test('contextFor gives goals and decisions of the same project only, within a budget', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-'));
  saveEntry(root, { project: '/work/alpha', taskId: 't1', markdown: DOC });
  saveEntry(root, { project: '/work/beta', taskId: 't2', markdown: '# Secret\n\n## Goals\n- beta only' });
  const text = contextFor(root, '/work/alpha');
  assert.match(text, /Every project reports status weekly/);
  assert.match(text, /One template for all projects: use a single status template/);
  assert.doesNotMatch(text, /beta only/);
  assert.doesNotMatch(text, /PMs report differently/, 'reasons stay in the document, only decisions are shared');
  assert.equal(contextFor(root, '/work/none'), '');
  assert.ok(contextFor(root, '/work/alpha', 50).length <= 50);
});

test('markdown renders structure and cannot inject HTML', () => {
  const html = renderMarkdown(DOC);
  assert.match(html, /<h2>Goals<\/h2>/);
  assert.match(html, /<table>.*<th>a<\/th>/s);
  assert.match(html, /<strong>Reduce<\/strong>/);
  const evil = renderMarkdown('<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://example.com?a=1&b="2")\n\n`<img onerror=x>`');
  assert.doesNotMatch(evil, /<script|<img/);
  assert.doesNotMatch(evil, /href="javascript/);
  assert.match(evil, /href="https:\/\/example\.com\?a=1&amp;b=&quot;2&quot;"/);
});

test('approving an advisory task saves it under its project and the next task of that project receives its decisions', async () => {
  const kb = mkdtempSync(join(tmpdir(), 'kb-'));
  const prompts: Record<string, string[]> = {};
  const pool = createPool({
    root: ROOT,
    dbFile: ':memory:',
    knowledgeDir: kb,
    agent: async (opts) => {
      const role = opts.role.name;
      (prompts[role] ??= []).push(opts.prompt);
      await sleep(5);
      if (role === 'prioritizer') return ok(triage());
      if (role === 'reviewer') return ok(APPROVED);
      if (role === 'documenter') return ok(DOC);
      return ok(role);
    },
  });
  const finish = async (prompt: string) => {
    const task = pool.createTask({ repo: '/work/alpha', prompt, kind: 'advisory' });
    const integration = pool.scheduler.steps.get(stepId(task.id, 'integration'))!;
    for (let i = 0; i < 300 && integration.status !== 'awaiting_approval'; i++) await sleep(10);
    assert.equal(integration.status, 'awaiting_approval');
    await pool.approveStep(integration.id);
    return pool.scheduler.tasks.get(task.id)!;
  };

  const first = await finish('first analysis');
  assert.equal(first.project, '/work/alpha');
  assert.match(first.knowledgeEntry!, new RegExp(`^${projectKey('/work/alpha')}/`));
  assert.equal(listProjects(kb)[0]!.entries.length, 1);
  assert.ok(!prompts.analyst![0]!.includes('Earlier approved work'), 'nothing to build on yet');

  await finish('second analysis');
  assert.match(prompts.analyst![1]!, /Earlier approved work of this project/);
  assert.match(prompts.analyst![1]!, /use a single status template/);
  assert.match(prompts.pmo![1]!, /Record every significant decision/);
  assert.match(prompts.documenter![1]!, /### D1\./, 'the document template is requested');
});

test('archived documents stay readable but leave the agents context; delete removes them for good', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-'));
  const a = saveEntry(root, { project: '/work/alpha', taskId: 't1', markdown: DOC, date: new Date('2026-11-01') });
  assert.match(contextFor(root, '/work/alpha'), /use a single status template/);

  assert.equal(setArchived(root, a.key, a.file, true), true);
  const entry = listProjects(root)[0]!.entries[0]!;
  assert.equal(entry.archived, true);
  assert.equal(contextFor(root, '/work/alpha'), '', 'archived work is not shared with the agents');
  assert.match(readEntry(root, a.key, a.file)!, /Project office proposal/, 'still readable');

  assert.equal(setArchived(root, a.key, a.file, false), true);
  assert.equal(listProjects(root)[0]!.entries[0]!.archived, false);
  assert.match(contextFor(root, '/work/alpha'), /single status template/);

  assert.equal(setArchived(root, a.key, '../x.md', true), false);
  assert.equal(deleteEntry(root, '..', a.file), false);
  setArchived(root, a.key, a.file, true);
  assert.equal(deleteEntry(root, a.key, a.file), true, 'an archived document can be deleted');
  assert.equal(readEntry(root, a.key, a.file), null);
  assert.deepEqual(listProjects(root), []);
  assert.equal(deleteEntry(root, a.key, a.file), false, 'already gone');
});

test('a plan is saved with the .plan suffix and listed with kind plan', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-'));
  const plan = saveEntry(root, { project: '/work/alpha', taskId: 't1', markdown: DOC, kind: 'plan', date: new Date('2026-11-01') });
  const advisory = saveEntry(root, { project: '/work/alpha', taskId: 't2', markdown: DOC, date: new Date('2026-11-02') });
  assert.equal(plan.file, '2026-11-01-t1.plan.md');
  assert.equal(advisory.file, '2026-11-02-t2.md');

  const entries = () => listProjects(root)[0]!.entries;
  const find = (file: string) => entries().find((e) => e.file === file)!;
  assert.equal(find(plan.file).kind, 'plan');
  assert.equal(find(plan.file).taskId, 't1');
  assert.equal(find(advisory.file).kind, 'advisory');

  assert.equal(setArchived(root, plan.key, plan.file, true), true);
  assert.equal(find(plan.file).archived, true);
  assert.equal(find(plan.file).kind, 'plan');
  assert.equal(setArchived(root, plan.key, plan.file, false), true);
  assert.equal(find(plan.file).kind, 'plan');
});

test('only one .plan suffix is stripped from the task id of a plan entry', () => {
  const root = mkdtempSync(join(tmpdir(), 'kb-'));
  const saved = saveEntry(root, { project: '/work/alpha', taskId: 'x.plan', markdown: DOC, kind: 'plan', date: new Date('2026-11-01') });
  const entry = listProjects(root)[0]!.entries.find((e) => e.file === saved.file)!;
  assert.equal(entry.kind, 'plan');
  assert.equal(entry.taskId, 'x-plan');
});
