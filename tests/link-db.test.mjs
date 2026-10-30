import test, { after, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { loadModelRows } from '../functions/api/_link_db.js';

const INDEX = 'xsroot_link_index_v2';
const KEY = '11'.repeat(32);
const REVISION = '0123456789abcdef01234567';
const row = (model, version = '17.0.0.100') => ({
  型号: model, 地区: 'CN', 版本: version, 链接: ['https://firmware.invalid/package.zip'],
});
const normalized = model => String(model || '').trim().toUpperCase();
const bucket = model => (createHash('sha256').update(normalized(model), 'utf8').digest()[0] % 32)
  .toString(16).padStart(2, '0');
const bucketKey = (model, revision = REVISION) => `xsroot_link_v2:${revision}:${bucket(model)}`;

function encrypt(payload, key = KEY) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
  const plain = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return Buffer.concat([nonce, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()])
    .toString('base64');
}

function fixture(rows = [row('PLK110')], key = KEY) {
  const data = new Map([[INDEX, JSON.stringify({ schema: 2, revision: REVISION, buckets: 32 })]]);
  for (let i = 0; i < 32; i++) {
    const hex = i.toString(16).padStart(2, '0');
    data.set(`xsroot_link_v2:${REVISION}:${hex}`, encrypt({
      revision: REVISION, rows: rows.filter(r => bucket(r['型号']) === hex),
    }, key));
  }
  const calls = [];
  const env = { DB_ENC_KEY: key, USERS_KV: { async get(key) {
    calls.push(key);
    return data.get(key) ?? null;
  } } };
  return { env, data, calls, reads: key => calls.filter(k => k === key).length };
}

function collidingModel(model) {
  for (let i = 0; ; i++) {
    const candidate = `TEST${i}`;
    if (bucket(candidate) === bucket(model)) return candidate;
  }
}

before(() => mock.method(globalThis, 'fetch', () => { throw new Error('Network is forbidden'); }));
after(() => mock.restoreAll());

test('decrypts AES-256-GCM and selects only the exact normalized model in a shared bucket', async () => {
  const wanted = [row(' plk110 '), row('PLK110', '17.0.0.101')];
  const f = fixture([...wanted, row(collidingModel('PLK110')), row('PLK110-PRO')]);
  assert.deepEqual(await loadModelRows(f.env, '\tPlK110\n'), wanted);
  assert.deepEqual(f.calls, [INDEX, bucketKey('PLK110')]);
  assert.equal(bucket('PLK110'), '06');
});

test('hashes normalized models as UTF-8, including Unicode case expansion and JS trim', async () => {
  const wanted = row('\ufeff真我ß \u3000');
  const f = fixture([wanted]);
  assert.equal(bucket('真我SS'), '14');
  assert.deepEqual(await loadModelRows(f.env, ' 真我ss '), [wanted]);
  assert.deepEqual(f.calls, [INDEX, `xsroot_link_v2:${REVISION}:14`]);
});

test('valid empty buckets and unmatched models return [] rather than a fallback', async () => {
  const f = fixture();
  assert.deepEqual(await loadModelRows(f.env, 'MISSING'), []);
  assert.deepEqual(await loadModelRows(f.env, collidingModel('PLK110')), []);
});

test('keeps row fields and visibility policy for the caller to apply', async () => {
  const hidden = { ...row('PLK110'), 地区: 'IN', 机型: '海外版' };
  const f = fixture([hidden]);
  assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [hidden]);
});

test('missing or invalid manifests always fall back without a bucket read', async t => {
  const manifest = { schema: 2, revision: REVISION, buckets: 32 };
  const invalid = [null, '', '{', 'null', '[]', JSON.stringify({ ...manifest, schema: '2' }),
    JSON.stringify({ ...manifest, buckets: 31 }), JSON.stringify({ ...manifest, buckets: '32' }),
    JSON.stringify({ ...manifest, revision: 'A'.repeat(24) }),
    JSON.stringify({ ...manifest, revision: REVISION + '\n' }),
    JSON.stringify({ ...manifest, revision: 'not-a-revision' })];
  for (const raw of invalid) await t.test(String(raw), async () => {
    const f = fixture();
    f.data.set(INDEX, raw);
    assert.equal(await loadModelRows(f.env, 'PLK110'), null);
    assert.deepEqual(f.calls, [INDEX]);
  });
});

test('re-reads the manifest on cache hits and follows revision changes without old rows', async () => {
  const f = fixture();
  assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110')]);
  f.data.delete(INDEX);
  assert.equal(await loadModelRows(f.env, 'PLK110'), null);
  const revision = 'b'.repeat(24);
  f.data.set(INDEX, JSON.stringify({ schema: 2, revision, buckets: 32 }));
  assert.equal(await loadModelRows(f.env, 'PLK110'), null); // expired/missing new bucket
  f.data.set(bucketKey('PLK110', revision), encrypt({ revision, rows: [row('PLK110', 'new')] }));
  assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110', 'new')]);
  assert.equal(f.reads(INDEX), 4);
});

