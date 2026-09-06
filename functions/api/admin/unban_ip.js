// POST /api/admin/unban_ip —— 解封 IP
import { json, readBody, getUser, verifyAdmin, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const ip = String(body.ip || '').trim();
  if (!ip) return json(400, { ok: false, error: '缺少 IP' });
  try { await env.USERS_KV.delete('ban:ip:' + ip); } catch (e) { return json(503, { ok: false, error: '服务器存储繁忙（KV 每日写入额度已满），请稍后再试' }); }
  await env.USERS_KV.delete('fail:ip:' + ip);
  return json(200, { ok: true });
}
