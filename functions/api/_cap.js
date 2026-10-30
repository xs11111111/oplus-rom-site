import { sha256Hex, clientIp, doCall } from './_lib.js';

export function capSecret(env) {
  const secret = String(env.CAP_SECRET || env.ALTCHA_HMAC_KEY || env.DB_ENC_KEY || '').trim();
  if (secret.length < 32) throw new Error('CAP secret unavailable');
  return secret;
}

export async function capIdentity(request) {
  return sha256Hex(clientIp(request) + '|xsroot-cap-v1');
}

export function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

export async function consumeCapToken(env, token, request) {
  if (!/^[a-f0-9]{16}:[a-f0-9]{30}$/.test(token)) return { ok: false, error: '请重新完成快速验证' };
  const [id, secret] = token.split(':');
  return doCall(env, 'cap_consume', {
    key: id + ':' + await sha256Hex(secret), ip: await capIdentity(request),
  });
}
