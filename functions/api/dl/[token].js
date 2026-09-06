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
  const ip = clientIp(request);

  // 令牌校验 / 标记已用：走 Durable Object（不写 KV）
  let rec = null;
  let code = 404;
  let errMsg = '下载链接不存在或已销毁';
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=dl_consume', {
      method: 'POST',
      body: JSON.stringify({ token, ip }),
    });
    const data = await resp.json();
    if (data.ok) {
      rec = data;
    } else {
      code = data.code || 404;
      errMsg = data.error || errMsg;
    }
  } catch (e) {
    code = 503;
    errMsg = '下载校验服务不可用，请重新获取';
  }
  if (!rec) return json(code, { ok: false, error: errMsg });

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
