import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LinksError, LinksStore, MAX_LINKS, parseLinks } from '../src/infrastructure/links.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'links-')), 'data', 'links.json');

test('a missing or corrupt file means no links', () => {
  assert.deepEqual(new LinksStore(file()).get(), { projects: [], profiles: [] });
  const path = file();
  new LinksStore(path).save({ projects: [], profiles: [] });
  writeFileSync(path, '{not json');
  assert.deepEqual(new LinksStore(path).get(), { projects: [], profiles: [] });
});

test('saved links are trimmed, written to the file and read back by a new store', () => {
  const path = file();
  const saved = new LinksStore(path).save({
    projects: [{ name: '  My app ', url: ' https://my-app.web.app/ ' }],
    profiles: [{ name: 'GitHub', url: 'https://github.com/someone' }],
  });
  assert.deepEqual(saved.projects, [{ name: 'My app', url: 'https://my-app.web.app/' }]);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), saved);
  assert.deepEqual(new LinksStore(path).get(), saved);
});

test('a section that is left out is empty', () => {
  assert.deepEqual(parseLinks({ projects: [{ name: 'A', url: 'http://a.test' }] }), {
    projects: [{ name: 'A', url: 'http://a.test' }],
    profiles: [],
  });
});

test('only http and https addresses are accepted, so a link can never run script', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://x.test', 'example.com', '', '   ']) {
    assert.throws(() => parseLinks({ projects: [{ name: 'A', url }] }), LinksError, url);
  }
});

test('a link needs a name, and names and addresses have a size limit', () => {
  assert.throws(() => parseLinks({ projects: [{ name: '  ', url: 'https://a.test' }] }), /name is empty/);
  assert.throws(() => parseLinks({ projects: [{ name: 'x'.repeat(61), url: 'https://a.test' }] }), /name is longer/);
  assert.throws(() => parseLinks({ projects: [{ name: 'A', url: `https://a.test/${'x'.repeat(500)}` }] }), /address is longer/);
  assert.throws(() => parseLinks({ projects: [null] }), LinksError);
  assert.throws(() => parseLinks({ projects: 'nope' }), /must be a list/);
});

test('the number of links per section is limited', () => {
  const many = Array.from({ length: MAX_LINKS + 1 }, (_, i) => ({ name: `L${i}`, url: 'https://a.test' }));
  assert.throws(() => parseLinks({ profiles: many }), /At most/);
});

test('an invalid list is rejected as a whole and the saved links stay as they were', () => {
  const path = file();
  const store = new LinksStore(path);
  store.save({ projects: [{ name: 'Keep', url: 'https://keep.test' }] });
  assert.throws(() => store.save({ projects: [{ name: 'Ok', url: 'https://ok.test' }, { name: 'Bad', url: 'nope' }] }), LinksError);
  assert.deepEqual(store.get().projects, [{ name: 'Keep', url: 'https://keep.test' }]);
  assert.deepEqual(new LinksStore(path).get().projects, [{ name: 'Keep', url: 'https://keep.test' }]);
});
