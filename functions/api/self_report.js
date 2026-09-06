import { json, readBody, listUsers, findUserByToken, getUser, putUser, now, migrateLegacy } from './_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  await migrateLegacy(env);
  const token = String(body.token || '').trim();
  const machine = String(body.machine || '').trim();
  const name = await findUserByToken(env, token);
  if (!name) return json(401, { ok: false, error: '令牌无效' });
  const u = await getUser(env, name);
  if (!u) return json(401, { ok: false, error: '账户不存在' });
  // 强一致会话校验：自报必须来自令牌所属设备的当前会话，防止拿到 token 后异地封禁他人
  if (machine) {
    try {
      const id = env.SESSION.idFromName('global');
      const stub = env.SESSION.get(id);
      const resp = await stub.fetch('https://session/do?action=verify', {
        method: 'POST',
        body: JSON.stringify({ token, device: machine }),
      });
      const data = await resp.json();
      if (data.valid !== true) return json(401, { ok: false, error: '会话无效' });
    } catch (e) {
      return json(401, { ok: false, error: '会话校验失败' });
    }
  }
  u.banned = true;
  u.ban_reason = '检测到逆向工具（客户端自报）';
  u.banned_at = now();
  await putUser(env, name, u);
  return json(200, { ok: true });
}
