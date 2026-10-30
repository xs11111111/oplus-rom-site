import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { SessionDO } from '../session-worker/src/index.js';
import { onRequestPost as challenge } from '../functions/api/cap/challenge.js';
import { onRequestPost as redeem } from '../functions/api/cap/redeem.js';
import { consumeCapToken } from '../functions/api/_cap.js';
import { generateChallenge } from '../functions/api/_cap_core.js';
import { capIdentity } from '../functions/api/_cap.js';
import { fnv1a, fnv1aResume, prngFromHash } from '../node_modules/capjs-core/src/prng.js';

const require = createRequire(import.meta.url);
const { solve_pow } = require('../node_modules/@cap.js/wasm/node/cap_wasm.js');

function environment() {
  const data = new Map();
  const storage = {
    async get(key) { await Promise.resolve(); return structuredClone(data.get(key)); },
    async put(key, value) { await Promise.resolve(); data.set(key, structuredClone(value)); },
    async delete(key) { data.delete(key); },
  };
  const session = new SessionDO({ storage });
  return {
    DB_ENC_KEY: 'a'.repeat(64),
    SESSION: { idFromName() { return 'global'; }, get() { return { fetch(url, opts) { return session.fetch(new Request(url, opts)); } }; } },
  };
}

function request(path, body = {}, ip = '203.0.113.10') {
  return new Request('https://example.test/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, Origin: 'https://example.test' },
    body: JSON.stringify(body),
  });
}

function solve(ch) {
  const seed = fnv1a(ch.token);
  return Array.from({ length: ch.challenge.c }, (_, i) => {
    const saltSeed = fnv1aResume(seed, String(i + 1));
    const salt = prngFromHash(saltSeed, ch.challenge.s);
    const target = prngFromHash(fnv1aResume(saltSeed, 'd'), ch.challenge.d);
    return Number(solve_pow(salt, target));
  });
}

test('CAP WASM full challenge/redeem/download verification and concurrent replay protection', async () => {
  const env = environment();
  const r = await challenge({ env, request: request('cap/challenge') });
  assert.equal(r.status, 200);
  const ch = await r.json();
  const start = performance.now();
  const solutions = solve(ch);
  console.log(`CAP default WASM proof (${ch.challenge.c} puzzles): ${(performance.now() - start).toFixed(1)}ms`);
  const body = { token: ch.token, solutions };
  const verified = await redeem({ env, request: request('cap/redeem', body) });
  assert.equal(verified.status, 200);
  const ticket = await verified.json();
  assert.equal(ticket.success, true);
  assert.equal((await redeem({ env, request: request('cap/redeem', body) })).status, 403);
  const wrongIp = await consumeCapToken(env, ticket.token, request('link', {}, '203.0.113.11'));
  assert.equal(wrongIp.ok, false);
  const uses = await Promise.all(Array.from({ length: 8 }, () => consumeCapToken(env, ticket.token, request('link'))));
  assert.equal(uses.filter(r => r.ok).length, 1);
});

test('CAP rejects foreign origin, wrong IP, tampered/expired proofs and malformed bodies', async () => {
  const env = environment();
  const foreign = new Request('https://example.test/api/cap/challenge', { method: 'POST', headers: { Origin: 'https://attacker.test' } });
  assert.equal((await challenge({ env, request: foreign })).status, 403);
  const ch = await (await challenge({ env, request: request('cap/challenge') })).json();
  const body = { token: ch.token, solutions: solve(ch) };
  assert.equal((await redeem({ env, request: request('cap/redeem', body, '203.0.113.11') })).status, 403);
  assert.equal((await redeem({ env, request: request('cap/redeem', { ...body, token: ch.token + 'tampered' }) })).status, 403);
  assert.equal((await redeem({ env, request: request('cap/redeem', { token: ch.token, solutions: [NaN] }) })).status, 400);
  const expired = await generateChallenge(env.DB_ENC_KEY, { scope: 'download:' + await capIdentity(request('cap/challenge')), expiresMs: -1000, challengeCount: 1, challengeDifficulty: 1 });
  assert.equal((await redeem({ env, request: request('cap/redeem', { token: expired.token, solutions: solve(expired) }) })).status, 403);
  // Failed submissions don't burn a valid challenge.
  assert.equal((await redeem({ env, request: request('cap/redeem', body) })).status, 200);
  assert.equal((await consumeCapToken(env, 'forged-ticket', request('link'))).ok, false);
});
