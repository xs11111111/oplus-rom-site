// POST /api/admin/delete —— 管理员删除账户（不能删除自己）
import { json, readBody, getUser, verifyAdmin, migrateLegacy } from '../_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) {
    return json(403, { ok: false, error: '管理员验证失败' });
  }
  const name = String(body.username || '').trim();
  if (name === body.admin_user) return json(400, { ok: false, error: '不能删除当前登录的管理员账户' });
  const target = await getUser(env, name);
  if (!target) return json(404, { ok: false, error: '账户不存在' });
  // 权限：不能删除超级管理员；删除管理员需超级管理员（防提权/破坏）
  if (target.is_super) return json(403, { ok: false, error: '不能删除超级管理员' });
  if (target.is_admin && !admin.is_super) {
    return json(403, { ok: false, error: '仅超级管理员可删除管理员' });
  }
  try { await env.USERS_KV.delete('u:' + encodeURIComponent(name)); } catch (e) { return json(503, { ok: false, error: '服务器存储繁忙（KV 每日写入额度已满），请稍后再试' }); }
  // 清除其会话（Durable Object）
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    await stub.fetch('https://session/do?action=clear', {
      method: 'POST',
      body: JSON.stringify({ username: name }),
    });
  } catch (e) { /* 会话清理失败不影响删除 */ }
  return json(200, { ok: true });
}
