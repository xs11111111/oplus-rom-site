// GET /api/asset/<文件名> —— 组件包直出（走 Functions，响应固定 no-store）
//
// 为什么需要它：/downloads/<同名文件> 走的是静态资源，会被 CDN 缓存；
// 组件包更新后，同一个 URL 在部分边缘节点仍会下发旧包（曾导致工具一直下载到旧核心，
// 表现为“明明发了新版核心，用户那边还是报旧错误”）。
// 这里把组件包经由 Functions 输出并强制 no-store，保证任何时候取到的都是当前版本。
import { json } from '../_lib.js';

// 白名单：只允许直接下发这四个组件包，避免变成任意文件读取
const ALLOWED = new Set([
  'core_enc_v2.zip',
  'core_enc_v2_v8.zip',
  'adb_enc_v2.zip',
  'python_enc_v2.zip',
  'patch_enc_v2.zip',
]);

export async function onRequestGet({ params, request, env }) {
  const name = String((params && params.name) || '');
  if (!ALLOWED.has(name)) return json(404, { ok: false, error: '文件不存在' });

  const assetUrl = new URL('/downloads/' + name, request.url);
  let resp;
  try {
    resp = await env.ASSETS.fetch(new Request(assetUrl.toString(), { headers: request.headers }));
  } catch (e) {
    return json(500, { ok: false, error: '读取组件失败' });
  }
  if (!resp.ok) return json(resp.status === 404 ? 404 : 502, { ok: false, error: '组件不可用' });

  const headers = new Headers();
  headers.set('Content-Type', 'application/octet-stream');
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  headers.set('X-Content-Type-Options', 'nosniff');
  const len = resp.headers.get('content-length');
  if (len) headers.set('Content-Length', len);
  return new Response(resp.body, { status: 200, headers });
}

export async function onRequestHead({ params, request, env }) {
  const resp = await onRequestGet({ params, request, env });
  return new Response(null, { status: resp.status, headers: resp.headers });
}
