import { json, readBody, getUser, putUser, hashPassword, verifyAdmin, now, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const name = String(body.username || '').trim();
  const pwd = String(body.password || '');
  if (!name || !pwd) {
    return json(400, { ok: false, error: '用户名和密码不能为空' });
  }
  if (await getUser(env, name)) return json(409, { ok: false, error: '账户已存在' });
  // 权限：仅超级管理员可创建管理员账户；普通管理员创建的账户强制为普通用户（防提权）
  const wantAdmin = !!body.is_admin;
  if (wantAdmin && !admin.is_super) {
    return json(403, { ok: false, error: '仅超级管理员可创建管理员账户' });
  }
  const { salt, hash } = await hashPassword(pwd);
  try { await putUser(env, name, {
    salt, hash, banned: false,
    is_admin: admin.is_super ? wantAdmin : false,
    created: now(),
  }); } catch (e) { return json(503, { ok: false, error: '服务器存储繁忙（KV 每日写入额度已满），请稍后再试' }); }
  return json(200, { ok: true, is_admin: admin.is_super ? wantAdmin : false });
}
