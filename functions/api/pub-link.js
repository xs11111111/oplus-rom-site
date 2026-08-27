// POST /api/pub-link —— 免登录查询接口（供另一台服务器上的工具使用）
// 与 /api/link 的区别：不需要账号登录 token，只做 IP 限速 + 可选共享密钥(PUB_API_KEY)。
// body: { model, versions: ["版本串", ...], type?, key? }
//   匹配规则与 /api/link 完全一致：型号精确 + 任一版本字段命中。
// 限流：每 IP 20 次/分（固定机器调用足够；比登录接口更严，防止被爬）。
// 可选：配置环境变量 PUB_API_KEY 后，必须携带 X-API-Key 头或 key 参数才可用。
import { json, readBody, clientIp } from './_lib.js';

const RATE_IP_LIMIT = 20;
async function checkRate(env, key, limit) {
  const minute = Math.floor(Date.now() / 60000);
  const k = 'rl:publink:' + key + ':' + minute;
  const cur = parseInt((await env.USERS_KV.get(k)) || '0', 10);
  if (cur >= limit) return false;
  await env.USERS_KV.put(k, String(cur + 1), { expirationTtl: 90 });
  return true;
}

const KV_DB_ENC = 'xsroot_db_v1_enc';
const KV_DB_KEY = 'xsroot_db_v1';
const DB_NAME = 'OPLUS全部版本信息_CN_标准格式.json';

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

/// AES-256-GCM 解密（base64(nonce12 + ciphertext+tag16)）
async function decryptDb(raw, keyHex) {
  if (!keyHex || keyHex.length !== 64) return null;
  try {
    const bin = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    if (bin.length < 12 + 16) return null;
    const nonce = bin.slice(0, 12);
    const ct = bin.slice(12);
    const key = await crypto.subtle.importKey(
      'raw', hexToBytes(keyHex), { name: 'AES-GCM' }, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, ct);
    return new TextDecoder().decode(plain);
  } catch (e) {
    return null;
  }
}

/// 读取数据库 JSON 文本：KV 加密 -> KV 明文 -> GitHub 兜底
async function loadDbText(env) {
  try {
    const enc = await env.USERS_KV.get(KV_DB_ENC);
    if (enc) {
      const plain = await decryptDb(enc, String(env.DB_ENC_KEY || ''));
      if (plain) return plain;
    }
  } catch (e) { /* 忽略 */ }
  try {
    const raw = await env.USERS_KV.get(KV_DB_KEY);
    if (raw) return raw;
  } catch (e) { /* 忽略 */ }
  try {
    const url = 'https://raw.githubusercontent.com/xs807/oplus-rom-site/main/database/' +
      encodeURIComponent(DB_NAME);
    const r = await fetch(url, { headers: { 'User-Agent': 'xsroot-site' } });
    if (r.ok) {
      const t = await r.text();
      try { await env.USERS_KV.put(KV_DB_KEY, t); } catch (e) { /* 忽略 */ }
      return t;
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

function norm(s) {
  return String(s || '').trim().toUpperCase();
}

function normalizeLinks(v) {
  if (typeof v === 'string') {
    const s = v.trim();
    return s ? [s] : [];
  }
  if (Array.isArray(v)) {
    const out = [];
    for (const x of v) {
      if (typeof x === 'string' && x.trim()) out.push(x.trim());
      else if (x && typeof x === 'object' && typeof x['链接'] === 'string' && x['链接'].trim()) {
        out.push(x['链接'].trim());
      }
    }
    return [...new Set(out)];
  }
  return [];
}

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const model = norm(body.model || '');
  const versions = Array.isArray(body.versions)
    ? body.versions.map((v) => norm(v)).filter(Boolean)
    : [];
  const type = String(body.type || '').trim();

  if (!model) return json(400, { ok: false, error: '缺少型号 model' });
  if (versions.length === 0) return json(400, { ok: false, error: '缺少版本 versions' });

  // 可选共享密钥：配置了 PUB_API_KEY 后必须匹配（另一台服务器两端配置同一个 key）
  const pubKey = String(env.PUB_API_KEY || '').trim();
  if (pubKey) {
    const headerKey = String(request.headers.get('X-API-Key') || '').trim();
    const bodyKey = String(body.key || '').trim();
    if (headerKey !== pubKey && bodyKey !== pubKey) {
      return json(401, { ok: false, error: '缺少或错误的共享密钥 X-API-Key' });
    }
  }

  const ip = clientIp(request);
  // 限速：每 IP 每分钟 20 次
  if (ip && !(await checkRate(env, 'ip:' + ip, RATE_IP_LIMIT))) {
    return json(429, { ok: false, error: '请求过于频繁，请稍后再试（每 IP 每分钟 20 次）' });
  }

  const text = await loadDbText(env);
  if (!text) return json(404, { ok: false, error: '数据库尚未上传' });
  let arr;
  try {
    const j = JSON.parse(text);
    arr = Array.isArray(j) ? j : (j['结果'] || []);
  } catch (e) {
    return json(500, { ok: false, error: '数据库解析失败' });
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    return json(404, { ok: false, error: '数据库为空' });
  }

  const seenUrl = new Set();
  const results = [];
  for (const r of arr) {
    if (norm(r['型号']) !== model) continue;
    const typeOk = !type || norm(r['类型']).includes(type);
    if (!typeOk) continue;
    const keys = [r['版本'], r['版本名'], r['OS版本'], r['文件名'], r['OTA版本']];
    if (!versions.some((v) => keys.some((k) => norm(k) === v))) continue;
    const links = normalizeLinks(r['链接']).filter((u) => {
      if (seenUrl.has(u)) return false;
      seenUrl.add(u);
      return true;
    });
    results.push({
      品牌: r['品牌'] || '',
      机型: r['机型'] || '',
      型号: r['型号'] || '',
      类型: r['类型'] || '',
      版本: r['版本'] || '',
      版本名: r['版本名'] || '',
      OTA版本: r['OTA版本'] || '',
      安全补丁: r['安全补丁'] || '',
      地区: r['地区'] || '',
      链接: links,
    });
  }
  return json(200, { ok: true, count: results.length, model, results });
}

export async function onRequestOptions() {
  return json(204, {});
}
