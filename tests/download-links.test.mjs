import test from 'node:test';
import assert from 'node:assert/strict';
import { createLinkResolver, isAllowedC16Url, isDownloadCheck } from '../functions/api/_c16.js';

const raw = 'https://component-ota-cn.allawntech.com/downloadCheck?id=17';
const final = 'https://gauss-compota-c-cn.allawnfs.com/component-ota/17/package.zip?Expires=9999999999';

test('ColorOS 16 and 17 use server HEAD/userid and concurrent signing is deduplicated', async () => {
  let calls = 0;
  const resolve = createLinkResolver({ fetchFn: async (url, options) => {
    calls++;
    assert.ok(isDownloadCheck(url));
    assert.equal(options.method, 'HEAD');
    assert.equal(options.headers.userid, 'oplus-ota|');
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: final } });
  } });
  const answers = await Promise.all(Array.from({ length: 5 }, () => resolve(raw)));
  assert.equal(calls, 1);
  assert.ok(answers.every(x => x.ok && x.location === final && !isDownloadCheck(x.location)));
  assert.equal((await resolve(raw)).location, final);
  assert.equal(calls, 1);
  assert.equal((await resolve(raw.replace('17', '16'))).location, final);
  assert.equal(calls, 2);
});

test('direct links avoid extra network requests and signed cache expires safely', async () => {
  let clock = 100000, calls = 0;
  const resolve = createLinkResolver({ now: () => clock, fetchFn: async () => {
    calls++;
    return new Response(null, { status: 302, headers: { location: final } });
  } });
  assert.equal((await resolve(final)).location, final);
  assert.equal(calls, 0);
  await resolve(raw); clock += 31000; await resolve(raw);
  assert.equal(calls, 2);
});

test('only validated official redirects are exposed, never raw downloadCheck on errors', async () => {
  assert.equal(isAllowedC16Url('https://component-ota-cn.allawntech.com:444/downloadCheck'), false);
  for (const target of ['https://127.0.0.1/file.zip', 'https://allawnfs.com.attacker.test/file.zip', 'http://gauss-cn.allawnfs.com/file.zip']) {
    const resolve = createLinkResolver({ fetchFn: async () => new Response(null, { status: 302, headers: { location: target } }) });
    const answer = await resolve(raw);
    assert.equal(answer.ok, false);
    assert.equal(answer.location, undefined);
  }
  const resolve = createLinkResolver({ fetchFn: async () => new Response(null, { status: 200 }) });
  assert.equal((await resolve(raw)).ok, false);
  assert.equal((await resolve('https://attacker.test/downloadCheck?id=1')).ok, false);
});

test('multi-hop signing and bounded timeout do not return intermediate URLs', async () => {
  let calls = 0;
  const resolve = createLinkResolver({ fetchFn: async () => new Response(null, { status: 307, headers: { location: ++calls === 1 ? '/downloadCheck?id=next' : final } }) });
  assert.equal((await resolve(raw)).location, final);
  assert.equal(calls, 2);
  const stalled = createLinkResolver({ timeoutMs: 5, fetchFn: (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  assert.equal((await stalled(raw)).ok, false);
});
