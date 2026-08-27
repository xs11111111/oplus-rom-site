import { json, readBody, getUser, putUser, isAdminOf, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await getUser(env, body.admin_user);
  if (!isAdminOf({ [body.admin_user]: admin }, body.admin_user, body.admin_token)) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const name = String(body.username || '').trim();
  const u = await getUser(env, name);
  if (!u) return json(404, { ok: false, error: '账户不存在' });
  if (u.is_super) return json(403, { ok: false, error: '不能操作超级管理员' });
  if (u.is_admin && !admin.is_super) {
    return json(403, { ok: false, error: '仅超级管理员可解封管理员' });
  }
  u.banned = false;
  u.ban_reason = '';
  await putUser(env, name, u);
  return json(200, { ok: true });
}
