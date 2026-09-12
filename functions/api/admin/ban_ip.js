// POST /api/admin/ban_ip —— 封禁指定 IP（7 天）
import { json, readBody, verifyAdmin, putBan } from '../_lib.js';

const BAN_TTL = 7 * 24 * 3600;

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) return json(403, { ok: false, error: '管理员验证失败' });
  const ip = String(body.ip || '').trim();
  if (!ip) return json(400, { ok: false, error: '缺少 IP' });
  if (!/^[\d\.\:\*a-fA-F]+$/.test(ip)) return json(400, { ok: false, error: 'IP 格式不正确' });
  await putBan(env, 'ip', ip, '管理员后台封禁 IP', BAN_TTL);
  return json(200, { ok: true, ip, expires_in: BAN_TTL });
}

export async function onRequestOptions() {
  return json(204, {});
}