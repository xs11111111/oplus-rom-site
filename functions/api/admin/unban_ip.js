// POST /api/admin/unban_ip —— 解封 IP
import { json, readBody, getUser, verifyAdmin, migrateLegacy, removeBan, clearFails } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const ip = String(body.ip || '').trim();
  if (!ip) return json(400, { ok: false, error: '缺少 IP' });
  await removeBan(env, 'ip', ip);
  await clearFails(env, ip, '');
  return json(200, { ok: true });
}
