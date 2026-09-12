// Cloudflare Pages Function：ColorOS16 链接重定向（带 userid 头，返回最终签名链接）
// SSRF 防护：仅允许 OPPO/一加/真我 官方 CDN 主机名（解析 URL 后按 hostname 白名单校验）
// 滥用防护：IP 维度限流（1 小时 60 次）+ 封禁检查
import { clientIp, getBan } from './_lib.js';

const RATE_IP_LIMIT = 60;

async function checkRate(env, key, limit) {
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=rate', {
      method: 'POST',
      body: JSON.stringify({ key: 'c16:' + key, limit, windowSec: 3600 }),
    });
    const data = await resp.json();
    return data.ok === true;
  } catch (e) {
    return true;   // DO 不可用时放行，避免误伤
  }
}

function isAllowedC16Url(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;   // 禁止 userinfo 绕过（host@attacker）
  const host = u.hostname.toLowerCase();
  const exact = new Set([
    'component-ota-cn.allawntech.com',
    'component-ota-cn.allawnfs.com',
    'component-ota.allawntech.com',
    'component-ota.coloros.com',
    'component-ota-gray.coloros.com',
  ]);
  if (exact.has(host)) return true;
  if (/^(?:gauss|component-ota)[a-z0-9-]*\.(?:allawnfs|allawnofs|allawnos|allawntech)\.com$/i.test(host)) return true;
  return false;
}

export async function onRequestPost({ request, env }) {
  try {
    const ip = clientIp(request);
    const ban = await getBan(env, ip, '');
    if (ban) return Response.json({ ok: false, error: '设备或网络已被禁止' }, { status: 403 });
    if (ip && !(await checkRate(env, ip, RATE_IP_LIMIT))) {
      return Response.json({ ok: false, error: '请求过于频繁（每 IP 每小时 60 次），请稍后再试' }, { status: 429 });
    }

    const body = await request.json().catch(() => ({}));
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
      return Response.json({ ok: true, location });
    }
    if (status === 200) {
      return Response.json({ ok: true, location: url });
    }
    return Response.json({ ok: false, error: "未获取到签名链接，请稍后重试" });
  } catch (e) {
    return Response.json(
      { ok: false, error: "获取签名链接失败，请稍后重试" },
      { status: 500 }
    );
  }
}
