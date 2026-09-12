// POST /api/admin/list_ips —— 最近请求 IP 全量记录（含未登录请求）
// 数据存 Durable Object（reqip_list）；旧 KV 键 req_ips_v1 作为回退兼容
import { json, readBody, verifyAdmin } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) return json(403, { ok: false, error: '管理员验证失败' });

  let list = null;
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=reqip_list', { method: 'POST', body: '{}' });
    const data = await resp.json();
    if (data && Array.isArray(data.list)) list = data.list;
  } catch (e) { /* 回退 KV */ }

  if (!list) {
    const raw = await env.USERS_KV.get('req_ips_v1');
    try { list = JSON.parse(raw || '[]'); } catch (e) { list = []; }
  }
  return json(200, { ok: true, ips: list });
}

export async function onRequestOptions() {
  return json(204, {});
}
