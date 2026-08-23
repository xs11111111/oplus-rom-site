// POST /api/admin/unban_mac —— 解封机器码
import { json, readBody, getUser, isAdminOf, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await getUser(env, body.admin_user);
  if (!isAdminOf({ [body.admin_user]: admin }, body.admin_user, body.admin_token)) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const mac = String(body.machine || '').trim();
  if (!mac) return json(400, { ok: false, error: '缺少机器码' });
  await env.USERS_KV.delete('ban:mac:' + mac);
  await env.USERS_KV.delete('fail:mac:' + mac);
  return json(200, { ok: true });
}
