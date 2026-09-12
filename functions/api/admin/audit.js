// POST /api/admin/audit —— 查看审计日志（最近 500 条）
import { json, readBody, verifyAdmin, clientIp, getBan, doCall, auditLog } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const ip = clientIp(request);
  const ban = await getBan(env, ip, '');
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) return json(403, { ok: false, error: '管理员验证失败' });
  const r = await doCall(env, 'audit_list', {});
  const list = (r && r.list) || [];
  await auditLog(env, 'admin_view', String(body.admin_user || ''), ip, '查看审计日志');
  return json(200, { ok: true, list });
}

export async function onRequestOptions() {
  return json(204, {});
}
