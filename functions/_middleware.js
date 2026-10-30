// API 安全中间件：
//   1) 自动封禁检查（请求次数超限的 IP 直接拒绝一切 API 访问）
//   2) 全站 API 总量限流（每个 IP 每小时上限，超限自动封禁）
//   3) 允许当前站点同源请求，跨域仅允许白名单；无 Origin 的工具客户端由接口鉴权
//   4) 记录最近请求 IP（后台查看 / 封禁）
import { autoBanGet, guardRate, doCall } from './api/_lib.js';

const ALLOWED_HOSTS = ['oplus-rom-site.pages.dev'];
const TOTAL_API_LIMIT = 600;     // 每 IP 每小时 API 请求上限（正常用户 < 200；超限即拒绝访问）
const AUDIT_EXCLUDE = ['/api/admin/'];   // 管理接口不计入配额，避免管理员被自己的风控挡住

function denyJson(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export async function onRequest(context) {
  const { request, next, env } = context;
  try {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const ip = request.headers.get('CF-Connecting-IP') || '';

      const isAdminPath = url.pathname.startsWith('/api/admin/');

      if (ip && !isAdminPath) {
        // 1) 已处于"拒绝访问"状态 → 直接拒绝（不进入业务逻辑）
        //    注意：管理接口豁免，否则管理员被封后无法进入后台解封自己
        const ab = await autoBanGet(env, ip);
        if (ab) {
          return denyJson(403, {
            ok: false,
            banned: true,
            error: '访问被拒绝：请求次数超过限制，请稍后再试',
            until: ab.until || 0,
          });
        }

        // 2) 全站 API 总量限流（管理接口豁免）→ 超限自动封禁
        const exempt = AUDIT_EXCLUDE.some((p) => url.pathname.startsWith(p));
        if (!exempt) {
          const okTotal = await guardRate(env, ip, 'api', TOTAL_API_LIMIT, 3600);
          if (!okTotal) {
            return denyJson(403, {
              ok: false,
              banned: true,
              error: '访问被拒绝：请求过于频繁，已临时限制访问',
            });
          }
        }
      }

      // 记录最近请求 IP（含未登录请求），后台可查看/封禁
      // 存 Durable Object：不再每次请求写 KV（KV 免费版每天仅 1000 次 put）
      try {
        const ip = request.headers.get('CF-Connecting-IP') || '';
        if (ip) {
          const id = env.SESSION.idFromName('global');
          const stub = env.SESSION.get(id);
          await stub.fetch('https://session/do?action=reqip_add', {
            method: 'POST',
            body: JSON.stringify({ ip }),
          });
        }
      } catch (e) { /* 记录失败不影响请求 */ }
      const origin = request.headers.get('Origin') || '';
      if (origin && origin !== url.origin) {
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
