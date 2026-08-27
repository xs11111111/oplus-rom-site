// POST /api/admin/change_pass —— 管理员修改任意用户密码（改后旧令牌立即失效）
// body: {"admin_user":"...", "admin_token":"...", "username":"...", "new_password":"..."}
import { json, readBody, getUser, putUser, hashPassword, isAdminOf, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await getUser(env, body.admin_user);
  if (!isAdminOf({ [body.admin_user]: admin }, body.admin_user, body.admin_token)) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const name = String(body.username || '').trim();
  const pwd = String(body.new_password || body.password || '');
  const u = await getUser(env, name);
  if (!u) return json(404, { ok: false, error: '账户不存在' });
  if (!pwd) return json(400, { ok: false, error: '新密码不能为空' });
  // 权限：改自己密码允许；改其他管理员/超管密码需超级管理员（防提权）
  const isSelf = name === body.admin_user;
  if (u.is_super && !isSelf) return json(403, { ok: false, error: '不能修改超级管理员的密码' });
  if (u.is_admin && !admin.is_super && !isSelf) {
    return json(403, { ok: false, error: '仅超级管理员可修改其他管理员密码' });
  }

  const { salt, hash } = await hashPassword(pwd);
  u.salt = salt;
  u.hash = hash;
  // 强制旧令牌失效，必须重新登录
  u.token = '';
  u.token_expires = 0;
  u.pass_changed_at = Date.now();
  await putUser(env, name, u);
  return json(200, { ok: true });
}
