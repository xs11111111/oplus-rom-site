// POST /api/altcha/verify —— 校验 ALTCHA payload（widget 自动调用）
// 服务端强化：除密码学校验外，还要求该挑战是本站签发的、未过期、来源一致
import { json, readBody, clientIp, doCall, sha256Hex } from '../_lib.js';
import { verifySolution } from '../_altcha.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const payload = String(body.altcha || body.payload || '').trim();
  const r = await verifySolution(env, payload);
  if (!r.ok) return json(403, { ok: false, verified: false, error: r.error });

  // 服务端状态校验（不消费，消费在业务接口做）
  const ip = clientIp(request);
  const ipHash = ip ? await sha256Hex(ip + '|xsroot-altcha') : '';
  const chk = await doCall(env, 'altcha_check', { salt: r.salt, ip: ipHash, consume: false });
  if (!chk || chk.ok !== true) {
    return json(403, { ok: false, verified: false, error: (chk && chk.error) || '验证无效，请重新验证' });
  }
  return json(200, { ok: true, verified: true, payload: payload });
}

export async function onRequestOptions() {
  return json(204, {});
}
