// GET /api/version —— 客户端（含未登录的启动检查）查询最新版本号
// 安全处理：不再无限制暴露；同一来源每小时最多查询 20 次，超限自动封禁
import { json, clientIp, guardRate } from './_lib.js';

export async function onRequestGet({ request, env }) {
  const ip = clientIp(request);
  if (ip && !(await guardRate(env, ip, 'version', 20, 3600))) {
    return json(403, { ok: false, banned: true, error: '访问被拒绝：请求过于频繁' });
  }
  let version = '1.0.0';
  try { version = (await env.USERS_KV.get('xsroot_version')) || version; } catch (e) { }
  return json(200, { ok: true, version });
}

export async function onRequestOptions() {
  return json(204, {});
}
