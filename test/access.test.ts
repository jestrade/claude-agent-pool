import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAccess, loadToken } from '../src/infrastructure/access.ts';

const HOST = 'mac.tail1234.ts.net';
const TOKEN = 'a-long-enough-secret-token';
const access = createAccess({ port: 4317, allowedHosts: [HOST], token: TOKEN });
const req = (headers: Record<string, string>, url = '/') => ({ headers, url });

test('local requests need no token', () => {
  assert.equal(access(req({ host: 'localhost:4317' })).ok, true);
  assert.equal(access(req({ host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317' })).ok, true);
});

test('unknown hosts and cross-site origins are refused', () => {
  assert.equal(access(req({ host: 'evil.example' })).ok, false);
  assert.equal(access(req({ host: 'localhost:4317', origin: 'https://evil.example' })).ok, false);
  assert.equal(access(req({ host: HOST, origin: 'https://evil.example', cookie: `pool_token=${TOKEN}` })).ok, false);
});

test('remote requests without the token are refused', () => {
  const v = access(req({ host: HOST }));
  assert.equal(v.ok, false);
  assert.equal(!v.ok && v.status, 401);
});

test('the token in the link sets a secure cookie and redirects without it', () => {
  const v = access(req({ host: HOST, 'x-forwarded-proto': 'https' }, `/?token=${TOKEN}`));
  assert.ok(v.ok && v.setCookie?.includes('HttpOnly') && v.setCookie.includes('Secure') && v.setCookie.includes('SameSite=Strict'));
  assert.ok(v.ok && v.redirect === '/');
  const bad = access(req({ host: HOST }, '/?token=wrong'));
  assert.equal(bad.ok, false);
});

test('the cookie authorizes later requests', () => {
  assert.equal(access(req({ host: HOST, cookie: `x=1; pool_token=${TOKEN}`, origin: `https://${HOST}` })).ok, true);
  assert.equal(access(req({ host: HOST, cookie: 'pool_token=nope' })).ok, false);
});

test('remote hosts require a token to be configured', () => {
  assert.throws(() => createAccess({ port: 1, allowedHosts: [HOST], token: null }));
});

test('loadToken generates once and keeps it private', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'tok-')), 'sub', 'token');
  const first = loadToken(file, undefined);
  assert.ok(first.length >= 16);
  assert.equal(loadToken(file, undefined), first);
  assert.equal(readFileSync(file, 'utf8').trim(), first);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.equal(loadToken(file, 'x'.repeat(20)), 'x'.repeat(20));
});
