import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain browser module without types
import { layoutProblems } from '../public/office.js';

test('every place agents use in the office exists and can be reached', () => {
  assert.deepEqual(layoutProblems(), []);
});

test('free agents spend most of their time at activities, not walking', async () => {
  // @ts-expect-error plain browser module without types
  const { simulateIdle } = await import('../public/office.js');
  const stats = simulateIdle(900);
  const kinds = Object.keys(stats.activities);
  for (const kind of ['coffee', 'plant', 'tv', 'readSofa', 'readShelf', 'chat', 'rest']) {
    assert.ok(kinds.includes(kind), `${kind} never happened: ${JSON.stringify(stats.activities)}`);
  }
  assert.ok(stats.walking / stats.total < 0.18, `walking ${(100 * stats.walking / stats.total).toFixed(0)}% of the time`);
  assert.equal(stats.doubleBooked, 0);
});
