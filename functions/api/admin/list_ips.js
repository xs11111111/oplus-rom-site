// POST /api/admin/list_ips —— 最近请求 IP 全量记录（含未登录请求）
import { json, readBody, verifyAdmin } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) return json(403, { ok: false, error: '管理员验证失败' });
  const raw = await env.USERS_KV.get('req_ips_v1');
  let list = [];
  try { list = JSON.parse(raw || '[]'); } catch (e) { /* 忽略损坏 */ }
  return json(200, { ok: true, ips: list });
}

export async function onRequestOptions() {
  return json(204, {});
}