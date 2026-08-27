// 联想 ROM 链接重定向：联想接口返回的是 http 链接，跟随 301 得到 https 最终直链（返回给前端复制/打开）。
const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

export async function onRequestPost(context) {
  try {
    const body = await context.request.json().catch(() => ({}));
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!/^https?:\/\/(zsk-cdn\.lenovows\.com|ptstpd\.lenovo\.com\.cn|.*lenovo.*)/i.test(url)) {
      return Response.json({ ok: false, error: "不支持的链接" }, { status: 400, headers: HEADERS });
    }
    const resp = await fetch(url, { method: "HEAD", redirect: "manual" });
    const status = resp.status;
    const location = resp.headers.get("location") || "";
    if (status === 301 || status === 302 || status === 307 || status === 308) {
      return Response.json({ ok: true, status, location }, { status: 200, headers: HEADERS });
    }
    if (status === 200) {
      return Response.json({ ok: true, status, location: url }, { status: 200, headers: HEADERS });
    }
    return Response.json({ ok: false, status, error: "未返回重定向链接" }, { status: 200, headers: HEADERS });
  } catch (e) {
    return Response.json({ ok: false, error: String((e && e.message) || e) }, { status: 500, headers: HEADERS });
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: HEADERS });
}
