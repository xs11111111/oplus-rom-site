import { json, getUser, putUser, migrateLegacy, clientIp, getBan, hashToken } from './_lib.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const machine = url.searchParams.get('machine') || '';
  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  await migrateLegacy(env);
  // Durable Object 强一致会话校验（新设备登录后旧令牌立即失效）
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
  if (!valid) return json(401, { ok: false, error: '令牌无效或已过期' });
  const u = await getUser(env, name);
  if (u && u.banned) return json(403, { ok: false, banned: true, error: '账户已被封禁' });
  // 低频记录最近请求（后台显示在线/封禁用）：5 分钟一次，避免耗尽 KV 每日 put 额度
  if (u && ip) {
    try {
      const lastAt = u.last_request_at || 0;
      if (Date.now() - lastAt > 5 * 60 * 1000) {
        u.last_request_ip = ip;
        u.last_request_at = Date.now();
        await putUser(env, name, u);
      }
    } catch (e) { /* 记录失败不影响校验 */ }
  }
  // 低频续期（10 分钟一次）：会话有效性以 Durable Object 为准，KV 仅兜底
  if (u && !u.is_test && (u.token === token || u.token === (await hashToken(token)))) {
    try {
      const lastVer = u.last_verify_at || 0;
      if (Date.now() - lastVer > 10 * 60 * 1000) {
        u.last_verify_at = Date.now();
        u.token_expires = Date.now() + (24 * 3600 * 1000);
        await putUser(env, name, u);
      }
    } catch (e) { /* 续期失败不影响校验 */ }
  }
  return json(200, { ok: true, username: name });
}
