import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error plain browser module without types
import { layoutProblems } from '../public/office-rooms.js';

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

test('every role of the pool has a desk in one of the rooms', async () => {
  const { readdirSync } = await import('node:fs');
  // @ts-expect-error plain browser module without types
  const { roomOfRole } = await import('../public/office-rooms.js');
  const roles = readdirSync(new URL('../roles/', import.meta.url)).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
  assert.ok(roles.length >= 17);
  for (const role of roles) assert.ok(roomOfRole(role), `${role} has no desk`);
});

test('the Projects dog wanders, sits and naps, never rests on a place people use, and gets petted', async () => {
  // @ts-expect-error plain browser module without types
  const { simulateIdle } = await import('../public/office.js');
  const stats = simulateIdle(1800);
  assert.ok(stats.dogMoves > 40, `the dog barely moved: ${stats.dogMoves}`);
  for (const pose of ['walk', 'sit', 'sleep']) assert.ok(stats.dogPoses.has(pose), `the dog never was in pose ${pose}`);
  assert.equal(stats.dogOnSpots, 0);
  // It varies from run to run; 1800 s gives about ten.
  assert.ok((stats.activities.pet ?? 0) >= 3, `nobody petted the dog: ${JSON.stringify(stats.activities)}`);
});

test('a dog held by someone stays put, and is free again when that person leaves', async () => {
  // @ts-expect-error plain browser module without types
  const { Dog } = await import('../public/office-dog.js');
  // @ts-expect-error plain browser module without types
  const { ROOMS } = await import('../public/office-rooms.js');
  const room = ROOMS.find((r: { dog: unknown }) => r.dog);
  const dog = new Dog(room);
  const person = { act: { kind: 'pet', phase: 'do' }, wantsDesk: false };
  dog.wander();
  assert.ok(dog.path.length > 0);
  dog.hold(person);
  for (let i = 0; i < 100; i++) dog.update(0.1);
  assert.equal(dog.path.length, 0);
  const [c, r] = [dog.col, dog.row];
  for (let i = 0; i < 100; i++) dog.update(0.1);
  assert.deepEqual([dog.col, dog.row], [c, r], 'it moved while being petted');
  assert.equal(dog.petted, true);
  person.act = null as never;
  dog.update(0.1);
  assert.equal(dog.busy, false);
  assert.equal(dog.petted, false);
});
