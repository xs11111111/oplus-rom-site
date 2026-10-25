// POST /api/admin/ai —— 管理后台的 DeepSeek 助手代理。
// API 密钥只从 Cloudflare Secret 读取，绝不下发到浏览器。
import { json, verifyAdmin, doCall } from '../_lib.js';

const MAX_BODY_BYTES = 24 * 1024;
const MAX_PROMPT_CHARS = 6000;
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';

async function readJsonLimited(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return null;
  const reader = request.body && request.body.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
}

export async function onRequestPost({ request, env }) {
  if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) {
    return json(415, { ok: false, error: '仅支持 JSON 请求' });
  }
  const body = await readJsonLimited(request);
  if (!body) return json(400, { ok: false, error: '请求格式错误或内容过大' });

  const admin = await verifyAdmin(env, body.admin_user, body.admin_token);
  if (!admin) return json(403, { ok: false, error: '管理员验证失败' });
  if (!env.DEEPSEEK_API_KEY) return json(503, { ok: false, error: 'DeepSeek API 密钥尚未配置' });

  const prompt = String(body.prompt || '').trim();
  if (!prompt) return json(400, { ok: false, error: '请输入问题' });
  if (prompt.length > MAX_PROMPT_CHARS) return json(413, { ok: false, error: '问题过长，请缩短后重试' });
  const rate = await doCall(env, 'rate', {
    key: 'admin_ai:' + String(body.admin_user || ''),
    limit: 30,
    windowSec: 3600,
  });
  if (!rate || rate.ok !== true) {
    return json(429, { ok: false, error: 'AI 请求过于频繁，请稍后再试' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(DEEPSEEK_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${String(env.DEEPSEEK_API_KEY)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: String(env.DEEPSEEK_MODEL || 'deepseek-flash'),
        messages: [
          {
            role: 'system',
            content: '你是 XS ROOT 网站管理员助手。使用简体中文，优先给出安全、可执行且简洁的建议。不要索要、推断或输出任何密码、令牌、API 密钥或个人信息。',
          },
          { role: 'user', content: prompt },
        ],
        reasoning_effort: 'none',
        max_tokens: 2000,
        temperature: 0.3,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const requestId = crypto.randomUUID();
      console.error('deepseek', requestId, response.status, data && data.error && data.error.type);
      return json(502, { ok: false, error: 'DeepSeek 服务请求失败', requestId });
    }
    const answer = String(data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '').trim();
    if (!answer) return json(502, { ok: false, error: 'DeepSeek 未返回有效内容' });
    return json(200, { ok: true, answer, model: String(data.model || env.DEEPSEEK_MODEL || 'deepseek-flash') });
  } catch (error) {
    const requestId = crypto.randomUUID();
    console.error('deepseek', requestId, error && error.name);
    return json(504, { ok: false, error: error && error.name === 'AbortError' ? 'DeepSeek 响应超时' : 'DeepSeek 服务暂时不可用', requestId });
  } finally {
    clearTimeout(timer);
  }
}

export async function onRequestOptions() {
  return json(204, {});
}
