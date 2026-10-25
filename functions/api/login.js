import { json, readBody, getUser, putUser, hashPassword, verifyPassword, makeToken, now, migrateLegacy, clientIp, getBan, registerFail, clearFails, accountLocked, registerAccFail, clearAccFail, auditLog, hashToken } from './_lib.js';

const TTL = 8 * 3600 * 1000;   // 登录令牌固定有效 8 小时，退出或改密后立即失效

/// 仅使用 Cloudflare 已提供的请求地理信息，不把访客 IP 发给第三方服务。
function ipRegion(request) {
  const cf = request.cf || {};
  const parts = [cf.country || request.headers.get('CF-IPCountry'), cf.region, cf.city]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  return parts.join(' ');
}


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
  // 账号维度锁定（与 IP 解耦）——换 IP 也不能继续爆破同一账号
  const locked = await accountLocked(env, name);
  if (locked) {
    await auditLog(env, 'login_locked', name, ip, `账号锁定中，剩余 ${Math.ceil((locked.until - Date.now()) / 60000)} 分钟`);
    return json(401, { ok: false, error: '用户名或密码错误' });   // 统一文案，不泄露锁定状态
  }

  const u = await getUser(env, name);
  if (!u || !(await verifyPassword(pwd, u.salt, u.hash))) {
    // 账号维度 + IP/机器码维度 双计数
    await registerAccFail(env, name);
    const created = await registerFail(env, ip, machine);
    await auditLog(env, 'login_fail', name, ip, created.length ? 'IP/机器码达到封禁阈值' : '密码或账号错误');
    if (created.length > 0) {
      return json(403, { ok: false, banned: true, error: '错误次数过多，设备/网络已被禁止' });
    }
    return json(401, { ok: false, error: '用户名或密码错误' });
  }
  if (u.banned) {
    await auditLog(env, 'login_banned', name, ip, '账户已被封禁');
    return json(403, { ok: false, error: '账户已被封禁' });
  }

  await clearFails(env, ip, machine);
  await clearAccFail(env, name);
  const token = makeToken();
  // 数据库只存令牌哈希（泄露也无法直接使用）；明文令牌仅返回给客户端
  u.token = await hashToken(token);
  u.token_expires = now() + TTL;
  u.last_login = now();
  // 记录登录来源：IP / 机器码 / 地区（地区通过 IP 反查）
  u.last_ip = ip;
  u.last_machine = machine;
  u.last_region = ipRegion(request);
  u.last_request_ip = ip;
  u.last_request_at = now();
  try {
    await putUser(env, name, u);
  } catch (e) { /* KV 写入受限时忽略（登录会话已存入 Durable Object） */ }
  // Durable Object 会话：普通账号新设备登录踢旧设备；测试账号（is_test）多设备可同时在线
  let kickedOld = false;
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=login', {
      method: 'POST',
      body: JSON.stringify({ username: name, token, device: machine, multiDevice: !!u.is_test, expires: u.token_expires }),
    });
    const data = await resp.json();
    if (!resp.ok || data.ok !== true) throw new Error('会话服务拒绝登录');
    kickedOld = data.kickedOld === true;
  } catch (e) {
    await auditLog(env, 'login_session_fail', name, ip, '会话服务不可用');
    return json(503, { ok: false, error: '会话服务暂时不可用，请稍后重试' });
  }
  await auditLog(env, 'login_ok', name, ip, '登录成功');
  return json(200, { ok: true, token, username: name, is_admin: !!u.is_admin, is_super: !!u.is_super, expires: u.token_expires, kicked_old: kickedOld });
}

export async function onRequestOptions() {
  return json(204, {});
}
