import { json, doCall } from '../_lib.js';
import { capSecret, capIdentity, sameOrigin } from '../_cap.js';
import { generateChallenge } from '../_cap_core.js';

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return json(403, { error: '请求来源无效' });
  const ip = await capIdentity(request);
  const rate = await doCall(env, 'rate', { key: 'cap:issue:' + ip, limit: 120, windowSec: 3600 });
  if (!rate || rate.ok !== true) return json(429, { error: '验证请求过多，请稍后重试' });
  try {
    const challenge = await generateChallenge(capSecret(env), {
      scope: 'download:' + ip, expiresMs: 180000,
      challengeCount: rate.count > 60 ? 50 : 20,
      challengeDifficulty: rate.count > 60 ? 4 : 3,
    });
    return json(200, challenge);
  } catch {
    return json(503, { error: '验证服务暂时不可用，请稍后重试' });
  }
}
