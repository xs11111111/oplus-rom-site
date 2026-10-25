import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionDO } from '../session-worker/src/index.js';
import { onRequestPost as logout } from '../functions/api/logout.js';
import { accountLocked, registerAccFail } from '../functions/api/_lib.js';

class MemoryStorage {
  constructor() { this.data = new Map(); }
  async get(key) { return this.data.get(key); }
  async put(key, value) { this.data.set(key, value); }
  async delete(key) { this.data.delete(key); }
}

class MemoryKv {
  constructor() { this.data = new Map(); }
  async get(key) { return this.data.get(key) ?? null; }
  async put(key, value) { this.data.set(key, value); }
  async delete(key) { this.data.delete(key); }
}

async function callDo(instance, action, body) {
  return instance.fetch(new Request(`https://session/do?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

test('Durable Object enforces expiry and token-only logout', async () => {
  const storage = new MemoryStorage();
  const session = new SessionDO({ storage });
  const expires = Date.now() + 60_000;

  let response = await callDo(session, 'login', {
    username: 'alice', token: 'token-a', device: 'web-alice', expires,
  });
  assert.equal(response.status, 200);

  response = await callDo(session, 'verify', { token: 'token-a', device: 'web-alice' });
  assert.equal((await response.json()).valid, true);

  response = await callDo(session, 'logout', { username: 'bob', token: 'token-a' });
  assert.equal(response.status, 403);

  response = await callDo(session, 'verify', { token: 'token-a', device: 'web-alice' });
  assert.equal((await response.json()).valid, true);

  response = await callDo(session, 'logout', { username: 'alice', token: 'token-a' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).cleared, true);

  await storage.put('t:legacy', 'alice');
  await storage.put('s:alice', { site: { token: 'legacy', device: 'web-alice' } });
  response = await callDo(session, 'verify', { token: 'legacy', device: 'web-alice' });
  assert.equal((await response.json()).valid, false);

  response = await callDo(session, 'login', {
    username: 'alice', token: 'expired', device: 'web-alice', expires: Date.now() - 1,
  });
  assert.equal(response.status, 400);
});

test('public logout cannot log out a different username', async () => {
  const calls = [];
  const stub = {
    async fetch(url) {
      calls.push(url);
      return Response.json({ ok: true, valid: true, kicked: false, username: 'victim' });
    },
  };
  const env = {
    SESSION: { idFromName: () => 'global', get: () => stub },
    USERS_KV: new MemoryKv(),
  };
  const request = new Request('https://example.test/api/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'attacker', token: 'valid-token', machine: 'web-victim' }),
  });
  const response = await logout({ request, env });
  assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /action=verify/);
});

test('KV fallback account lock preserves the failure timestamp', async () => {
  const env = { USERS_KV: new MemoryKv() };
  for (let i = 0; i < 5; i += 1) await registerAccFail(env, 'alice');
  const lock = await accountLocked(env, 'alice');
  assert.ok(lock);
  assert.equal(lock.count, 5);
  assert.ok(lock.until > Date.now());
});
