// GET /api/db —— 目录模式：只返回 机型/型号 清单（不含任何下载链接）
// 链接只能通过 POST /api/link（型号 + 版本串）查询，且有限速。
// 安全：需要有效登录令牌；未登录返回 401。
import { json, getUser, migrateLegacy, clientIp, getBan } from './_lib.js';
import { isSiteVisible } from './_regions.js';

const RATE_USER_LIMIT = 15;
const RATE_IP_LIMIT = 30;
async function checkRate(env, key, limit) {
  // 计数走 Durable Object，避免消耗 KV 每日 put 额度
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=rate', {
      method: 'POST',
      body: JSON.stringify({ key: 'db:' + key, limit, windowSec: 60 }),
    });
    const data = await resp.json();
    return data.ok === true;
  } catch (e) {
    return true;
  }
}

const KV_DB_ENC = 'xsroot_db_v1_enc';
const KV_DB_KEY = 'xsroot_db_v1';
const DB_NAME = '_server_db.json';   // 合并库（OPLUS + 联想 + vivo/iQOO）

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
    const url = 'https://raw.githubusercontent.com/xs11111111/oplus-rom-site/main/database/' +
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

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ')
    ? auth.slice(7).trim()
    : (url.searchParams.get('token') || '');
  const machine = url.searchParams.get('machine') || '';
  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  await migrateLegacy(env);

  let valid = false;
  let kicked = false;
  let name = '';
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=verify', {
      method: 'POST',
      body: JSON.stringify({ token, device: machine }),
    });
    const data = await resp.json();
    valid = data.valid === true;
    kicked = data.kicked === true;
    name = String(data.username || '');
  } catch (e) { /* DO 不可用时按令牌无效处理 */ }
  if (kicked) return json(403, { ok: false, kicked: true, error: '账号已在其他设备登录，本机登录已关闭' });
  if (!valid) return json(401, { ok: false, error: '登录已失效，请重新登录' });
  const u = await getUser(env, name);
  if (!u) return json(401, { ok: false, error: '账户不存在或已被删除' });
  if (u.banned) return json(403, { ok: false, banned: true, error: '账户已被封禁' });

  if (name && !(await checkRate(env, 'u:' + name, RATE_USER_LIMIT))) {
    return json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
  }
  if (ip && !(await checkRate(env, 'ip:' + ip, RATE_IP_LIMIT))) {
    return json(429, { ok: false, error: '请求过于频繁，请稍后再试' });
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

  arr = arr.filter(isSiteVisible);
  // 目录模式：去重型号清单，不含链接
  const seen = new Set();
  const models = [];
  for (const r of arr) {
    const brand = r['品牌'] || '';
    const name2 = r['机型'] || '';
    const m = r['型号'] || '';
    const key = brand + '|' + m;
    if (!m || seen.has(key)) continue;
    seen.add(key);
    models.push({ 品牌: brand, 机型: name2, 型号: m });
  }
  return json(200, {
    ok: true,
    mode: 'catalog',
    total: arr.length,
    model_count: models.length,
    models,
  });
}
