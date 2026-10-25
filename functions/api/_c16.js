// ColorOS 16 原始 OTA 链接校验与签名。
// 仅允许官方 HTTPS 主机，防止服务端 fetch 被利用为 SSRF 代理。

export function isAllowedC16Url(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;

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

export async function signC16Url(raw) {
  const url = String(raw || '').trim();
  if (!isAllowedC16Url(url)) {
    return { ok: false, error: '不支持的 ColorOS 16 链接' };
  }

  try {
    const resp = await fetch(url, {
      method: 'HEAD',
      headers: { userid: 'oplus-ota|' },
      redirect: 'manual',
    });
    const location = String(resp.headers.get('location') || '').trim();
    if (resp.status === 302 && location) {
      if (!isAllowedC16Url(location)) {
        return { ok: false, error: '签名服务返回了非官方地址' };
      }
      return { ok: true, location };
    }
    if (resp.status === 200) return { ok: true, location: url };
    return { ok: false, error: '未获取到签名链接，请稍后重试' };
  } catch {
    return { ok: false, error: '获取签名链接失败，请稍后重试' };
  }
}
