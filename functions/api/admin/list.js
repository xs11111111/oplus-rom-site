import { json, readBody, getUser, listUsers, isAdminOf, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await getUser(env, body.admin_user);
  if (!isAdminOf({ [body.admin_user]: admin }, body.admin_user, body.admin_token)) {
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
    last_machine: u.last_machine || '',
    last_region: u.last_region || '',
    created: u.created,
    last_login: u.last_login,
    ban_reason: u.ban_reason || '',
  }));
  return json(200, { ok: true, users: out });
}
