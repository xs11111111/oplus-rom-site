// POST /api/admin/list_bans —— 查看封禁名单（IP / 机器码）
import { json, readBody, getUser, verifyAdmin, migrateLegacy, listBans } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const all = await listBans(env);
  const ips = all.filter((b) => b.kind === 'ip').map((b) => ({ ip: b.value, reason: b.reason || '' }));
  const macs = all.filter((b) => b.kind === 'mac').map((b) => ({ machine: b.value, reason: b.reason || '' }));
  return json(200, { ok: true, ips, macs });
}
