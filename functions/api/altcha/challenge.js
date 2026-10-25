// GET /api/altcha/challenge —— 下发 ALTCHA 挑战
// 服务端强化：
//   ① 挑战登记在 Durable Object（绑定来源 + 短时效 + 一次性）
//   ② 动态难度：同一来源近期请求越多，难度越高（抬高脚本成本）
import { json, clientIp, doCall, sha256Hex } from '../_lib.js';
import { createChallenge } from '../_altcha.js';

const BASE_MAX = 50000;      // 默认难度
const MID_MAX = 150000;      // 中等（近期 > 20 次）
const HIGH_MAX = 300000;     // 较高（近期 > 60 次）

export async function onRequestGet({ request, env }) {
  const ip = clientIp(request);
  const ipHash = ip ? await sha256Hex(ip + '|xsroot-altcha') : '';

  // 统计该来源近期签发次数 → 动态难度
  let count = 1;
  try {
    const r = await doCall(env, 'rate', { key: 'altcha_ch:' + (ipHash || ip), limit: 1000000, windowSec: 3600 });
    count = (r && r.count) || 1;
  } catch (e) { /* 计数失败用默认难度 */ }
  const maxNumber = count > 60 ? HIGH_MAX : count > 20 ? MID_MAX : BASE_MAX;

  // 3 分钟有效
  let ch;
  try {
    ch = await createChallenge(env, maxNumber, 3 * 60 * 1000);
  } catch (e) {
    console.error('ALTCHA challenge unavailable:', String((e && e.message) || e));
    return json(503, { ok: false, error: '验证服务配置错误，请联系管理员' });
  }
  // 登记：仅服务端知道这份挑战是否被合法签发过
  const reg = await doCall(env, 'altcha_issue', { salt: ch.salt, ip: ipHash, exp: ch.expires });
  if (!reg || reg.ok !== true) {
    return json(503, { ok: false, error: '验证服务暂时不可用，请稍后重试' });
  }
  return json(200, ch);
}

export async function onRequestOptions() {
  return json(204, {});
}
