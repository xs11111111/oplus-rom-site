// POST /api/admin/autobans —— 查看 / 解除「自动封禁」（请求次数超限的来源）
// body: { admin_user, admin_token, action?: "list"|"clear", ip? }
import { json, readBody, verifyAdmin, clientIp, getBan, doCall, auditLog } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const ip = clientIp(request);
  const ban = await getBan(env, ip, '');
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) return json(403, { ok: false, error: '管理员验证失败' });

  const action = String(body.action || 'list').toLowerCase();
  if (action === 'clear') {
    const target = String(body.ip || '').trim();
    if (!target) return json(400, { ok: false, error: '缺少 IP' });
    await doCall(env, 'autoban_clear', { ip: target });
    await auditLog(env, 'autoban_clear', String(body.admin_user || ''), ip, '解除自动封禁: ' + target);
    return json(200, { ok: true, cleared: target });
  }
  const r = await doCall(env, 'autoban_list', {});
  return json(200, { ok: true, list: (r && r.list) || [] });
}

export async function onRequestOptions() {
  return json(204, {});
}
