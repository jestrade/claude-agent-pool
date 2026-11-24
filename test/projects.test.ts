import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProject, discoverRepos, projectsDirs } from '../src/infrastructure/projects.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
const tmp = () => mkdtempSync(join(tmpdir(), 'proj-'));

test('createProject makes a local repository with a first commit on main', () => {
  const parent = tmp();
  const path = createProject(parent, 'my-app');
  assert.equal(path, join(parent, 'my-app'));
  assert.equal(git(path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(path, 'log', '--format=%s'), 'Initial commit');
  assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), '# my-app\n');
  assert.equal(git(path, 'remote'), '');
});

test('createProject refuses bad or repeated names', () => {
  const parent = tmp();
  createProject(parent, 'dup');
  assert.throws(() => createProject(parent, 'dup'), /already exists/);
  for (const bad of ['', '../x', 'a/b', '.hidden', 'sp ace', 'dot.']) {
    assert.throws(() => createProject(parent, bad), /Use letters/);
  }
  assert.equal(existsSync(join(parent, 'dot.')), false);
});

test('discoverRepos lists repositories with commits and skips everything else', () => {
  const parent = tmp();
  createProject(parent, 'beta');
  createProject(parent, 'alpha');
  mkdirSync(join(parent, 'plain-folder'));
  mkdirSync(join(parent, 'empty-repo'));
  git(join(parent, 'empty-repo'), 'init', '-q');
  mkdirSync(join(parent, '.hidden'));
  assert.deepEqual(discoverRepos([parent, join(parent, 'missing')]), [join(parent, 'alpha'), join(parent, 'beta')]);
});

test('projectsDirs uses the default or the environment list', () => {
  assert.deepEqual(projectsDirs('/a', undefined), ['/a']);
  assert.deepEqual(projectsDirs('/a', '/x, /y'), ['/x', '/y']);
});
