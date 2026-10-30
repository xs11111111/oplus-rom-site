// ColorOS 16/17 downloadCheck 原始链接在服务端以同样的 HEAD 请求解析。
// 仅允许官方 HTTPS 主机，防止服务端 fetch 被利用为 SSRF 代理。

export function isAllowedC16Url(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;

  const host = u.hostname.toLowerCase();
  const exact = new Set([
    'component-ota-cn.allawntech.com',
    'component-ota-cn.allawnfs.com',
    'component-ota.allawntech.com',
    'component-ota.coloros.com',
    'component-ota-gray.coloros.com',
  ]);
  if (exact.has(host)) return true;
  return /^(?:gauss|component-ota)[a-z0-9-]*\.(?:allawnfs|allawnofs|allawnos|allawntech)\.com$/i.test(host);
}

export function isDownloadCheck(raw) {
  try { return /\/downloadCheck\/?$/i.test(decodeURIComponent(new URL(raw).pathname)); }
  catch { return false; }
}

export function createLinkResolver({ fetchFn = (...args) => fetch(...args), timeoutMs = 5000, now = Date.now } = {}) {
  const completed = new Map();
  const pending = new Map();
  async function resolve(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let current = url;
      for (let hop = 0; hop < 4; hop++) {
        const response = await fetchFn(current, {
          method: 'HEAD', headers: { userid: 'oplus-ota|' },
          redirect: 'manual', signal: controller.signal,
        });
        if (![301, 302, 303, 307, 308].includes(response.status)) {
          return { ok: false, error: '未获取到最终链接，请重新获取' };
        }
        const location = response.headers.get('location');
        if (!location) return { ok: false, error: '签名服务未返回下载地址' };
        const target = new URL(location, current).href;
        if (!isAllowedC16Url(target)) return { ok: false, error: '签名服务返回了非官方地址' };
        if (!isDownloadCheck(target)) {
          // A signed package URL is the Location curl --head returns. Do not
          // download the package or HEAD an already usable direct link again.
          if (!/\.(?:zip|ozip)(?:[?#]|$)/i.test(target)) {
            return { ok: false, error: '签名服务未返回固件包地址' };
          }
          const expiry = Number(new URL(target).searchParams.get('Expires')) * 1000;
          if (expiry > 0 && expiry <= now() + 1000) return { ok: false, error: '签名链接已过期，请重新获取' };
          const validUntil = Math.min(now() + 30000, expiry > 0 ? expiry - 30000 : Infinity);
          if (validUntil > now()) {
            completed.set(url, { location: target, until: validUntil });
            while (completed.size > 128) completed.delete(completed.keys().next().value);
          }
          return { ok: true, location: target };
        }
        current = target;
      }
      return { ok: false, error: '签名跳转次数过多，请重新获取' };
    } catch {
      return { ok: false, error: '获取链接超时或失败，请重新获取' };
    } finally { clearTimeout(timer); }
  }
  return async function resolveDownloadUrl(raw) {
    const url = String(raw || '').trim();
    if (!isDownloadCheck(url)) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return { ok: true, location: url };
      } catch { }
      return { ok: false, error: '下载地址无效' };
    }
    if (!isAllowedC16Url(url)) return { ok: false, error: '不支持的固件签名地址' };
    const cached = completed.get(url);
    if (cached && cached.until > now()) return { ok: true, location: cached.location };
    if (!pending.has(url)) pending.set(url, resolve(url).finally(() => pending.delete(url)));
    return pending.get(url);
  };
}

export const signC16Url = createLinkResolver();
