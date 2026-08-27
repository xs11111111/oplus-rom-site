// 一次性下载令牌签发：登录用户换取单次下载 URL（绑定 IP + 短时效 + 每日限额）
// 下载本体由用户直连 123 云盘 CDN（不走服务器中转）
// POST /api/dl  body: { token: <登录令牌>, file: <文件id> }
import { json, readBody, clientIp, now, getUser, findUserByToken } from './_lib.js';

const DL_TTL = 5 * 60 * 1000;      // 下载令牌有效期 5 分钟
const FILES_KEY = 'dl_files_v1';   // 可下载文件清单 KV 键
const DL_PREFIX = 'dl:';
const DAILY_LIMIT = 200;           // 每用户每日下载次数上限（每次启动配置环境需 4 次令牌）

function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export async function onRequestPost({ request, env }) {
  const body = await readBody(request);
  const token = String(body.token || '').trim();
  const fileId = String(body.file || '').trim();
  const ip = clientIp(request);
  if (!token || !fileId) return json(400, { ok: false, error: '缺少 token 或 file' });

  const name = await findUserByToken(env, token);
  if (!name) return json(401, { ok: false, error: '登录状态无效或已过期' });
  const user = await getUser(env, name);
  if (!user || user.banned) return json(403, { ok: false, error: '账户已被封禁' });

  // 文件必须存在于服务端清单（用户不能指定任意文件）
  let files = [];
  try { files = JSON.parse((await env.USERS_KV.get(FILES_KEY)) || '[]'); } catch {}
  const file = files.find((f) => f.id === fileId);
  if (!file) return json(404, { ok: false, error: '文件不存在或未开放下载' });
  // 管理员专属文件：仅管理员可下载
  if (file.admin_only && !user.is_admin) return json(403, { ok: false, error: '该文件仅管理员可用' });

  // 每用户每日下载次数限额
  const day = new Date().toISOString().slice(0, 10);
  const cntKey = `dlcount:${encodeURIComponent(name)}:${day}`;
  const cnt = parseInt((await env.USERS_KV.get(cntKey)) || '0', 10);
  if (cnt >= DAILY_LIMIT) return json(429, { ok: false, error: '今日下载次数已达上限' });
  await env.USERS_KV.put(cntKey, String(cnt + 1), { expirationTtl: 86400 });

  const dlToken = randomToken();
  const dlKey = DL_PREFIX + dlToken;
  const rec = {
    path: file.path,       // 123 直链相对路径（URL 编码形式，如 /10/files/xxx.zip）
    name: file.name,
    size: file.size || 0,
    user: name,
    ip,
    exp: now() + DL_TTL,
    used: false,
  };
  await env.USERS_KV.put(dlKey, JSON.stringify(rec), { expirationTtl: Math.ceil(DL_TTL / 1000) + 60 });

  // 下发解压密码（组件/APK 安装包均为加密 zip；密码凭 token 在此获取）
  let zipPass = '';
  try { zipPass = String((await env.USERS_KV.get('zip_pass_v1')) || ''); } catch (e) { /* 忽略 */ }
  return json(200, {
    ok: true,
    url: '/api/dl/' + dlToken,
    file: file.name,
    size: rec.size,
    expires_in: DL_TTL / 1000,
    pass: zipPass,
  });
}

export async function onRequestOptions() {
  return json(204, {});
}
