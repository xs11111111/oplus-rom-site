import { json, readBody, getUser, putUser, hashPassword, verifyPassword, makeToken, now, migrateLegacy, clientIp, getBan, registerFail, clearFails } from './_lib.js';

const TTL = 7 * 24 * 3600 * 1000;

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const name = String(body.username || '').trim();
  const pwd = String(body.password || '');
  const machine = String(body.machine || '').trim();
  const ip = clientIp(request);
  // 防火墙：IP / 机器码被封禁直接拒绝（工具和后台都无法使用）
  const ban = await getBan(env, ip, machine);
  if (ban) {
    return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });
  }
  if (!name || !pwd) return json(400, { ok: false, error: '缺少账户或密码' });

  await migrateLegacy(env);

  // 首次启动：创建管理员（读取环境变量 ADMIN_USER / ADMIN_PASS）
  const admin = await getUser(env, env.ADMIN_USER || 'admin');
  if (!admin) {
    const adminUser = env.ADMIN_USER || 'admin';
    const adminPass = env.ADMIN_PASS || 'admin123';
    if (name === adminUser && pwd === adminPass) {
      const { salt, hash } = await hashPassword(pwd);
      const token = makeToken();
      await putUser(env, adminUser, {
        salt, hash, banned: false, is_admin: true,
        token, token_expires: now() + TTL, created: now(), last_login: now(),
      });
      return json(200, { ok: true, token, username: adminUser, is_admin: true, expires: now() + TTL });
    }
    return json(401, { ok: false, error: '用户库为空，请使用管理员初始账户登录' });
  }

  const u = await getUser(env, name);
  if (!u || !(await verifyPassword(pwd, u.salt, u.hash))) {
    // 失败计数：超过 5 次封禁 IP + 机器码
    const created = await registerFail(env, ip, machine);
    if (created.length > 0) {
      return json(403, { ok: false, banned: true, error: '错误次数过多，设备/网络已被禁止' });
    }
    return json(401, { ok: false, error: '用户名或密码错误' });
  }
  if (u.banned) return json(403, { ok: false, error: '账户已被封禁' });

  await clearFails(env, ip, machine);
  const token = makeToken();
  u.token = token;
  u.token_expires = now() + TTL;
  u.last_login = now();
  await putUser(env, name, u);
  // Durable Object 强一致会话：新设备登录立即踢掉旧设备
  let kickedOld = false;
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=login', {
      method: 'POST',
      body: JSON.stringify({ username: name, token, device: machine }),
    });
    const data = await resp.json();
    kickedOld = data.kickedOld === true;
  } catch (e) { /* DO 不可用时退化为不踢（登录仍成功） */ }
  return json(200, { ok: true, token, username: name, is_admin: !!u.is_admin, expires: u.token_expires, kicked_old: kickedOld });
}

export async function onRequestOptions() {
  return json(204, {});
}
