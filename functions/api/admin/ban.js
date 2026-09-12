import { json, readBody, getUser, putUser, verifyAdmin, now, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const name = String(body.username || '').trim();
  const u = await getUser(env, name);
  if (!u) return json(404, { ok: false, error: '账户不存在' });
  if (name === body.admin_user) return json(400, { ok: false, error: '不能封禁当前登录的管理员账户' });
  // 权限：不能封禁超级管理员；封禁其他管理员需超级管理员（防提权/破坏）
  if (u.is_super) return json(403, { ok: false, error: '不能封禁超级管理员' });
  if (u.is_admin && !admin.is_super) {
    return json(403, { ok: false, error: '仅超级管理员可封禁管理员' });
  }
  u.banned = true;
  u.ban_reason = String(body.reason || '管理员封禁');
  u.banned_at = now();
  try { await putUser(env, name, u); } catch (e) { return json(503, { ok: false, error: '服务器存储繁忙（KV 每日写入额度已满），请稍后再试' }); }
  return json(200, { ok: true });
}
