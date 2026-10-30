// End-to-end check of our own CAPTCHA/download endpoints, without a browser.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { fnv1a, fnv1aResume, prngFromHash } from '../node_modules/capjs-core/src/prng.js';
const require = createRequire(import.meta.url);
const { solve_pow } = require('../node_modules/@cap.js/wasm/node/cap_wasm.js');
const base = process.argv[2] || 'http://127.0.0.1:8789';
const post = (path, data) => fetch(base + '/api/' + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin }, body: JSON.stringify(data),
});
const started = performance.now();
let r = await post('cap/challenge', {});
assert.equal(r.status, 200, await r.clone().text());
const ch = await r.json();
const seed = fnv1a(ch.token);
const solutions = Array.from({ length: ch.challenge.c }, (_, i) => {
  const saltSeed = fnv1aResume(seed, String(i + 1));
  return Number(solve_pow(prngFromHash(saltSeed, ch.challenge.s), prngFromHash(fnv1aResume(saltSeed, 'd'), ch.challenge.d)));
});
r = await post('cap/redeem', { token: ch.token, solutions });
assert.equal(r.status, 200, await r.clone().text());
const proof = await r.json();
assert.equal(proof.success, true);
console.log(`CAP challenge, WASM solve and server verification: ${(performance.now() - started).toFixed(0)}ms`);
assert.equal((await post('cap/redeem', { token: ch.token, solutions })).status, 403);
const body = { model: 'PMA110', versions: ['PMA110_17.0.0.106(CN01)'], type: '卡刷包', captcha: proof.token };
r = await post('link', body);
const data = await r.json();
assert.equal(r.status, 200, JSON.stringify(data));
assert.equal(data.ok, true);
assert.ok(data.results?.length > 0, 'Imported OPPO ColorOS17 record must resolve');
console.log('OPPO Find X9 Ultra ColorOS17 authenticated lookup:', data.results.length, 'record(s)');
assert.equal((await post('link', body)).status, 403);
assert.equal((await post('link', { ...body, captcha: '' })).status, 403);
console.log('Redeem replay, download replay and missing proof correctly rejected');
