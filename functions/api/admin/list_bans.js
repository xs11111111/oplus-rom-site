// POST /api/admin/list_bans —— 查看封禁名单（IP / 机器码）
import { json, readBody, getUser, isAdminOf, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await getUser(env, body.admin_user);
  if (!isAdminOf({ [body.admin_user]: admin }, body.admin_user, body.admin_token)) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const ips = [];
  const macs = [];
  let cursor;
  do {
    const page = await env.USERS_KV.list({ prefix: 'ban:', cursor });
    for (const k of page.keys) {
      const raw = await env.USERS_KV.get(k.name);
      if (k.name.startsWith('ban:ip:')) ips.push({ ip: k.name.slice(7), reason: raw || '' });
      if (k.name.startsWith('ban:mac:')) macs.push({ machine: k.name.slice(8), reason: raw || '' });
    }
    cursor = page.cursor;
  } while (cursor);
  return json(200, { ok: true, ips, macs });
}
