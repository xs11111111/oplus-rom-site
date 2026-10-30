import { json, doCall } from '../_lib.js';
import { capSecret, capIdentity, sameOrigin } from '../_cap.js';
import { validateChallenge } from '../_cap_core.js';

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return json(403, { success: false, error: '请求来源无效' });
  const raw = await request.text();
  if (raw.length > 16384) return json(413, { success: false, error: '验证数据过大' });
  let body;
  try { body = JSON.parse(raw); } catch { return json(400, { success: false, error: '验证数据格式错误' }); }
  if (!body || typeof body.token !== 'string' || body.token.length > 4096 || !Array.isArray(body.solutions) || body.solutions.length > 50 || body.solutions.some(n => !Number.isSafeInteger(n) || n < 0)) {
    return json(400, { success: false, error: '验证数据无效' });
  }
  const ip = await capIdentity(request);
  const rate = await doCall(env, 'rate', { key: 'cap:redeem:' + ip, limit: 240, windowSec: 3600 });
  if (!rate || rate.ok !== true) return json(429, { success: false, error: '验证请求过多' });
  try {
    const result = await validateChallenge(capSecret(env), body, {
      scope: 'download:' + ip, tokenTtlMs: 180000,
      consumeNonce: async (nonce, ttl) => {
        const claim = await doCall(env, 'cap_nonce', { key: nonce, exp: Date.now() + Math.min(ttl, 180000) });
        return claim && claim.ok === true;
      },
    });
    if (!result.success) return json(403, { success: false, error: '验证无效或已过期，请重试' });
    const stored = await doCall(env, 'cap_issue', { key: result.tokenKey, ip, exp: result.expires });
    if (!stored || stored.ok !== true) return json(503, { success: false, error: '验证服务暂时不可用' });
    return json(200, { success: true, token: result.token, expires: result.expires });
  } catch {
    return json(503, { success: false, error: '验证服务暂时不可用，请重试' });
  }
}
