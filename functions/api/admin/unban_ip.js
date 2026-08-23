// POST /api/admin/unban_ip —— 解封 IP
import { json, readBody, getUser, isAdminOf, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await getUser(env, body.admin_user);
  if (!isAdminOf({ [body.admin_user]: admin }, body.admin_user, body.admin_token)) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const ip = String(body.ip || '').trim();
  if (!ip) return json(400, { ok: false, error: '缺少 IP' });
  await env.USERS_KV.delete('ban:ip:' + ip);
  await env.USERS_KV.delete('fail:ip:' + ip);
  return json(200, { ok: true });
}
