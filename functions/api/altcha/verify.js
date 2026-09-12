// POST /api/altcha/verify —— 校验 ALTCHA payload（widget 会自动调用）
// 注意：altcha widget 要求成功后响应里包含 payload 字段，才会切换为"已验证"状态
import { json, readBody } from '../_lib.js';
import { verifySolution } from '../_altcha.js';

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const payload = String(body.altcha || body.payload || '').trim();
  const r = await verifySolution(env, payload);
  if (!r.ok) return json(403, { ok: false, verified: false, error: r.error });
  return json(200, { ok: true, verified: true, payload: payload });
}

export async function onRequestOptions() {
  return json(204, {});
}
