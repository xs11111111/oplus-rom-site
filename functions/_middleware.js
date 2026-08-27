// API 安全中间件：仅允许白名单来源的跨域请求；无 Origin（同源/工具客户端）放行。
// 防止其他站点 JS 调用本网站 API（CSRF / 盗用类攻击）。
const ALLOWED_HOSTS = ['oplus-rom-site.pages.dev'];

export async function onRequest(context) {
  const { request, next } = context;
  try {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const origin = request.headers.get('Origin') || '';
      if (origin) {
        let host = '';
        try { host = new URL(origin).host; } catch { /* 非法 Origin 视为跨域 */ }
        if (!host || !ALLOWED_HOSTS.some((h) => host === h || host.endsWith('.' + h))) {
          return new Response('Forbidden', { status: 403 });
        }
      }
    }
  } catch { /* 解析失败放行，由各接口鉴权兜底 */ }
  return next();
}
