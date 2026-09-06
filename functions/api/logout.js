// POST /api/logout —— 退出登录：立即作废当前令牌
// 同时清理会话服务（DO）与用户 KV 中的令牌，关闭程序后令牌不可再使用。
import { json, readBody, getUser, putUser, clientIp, getBan } from './_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const token = String(body.token || '');
  const username = String(body.username || '').trim();
  const machine = String(body.machine || '').trim();
  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });

  // 会话服务：删除令牌映射与会话记录
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const q = new URLSearchParams();
    if (username) q.set('username', username);
    if (token) q.set('token', token);
    if (machine) q.set('device', machine);
    await stub.fetch('https://session/do?action=logout&' + q.toString(), { method: 'POST' });
  } catch (e) { /* 会话服务不可用时仍尝试清理 KV */ }

  // 用户 KV：清掉令牌字段，旧令牌彻底失效
  if (username) {
    const u = await getUser(env, username);
    if (u) {
      delete u.token;
      delete u.token_expires;
      try { await putUser(env, username, u); } catch (e) { /* 忽略 */ }
    }
  }
  return json(200, { ok: true });
}

export async function onRequestOptions() {
  return json(204, {});
}
