import { json, readBody, getUser, listUsers, verifyAdmin, migrateLegacy, now } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const users = await listUsers(env);
  const out = Object.entries(users).map(([name, u]) => ({
    username: name,
    banned: !!u.banned,
    is_admin: !!u.is_admin,
    is_super: !!u.is_super,
    device: u.device || '',
    last_ip: u.last_ip || '',
    last_request_ip: u.last_request_ip || '',
    last_request_at: u.last_request_at || 0,
    last_machine: u.last_machine || '',
    last_region: u.last_region || '',
    // 在线状态：令牌有效且未过期（工具每 20 秒 verify 续期，退出后 24 小时内失效）
    is_online: !!(u.token && (u.token_expires || 0) > now()),
    created: u.created,
    last_login: u.last_login,
    ban_reason: u.ban_reason || '',
  }));
  return json(200, { ok: true, users: out });
}
