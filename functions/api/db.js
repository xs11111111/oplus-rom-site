// GET /api/db —— 返回完整 OPLUS 数据库（JSON）
// 安全：需要有效登录令牌（Authorization: Bearer <token> 或 ?token=），
//       令牌校验与会话/verify 同一套强一致逻辑；未登录返回 401。
// 数据源：KV（xsroot_db_v1，管理员上传 / 每日工作流自动更新）；
//         未上传时回退 GitHub 仓库中的数据库文件。
import { json, getUser, migrateLegacy, clientIp, getBan } from './_lib.js';

const KV_DB_KEY = 'xsroot_db_v1';
const DB_NAME = 'OPLUS全部版本信息_CN_标准格式.json';

function respond(raw) {
  return new Response(raw, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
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

  // 令牌校验：与 /api/verify 同一套强一致会话逻辑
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
  if (u && u.banned) return json(403, { ok: false, banned: true, error: '账户已被封禁' });

  try {
    const raw = await env.USERS_KV.get(KV_DB_KEY);
    if (raw) return respond(raw);
  } catch (e) { /* 忽略 KV 错误，走回退 */ }

  // 回退：GitHub 仓库中的数据库（每日工作流提交更新）
  try {
    const url = 'https://raw.githubusercontent.com/xs807/oplus-rom-site/main/database/' +
      encodeURIComponent(DB_NAME);
    const r = await fetch(url, { headers: { 'User-Agent': 'xsroot-site' } });
    if (r.ok) {
      const t = await r.text();
      try { await env.USERS_KV.put(KV_DB_KEY, t); } catch (e) { /* 缓存失败忽略 */ }
      return respond(t);
    }
  } catch (e) { /* 忽略 */ }

  return json(404, { ok: false, error: '数据库尚未上传' });
}