test('missing, stale, malformed, or tampered bucket values fall back and are not cached', async t => {
  const good = encrypt({ revision: REVISION, rows: [row('PLK110')] });
  const tampered = Buffer.from(good, 'base64');
  tampered[tampered.length - 1] ^= 1;
  const invalid = [null, 'not base64!', Buffer.alloc(27).toString('base64'), tampered.toString('base64'),
    encrypt('{'), encrypt('null'), encrypt({ revision: 'b'.repeat(24), rows: [] }),
    ...[null, {}, 'rows', [null], [[]], [7]].map(rows => encrypt({ revision: REVISION, rows }))];
  for (const [i, raw] of invalid.entries()) await t.test(`invalid bucket ${i}`, async () => {
    const f = fixture();
    const key = bucketKey('PLK110');
    f.data.set(key, raw);
    assert.equal(await loadModelRows(f.env, 'PLK110'), null);
    f.data.set(key, good);
    assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110')]);
    assert.equal(f.reads(key), 2);
  });
});

test('rejects malformed and wrong secrets even after the same KV binding has a warm cache', async () => {
  const f = fixture();
  assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110')]);
  assert.equal(await loadModelRows({ ...f.env, DB_ENC_KEY: '22'.repeat(32) }, 'PLK110'), null);
  for (const secret of [undefined, '', '11'.repeat(16), 'g'.repeat(64), KEY + '\n']) {
    assert.equal(await loadModelRows({ ...f.env, DB_ENC_KEY: secret }, 'PLK110'), null);
  }
  assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110')]);
  assert.equal(f.reads(bucketKey('PLK110')), 3);
});

test('KV and environment errors return null for fallback', async () => {
  assert.equal(await loadModelRows(undefined, 'PLK110'), null);
  assert.equal(await loadModelRows({ DB_ENC_KEY: KEY }, 'PLK110'), null);
  const f = fixture();
  f.env.USERS_KV.get = async () => { throw new Error('KV unavailable'); };
  assert.equal(await loadModelRows(f.env, 'PLK110'), null);
  const g = fixture();
  const get = g.env.USERS_KV.get;
  g.env.USERS_KV.get = key => key === INDEX ? get(key) : Promise.reject(new Error('bucket unavailable'));
  assert.equal(await loadModelRows(g.env, 'PLK110'), null);
});

test('caches buckets across models, isolates returned records, and expires after five minutes', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const collision = collidingModel('PLK110');
  const f = fixture([row('PLK110'), row(collision)]);
  const first = await loadModelRows(f.env, 'PLK110');
  first[0]['链接'].push('https://changed.invalid/');
  first[0]['版本'] = 'changed';
  assert.deepEqual(await loadModelRows(f.env, collision), [row(collision)]);
  now += 5 * 60 * 1000 - 1;
  assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110')]);
  assert.equal(f.reads(bucketKey('PLK110')), 1);
  now += 1;
  f.data.delete(bucketKey('PLK110'));
  assert.equal(await loadModelRows(f.env, 'PLK110'), null);
  assert.equal(f.reads(bucketKey('PLK110')), 2);
  assert.equal(f.reads(INDEX), 4);
});

test('the per-binding cache keeps at most 32 entries across revision changes', async () => {
  const f = fixture();
  for (let i = 0; i < 33; i++) {
    const revision = i.toString(16).padStart(24, '0');
    f.data.set(INDEX, JSON.stringify({ schema: 2, revision, buckets: 32 }));
    f.data.set(bucketKey('PLK110', revision), encrypt({ revision, rows: [row('PLK110', String(i))] }));
    assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110', String(i))]);
  }
  const oldest = '0'.repeat(24);
  f.data.set(INDEX, JSON.stringify({ schema: 2, revision: oldest, buckets: 32 }));
  f.data.delete(bucketKey('PLK110', oldest));
  assert.equal(await loadModelRows(f.env, 'PLK110'), null);
  assert.equal(f.reads(bucketKey('PLK110', oldest)), 2);
});

test('never shares buckets across KV bindings, even with identical keys and revisions', async () => {
  const a = fixture([row('PLK110', 'environment A')]);
  const b = fixture([row('PLK110', 'environment B')]);
  const c = fixture([row('PLK110', 'different secret')], '33'.repeat(32));
  for (const f of [a, b, c, a]) {
    const expected = f === a ? 'environment A' : f === b ? 'environment B' : 'different secret';
    assert.deepEqual(await loadModelRows(f.env, 'PLK110'), [row('PLK110', expected)]);
    assert.equal(f.reads(bucketKey('PLK110')), 1);
  }
});
