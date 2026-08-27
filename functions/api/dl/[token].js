// 一次性下载令牌消费：校验通过 → 立即销毁令牌 → 302 到 123 直链签名 URL（短时效）
// 下载本体由用户直连 123 云盘 CDN，不经过本服务器中转
// GET /api/dl/{token}
import { json, clientIp, now, md5hex } from '../_lib.js';

const DL_PREFIX = 'dl:';
const DL_123_TTL = 300;   // 123 签名直链有效期（秒），过期即失效，防盗刷

function sign123Url(originURL, privateKey, uid, validSeconds) {
  const ts = Math.floor((Date.now() + validSeconds * 1000) / 1000); // 过期时间戳（秒）
  const rand = Math.floor(Math.random() * 1000000);                 // 随机正整数
  const objURL = new URL(originURL);
  const unsigned = `${decodeURIComponent(objURL.pathname)}-${ts}-${rand}-${uid}-${privateKey}`;
  const authKey = `${ts}-${rand}-${uid}-${md5hex(unsigned)}`;
  objURL.searchParams.append('auth_key', authKey);
  return objURL.toString();
}

export async function onRequestGet({ request, env, params }) {
  const token = String(params.token || '');
  if (!token) return json(400, { ok: false, error: '缺少下载令牌' });
  const dlKey = DL_PREFIX + token;
  const raw = await env.USERS_KV.get(dlKey);
  if (!raw) return json(404, { ok: false, error: '下载链接不存在或已销毁' });

  let rec;
  try { rec = JSON.parse(raw); } catch {
    await env.USERS_KV.delete(dlKey);
    return json(404, { ok: false, error: '下载链接无效' });
  }

  const ip = clientIp(request);
  // 已用过 → 销毁
  if (rec.used) {
    await env.USERS_KV.delete(dlKey);
    return json(404, { ok: false, error: '下载链接已使用' });
  }
  // 已过期 → 销毁
  if (rec.exp < now()) {
    await env.USERS_KV.delete(dlKey);
    return json(404, { ok: false, error: '下载链接已过期' });
  }
  // IP 不匹配（被转发/盗用）→ 销毁
  if (rec.ip && rec.ip !== ip) {
    await env.USERS_KV.delete(dlKey);
    return json(403, { ok: false, error: '下载链接与请求设备不匹配' });
  }

  // 先标记已用（下载完即销毁），再签发直链
  rec.used = true;
  await env.USERS_KV.put(dlKey, JSON.stringify(rec), { expirationTtl: 300 });

  try {
    const base = String(env.DL_123_BASE || '').replace(/\/+$/, '');
    const uid = String(env.DL_123_UID || '').trim();
    const key = String(env.DL_123_KEY || '');
    if (!base || !uid || !key) return json(500, { ok: false, error: '服务端未配置直链参数' });
    const originURL = base + rec.path;
    const ttl = parseInt(env.DL_123_TTL || String(DL_123_TTL), 10) || DL_123_TTL;
    const signed = sign123Url(originURL, key, uid, ttl);
    return Response.redirect(signed, 302);
  } catch (e) {
    return json(500, { ok: false, error: '生成下载地址失败，请重新获取' });
  }
}

export async function onRequestOptions() {
  return json(204, {});
}
