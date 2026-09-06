// Cloudflare Pages Function：ColorOS16 链接重定向（带 userid 头，返回最终签名链接）
// SSRF 防护：仅允许 OPPO/一加/真我 官方 CDN 主机名（解析 URL 后按 hostname 白名单校验）
function isAllowedC16Url(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;   // 禁止 userinfo 绕过（host@attacker）
  const host = u.hostname.toLowerCase();
  // 精确白名单
  const exact = new Set([
    'component-ota-cn.allawntech.com',
    'component-ota-cn.allawnfs.com',
    'component-ota.allawntech.com',
    'component-ota.coloros.com',
    'component-ota-gray.coloros.com',
  ]);
  if (exact.has(host)) return true;
  // OPPO 官方 CDN：gauss-* / component-ota-* 必须落在官方域名后缀下
  if (/^(?:gauss|component-ota)[a-z0-9-]*\.(?:allawnfs|allawnofs|allawnos|allawntech)\.com$/i.test(host)) return true;
  return false;
}

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => ({}));
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!isAllowedC16Url(url)) {
      return Response.json({ ok: false, error: "不支持的链接" }, { status: 400 });
    }
    const resp = await fetch(url, {
      method: "HEAD",
      headers: { userid: "oplus-ota|" },
      redirect: "manual",
    });
    const status = resp.status;
    const location = resp.headers.get("location") || "";
    if (status === 302 && location) {
      return Response.json({ ok: true, status, location });
    }
    if (status === 200) {
      return Response.json({ ok: true, status, location: url });
    }
    return Response.json({ ok: false, status, error: "未返回重定向链接" });
  } catch (e) {
    return Response.json(
      { ok: false, error: String((e && e.message) || e) },
      { status: 500 }
    );
  }
}
