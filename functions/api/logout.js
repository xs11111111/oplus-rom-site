// POST /api/logout —— 退出登录：立即作废当前令牌
// 同时清理会话服务（DO）与用户 KV 中的令牌，关闭程序后令牌不可再使用。
import { json, readBody, getUser, putUser, clientIp, getBan, hashToken } from './_lib.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const token = String(body.token || '');
  const username = String(body.username || '').trim();
  const machine = String(body.machine || '').trim();
  const ip = clientIp(request);
  const ban = await getBan(env, ip, machine);
  if (ban) return json(403, { ok: false, banned: true, error: '设备或网络已被禁止' });

  if (!token) return json(400, { ok: false, error: '缺少登录令牌' });

  // 先验证令牌并由服务端解析账号，禁止调用者用任意 username 注销他人。
  let verifiedName = '';
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const verifyResponse = await stub.fetch('https://session/do?action=verify', {
      method: 'POST',
      body: JSON.stringify({ token, device: machine }),
    });
    const verified = await verifyResponse.json();
    if (verified.valid !== true || verified.kicked === true || !verified.username) {
      return json(401, { ok: false, error: '登录令牌无效或已过期' });
    }
    verifiedName = String(verified.username);
    if (username && username !== verifiedName) {
      return json(403, { ok: false, error: '账号与登录令牌不匹配' });
    }
    const logoutResponse = await stub.fetch('https://session/do?action=logout', {
      method: 'POST',
      body: JSON.stringify({ username: verifiedName, token, device: machine }),
    });
    if (!logoutResponse.ok) throw new Error('会话注销失败');
  } catch (e) {
    return json(503, { ok: false, error: '会话服务暂时不可用，请稍后重试' });
  }

  // 仅当数据库记录确实属于当前令牌时才清理，避免多设备账号互相覆盖。
  if (verifiedName) {
    const u = await getUser(env, verifiedName);
    if (u) {
      const tokenHash = await hashToken(token);
      if (u.token === token || u.token === tokenHash) {
        delete u.token;
        delete u.token_expires;
        try { await putUser(env, verifiedName, u); } catch (e) { /* DO 已完成注销，数据库清理失败不恢复令牌 */ }
      }
    }
  }
  return json(200, { ok: true });
}

export async function onRequestOptions() {
  return json(204, {});
}
