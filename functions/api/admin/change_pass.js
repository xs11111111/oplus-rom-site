// POST /api/admin/change_pass —— 管理员修改任意用户密码（改后旧令牌立即失效）
// body: {"admin_user":"...", "admin_token":"...", "username":"...", "new_password":"..."}
import { json, readBody, getUser, putUser, hashPassword, verifyAdmin, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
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
  // 先撤销所有 Durable Object 会话；即使后续数据库写入繁忙，旧令牌也不能继续使用。
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const response = await stub.fetch('https://session/do?action=clear', {
      method: 'POST',
      body: JSON.stringify({ username: name }),
    });
    if (!response.ok) throw new Error('会话清理失败');
  } catch (e) {
    return json(503, { ok: false, error: '会话服务暂时不可用，密码未修改' });
  }
  try { await putUser(env, name, u); } catch (e) { return json(503, { ok: false, error: '服务器存储繁忙（KV 每日写入额度已满），请稍后再试' }); }
  return json(200, { ok: true });
}
