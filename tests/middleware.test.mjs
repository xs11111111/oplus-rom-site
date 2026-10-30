import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/_middleware.js';

async function status(url, origin) {
  const headers = origin === undefined ? {} : { Origin: origin };
  return (await onRequest({
    request: new Request(url, { method: 'POST', headers }),
    env: {}, next: () => new Response('next'),
  })).status;
}

test('API middleware accepts exact same-origin requests on production, previews and local development', async () => {
  for (const origin of ['https://oplus-rom-site.pages.dev', 'https://abcdef.oplus-rom-site.pages.dev', 'http://127.0.0.1:8789']) {
    assert.equal(await status(origin + '/api/cap/challenge', origin), 200);
  }
  assert.equal(await status('https://oplus-rom-site.pages.dev/api/link'), 200);
});

test('API middleware still rejects arbitrary cross-origin and malformed origins', async () => {
  const url = 'https://oplus-rom-site.pages.dev/api/cap/challenge';
  for (const origin of ['https://attacker.test', 'http://127.0.0.1:8789', 'https://oplus-rom-site.pages.dev.attacker.test', 'null', 'malformed']) {
    assert.equal(await status(url, origin), 403);
  }
});
