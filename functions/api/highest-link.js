// POST /api/highest-link —— 按「型号」返回该型号最高版本的一条链接（卡刷包优先）
// 用途：ROOT 工具在 OPPO/一加/真我 设备当前版本匹配不到链接、且内核 >=5.1（5.4 除外）时，
//       自动取最高版本链接进行云提取 init_boot。
// body: { token, machine, model }
// 鉴权与 /api/link 一致（登录令牌 + DO 强一致会话）；限速 每用户 15 次/分、每 IP 30 次/分。
import { json, readBody, getUser, migrateLegacy, clientIp, getBan } from './_lib.js';

const RATE_USER_LIMIT = 15;
const RATE_IP_LIMIT = 30;
async function checkRate(env, key, limit) {
  const minute = Math.floor(Date.now() / 60000);
  const k = 'rl:highest:' + key + ':' + minute;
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

/// 版本排序键：优先 OTA 版本末尾 12 位时间戳，其次 ColorOS 版本数字
function sortKey(r) {
  const ota = String(r['OTA版本'] || '');
  const tm = ota.match(/_(\d{12})$/);
  const ts = tm ? parseInt(tm[1], 10) : 0;
  const cv = String(r['版本'] || '');
  const cm = cv.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  const cvNum = cm
    ? parseInt(cm[1]) * 1e9 + parseInt(cm[2]) * 1e6 + parseInt(cm[3]) * 1e3 + parseInt(cm[4])
    : 0;
  return ts * 1e10 + cvNum;
}

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const token = String(body.token || '').trim();
  const machine = String(body.machine || '').trim();
  const model = norm(body.model || '');

  if (!token) return json(401, { ok: false, error: '登录已失效，请重新登录' });
  if (!model) return json(400, { ok: false, error: '缺少型号 model' });

  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  await migrateLegacy(env);

  let valid = false;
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
    name = String(data.username || '');
  } catch (e) { /* DO 不可用按无效处理 */ }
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
  if (!Array.isArray(arr) || arr.length === 0) return json(404, { ok: false, error: '数据库为空' });

  // 收集该型号全部有链接的记录
  const rows = arr.filter((r) => norm(r['型号']) === model);
  const withLinks = rows
    .map((r) => ({ ...r, __links: normalizeLinks(r['链接']) }))
    .filter((r) => r.__links.length > 0);
  if (withLinks.length === 0) return json(404, { ok: false, error: '该型号没有可用链接' });

  // 卡刷包优先，其次线刷包；同类内按版本排序取最高
  const card = withLinks.filter((r) => norm(r['类型']).includes('卡刷'));
  const group = card.length > 0 ? card : withLinks;
  group.sort((a, b) => sortKey(b) - sortKey(a));

  const top = group[0];
  return json(200, {
    ok: true,
    model,
    品牌: top['品牌'] || '',
    机型: top['机型'] || '',
    类型: top['类型'] || '',
    版本: top['版本'] || '',
    OTA版本: top['OTA版本'] || '',
    链接: top.__links,
  });
}

export async function onRequestOptions() {
  return json(204, {});
}
