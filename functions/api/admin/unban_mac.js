// POST /api/admin/unban_mac —— 解封机器码
import { json, readBody, getUser, verifyAdmin, migrateLegacy, removeBan, clearFails } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const mac = String(body.machine || '').trim();
  if (!mac) return json(400, { ok: false, error: '缺少机器码' });
  await removeBan(env, 'mac', mac);
  await clearFails(env, '', mac);
  return json(200, { ok: true });
}
