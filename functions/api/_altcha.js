// ALTCHA（开源 PoW 人机验证）服务端实现 —— Cloudflare Workers WebCrypto 版
// 协议：challenge = sha256(salt + number)，signature = hmac_sha256(key, challenge)
// 客户端暴力搜索 number 使 sha256(salt+number) === challenge（平均 maxnumber/2 次计算）
// 服务端只做一次哈希 + 一次 HMAC 校验，成本极低

function hmacKey(env) {
  // 优先使用独立密钥；部署迁移期可复用现有的服务端数据库/API 密钥，绝不使用公开常量。
  const key = String((env && (env.ALTCHA_HMAC_KEY || env.DB_ENC_KEY || env.PUB_API_KEY)) || '').trim();
  if (key.length < 32) {
    throw new Error('ALTCHA_HMAC_KEY（或服务端备用密钥）未配置或长度不足 32 字符');
  }
  return key;
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return toHex(b);
}
export async function sha256Hex(str) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return toHex(d);
}
export async function hmacHex(key, str) {
  const k = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(str));
  return toHex(s);
}

/// 生成 challenge（maxNumber 越大客户端解题越慢）
export async function createChallenge(env, maxNumber = 50000, ttlMs = 5 * 60 * 1000) {
  const key = hmacKey(env);
  const salt = randomHex(16);
  const number = Math.floor(Math.random() * maxNumber);
  const challenge = await sha256Hex(salt + number);
  const signature = await hmacHex(key, challenge);
  return {
    algorithm: 'SHA-256',
    challenge,
    salt,
    maxnumber: maxNumber,
    signature,
    expires: Date.now() + ttlMs,
  };
}

/// 校验客户端提交的 payload（base64 编码的 JSON）
export async function verifySolution(env, payloadB64) {
  try {
    if (!payloadB64) return { ok: false, error: '缺少验证数据' };
    const bin = atob(String(payloadB64));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const p = JSON.parse(new TextDecoder().decode(bytes));
    const key = hmacKey(env);
    if (String(p.algorithm || 'SHA-256').toUpperCase() !== 'SHA-256') {
      return { ok: false, error: '算法不支持' };
    }
    const expectSig = await hmacHex(key, String(p.challenge || ''));
    if (expectSig !== String(p.signature || '')) return { ok: false, error: '签名无效' };
    if (p.expires && Date.now() > Number(p.expires)) return { ok: false, error: '验证已过期，请重新验证' };
    const calc = await sha256Hex(String(p.salt || '') + String(p.number));
    if (calc !== String(p.challenge || '')) return { ok: false, error: '解答错误' };
    return { ok: true, challenge: String(p.challenge || ''), salt: String(p.salt || '') };
  } catch (e) {
    if (String((e && e.message) || e).includes('ALTCHA_HMAC_KEY')) {
      return { ok: false, error: '验证服务配置错误' };
    }
    return { ok: false, error: '验证数据解析失败' };
  }
}
