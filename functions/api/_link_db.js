// Small mutable index + immutable AES-GCM buckets. The caller retains visibility,
// version and authorization checks, and falls back to the full database on null.
const INDEX_KEY = 'xsroot_link_index_v2';
const BUCKET_COUNT = 32;
const CACHE_TTL_MS = 5 * 60 * 1000;
const bucketCaches = new WeakMap();
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function normalizeModel(model) {
  return String(model || '').trim().toUpperCase();
}

function validManifest(manifest) {
  return manifest && manifest.schema === 2 && manifest.buckets === BUCKET_COUNT &&
    typeof manifest.revision === 'string' && manifest.revision.length === 24 &&
    /^[0-9a-f]{24}$/.test(manifest.revision);
}

async function decryptBucket(raw, keyHex, revision) {
  if (typeof raw !== 'string') return null;
  const bin = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
  if (bin.length < 12 + 16) return null;
  const keyBytes = Uint8Array.from(keyHex.match(/../g), byte => parseInt(byte, 16));
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bin.subarray(0, 12), tagLength: 128 }, key, bin.subarray(12));
  const payload = JSON.parse(decoder.decode(plain));
  if (!payload || payload.revision !== revision || !Array.isArray(payload.rows) ||
      payload.rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    return null;
  }
  return payload.rows;
}

/**
 * Return only rows whose 型号 exactly matches trim + uppercase(model).
 * [] means a valid bucket has no match; null means use the existing full-DB path.
 * No visibility filtering is performed here: the API must still apply its policy.
 */
export async function loadModelRows(env, model) {
  try {
    const kv = env.USERS_KV;
    const keyHex = String(env.DB_ENC_KEY || '').toLowerCase();
    if (!kv || typeof kv.get !== 'function' || keyHex.length !== 64 ||
        !/^[0-9a-f]{64}$/.test(keyHex)) return null;

    // Always re-read the small manifest, including when a bucket is cached.
    const rawIndex = await kv.get(INDEX_KEY);
    if (!rawIndex) return null;
    const manifest = JSON.parse(rawIndex);
    if (!validManifest(manifest)) return null;

    const normalized = normalizeModel(model);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(normalized)));
    const bucket = (hash[0] % BUCKET_COUNT).toString(16).padStart(2, '0');
    const bucketKey = `xsroot_link_v2:${manifest.revision}:${bucket}`;

    // KV bindings are the WeakMap identity; a changed secret discards that cache.
    let cache = bucketCaches.get(kv);
    if (!cache || cache.keyHex !== keyHex) {
      cache = { keyHex, buckets: new Map() };
      bucketCaches.set(kv, cache);
    }
    const entry = cache.buckets.get(bucketKey);
    let rows;
    if (entry && entry.expiresAt > Date.now()) {
      rows = entry.rows;
      cache.buckets.delete(bucketKey);
      cache.buckets.set(bucketKey, entry);
    } else {
      cache.buckets.delete(bucketKey);
      const raw = await kv.get(bucketKey);
      if (!raw) return null;
      rows = await decryptBucket(raw, keyHex, manifest.revision);
      if (rows === null) return null;
      cache.buckets.set(bucketKey, { rows, expiresAt: Date.now() + CACHE_TTL_MS });
      while (cache.buckets.size > BUCKET_COUNT) {
        cache.buckets.delete(cache.buckets.keys().next().value);
      }
    }
    // Callers can transform results without mutating decrypted cached records.
    return structuredClone(rows.filter(row => normalizeModel(row['型号']) === normalized));
  } catch {
    // KV failures, malformed JSON/base64, stale revisions and GCM failures all
    // use the same fallback contract. Never cache unsuccessful reads.
    return null;
  }
}
