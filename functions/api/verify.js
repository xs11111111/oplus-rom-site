import { json, listUsers, nameOfToken, migrateLegacy, clientIp, getBan } from './_lib.js';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const machine = url.searchParams.get('machine') || '';
  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  await migrateLegacy(env);
  const users = await listUsers(env);
  const name = nameOfToken(users, token);
  if (!name) return json(401, { ok: false, error: '令牌无效或已过期' });
  const u = users[name];
  if (u.banned) return json(403, { ok: false, banned: true, error: '账户已被封禁' });
  return json(200, { ok: true, username: name });
}
