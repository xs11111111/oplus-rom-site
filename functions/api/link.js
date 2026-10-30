// POST /api/link —— 按「型号 + 候选版本串」查询链接（不返回全量数据库）
// body: { token, machine, model, versions: ["版本串", ...], type? }
//   匹配：型号精确（忽略大小写），记录的 版本/版本名/OS版本/文件名/OTA版本
//         任一字段与任一候选版本串相等即命中；type 可限 卡刷包/线刷包。
// 限流：每用户 30 次/分，每 IP 60 次/分。
import { json, readBody, getUser, migrateLegacy, clientIp, getBan, doCall, sha256Hex, guardRate } from './_lib.js';
import { verifySolution } from './_altcha.js';
import { isAllowedC16Url, signC16Url } from './_c16.js';
import { isSiteVisible } from './_regions.js';

const RATE_USER_LIMIT = 30;      // 登录用户：每小时 30 条
const RATE_IP_LIMIT = 30;        // 同一 IP：每小时最多 30 条（含匿名）
async function checkRate(env, key, limit) {
  // 计数走 Durable Object（SQLite），避免消耗 KV 每日 put 额度
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=rate', {
      method: 'POST',
      body: JSON.stringify({ key: 'link:' + key, limit, windowSec: 3600 }),
    });
    const data = await resp.json();
    return data.ok === true;
  } catch (e) {
    // DO 不可用时放行（避免误伤正常用户）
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
  const token = String(body.token || '').trim();
  const machine = String(body.machine || '').trim();
  const model = norm(body.model || '');
  const versions = Array.isArray(body.versions)
    ? body.versions.map((v) => norm(v)).filter(Boolean)
    : [];
  const type = String(body.type || '').trim();

  if (!model) return json(400, { ok: false, error: '缺少型号 model' });
  if (versions.length === 0) return json(400, { ok: false, error: '缺少版本 versions' });

  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  await migrateLegacy(env);

  // 调用来源：
  //   tool = ROOT 工具（必须携带有效登录令牌，且该工具会话在线）
  //   其它 = 网站页面（免登录，但必须通过 ALTCHA 人机验证）
  const clientTag = String(body.client || request.headers.get('X-Client') || '').trim().toLowerCase();
  const isTool = clientTag === 'tool';

  // 登录用户名（工具来源才有值）；限速与测试账号放宽都用它
  let name = '';
  let u = null;

  if (isTool) {
    const tk = String(body.token || '').trim();
    if (!tk) {
      return json(401, { ok: false, needLogin: true, error: '请先登录 ROOT 工具后再查询' });
    }
    let valid = false, kicked = false, uname = '';
    try {
      const sid = env.SESSION.idFromName('global');
      const stub = env.SESSION.get(sid);
      const resp = await stub.fetch('https://session/do?action=verify', {
        method: 'POST',
        body: JSON.stringify({ token: tk, device: machine }),
      });
      const d = await resp.json();
      valid = d.valid === true;
      kicked = d.kicked === true;
      uname = String(d.username || '');
    } catch (e) { /* DO 不可用时按无效处理 */ }
    if (kicked) return json(403, { ok: false, kicked: true, error: '账号已在其他设备登录，本机登录已关闭' });
    if (!valid) return json(401, { ok: false, needLogin: true, error: '登录状态无效或已过期，请重新登录 ROOT 工具' });
    name = uname;
    u = await getUser(env, uname);
    if (!u) return json(401, { ok: false, needLogin: true, error: '账户不存在或已被删除' });
    if (u.banned) return json(403, { ok: false, banned: true, error: '账户已被封禁' });
    // 工具来源：已通过登录校验，不再要求人机验证
  } else {

    // 网站来源：必须通过 ALTCHA 人机验证
    const altcha = String(body.altcha || '').trim();
    if (!altcha) {
      return json(403, { ok: false, needCaptcha: true, error: '请先完成人机验证' });
    }
    const vres = await verifySolution(env, altcha);
    if (!vres.ok) {
      return json(403, { ok: false, needCaptcha: true, error: '人机验证失败：' + vres.error });
    }
    // 服务端状态校验（替代纯客户端校验）：
    //   挑战必须是本站签发、未过期、来源一致，且只能使用一次
    const ipHashA = ip ? await sha256Hex(ip + '|xsroot-altcha') : '';
    const chk = await doCall(env, 'altcha_check', { salt: vres.salt, ip: ipHashA, consume: true });
    if (!chk || chk.ok !== true) {
      return json(403, {
        ok: false,
        needCaptcha: true,
        error: (chk && chk.error) || '验证无效，请重新验证',
      });
    }
  }

  // 限速：登录用户（工具来源）按用户维度，匿名（网站）按 IP 维度
  const userRateLimit = (u && u.is_test) ? 1000 : RATE_USER_LIMIT;
  if (name && !(await guardRate(env, name, 'link_u', userRateLimit, 3600))) {
    return json(429, { ok: false, error: '请求过于频繁，请稍后再试（每账号每小时 30 条）' });
  }
  if (ip && !(await guardRate(env, ip, 'link_ip', RATE_IP_LIMIT, 3600))) {
    // 超限即自动封禁该来源（阶梯：10 分钟 → 1 小时 → 24 小时）
    return json(403, {
      ok: false,
      banned: true,
      error: '访问被拒绝：请求次数超过限制，请稍后再试',
    });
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
    if (!isSiteVisible(r)) continue;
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
    const result = {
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
    };

    // 网页端已经完成一次性人机验证：在同一个请求内直接签名 ColorOS 16 链接，
    // 避免前端再调用第二个接口，也杜绝绕过验证码直接调用签名服务。
    if (!isTool && links.some(isAllowedC16Url)) {
      const resolved = await Promise.all(links.map(async (url) => {
        if (!isAllowedC16Url(url)) return { ok: true, location: url };
        return signC16Url(url);
      }));
      result['链接'] = resolved.filter((x) => x.ok).map((x) => x.location);
      const failed = resolved.filter((x) => !x.ok).map((x) => x.error);
      if (failed.length) result['签名错误'] = [...new Set(failed)].join('；');
    }
    results.push(result);
  }
  return json(200, { ok: true, count: results.length, model, results });
}

export async function onRequestOptions() {
  return json(204, {});
}
