import { json, readBody, getUser, putUser, verifyAdmin, migrateLegacy } from '../_lib.js';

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
  if (u.is_super) return json(403, { ok: false, error: '不能操作超级管理员' });
  if (u.is_admin && !admin.is_super) {
    return json(403, { ok: false, error: '仅超级管理员可解封管理员' });
  }
  u.banned = false;
  u.ban_reason = '';
  try { await putUser(env, name, u); } catch (e) { return json(503, { ok: false, error: '服务器存储繁忙（KV 每日写入额度已满），请稍后再试' }); }
  return json(200, { ok: true });
}
