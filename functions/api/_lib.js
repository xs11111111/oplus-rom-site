// XS ROOT 授权服务器（Cloudflare Pages Functions + KV）
// 共享工具：JSON 响应 / KV 读写 / PBKDF2 口令哈希 / 令牌

const USERS_KEY = 'xsroot_users_v1';          // 旧版整表键（迁移用）
const USER_PREFIX = 'u:';                     // 新版：每用户独立键 u:<用户名>
const TOKEN_TTL = 7 * 24 * 3600 * 1000;   // 7 天（毫秒）
const PBKDF2_ITER = 30000;

export function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      // 站点与接口同源，无需 CORS；不再下发通配来源，避免被任意网站跨站调用
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export async function loadUsers(env) {
  // 旧版整表读取（兼容）
  const raw = await env.USERS_KV.get(USERS_KEY);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function saveUsers(env, users) {
  await env.USERS_KV.put(USERS_KEY, JSON.stringify(users));
}

// ---------- 新版：每用户独立 KV 键（避免整表读改写互相覆盖） ----------
export function userKey(name) {
  return USER_PREFIX + encodeURIComponent(name);
}

// ---------- Durable Object 调用助手（会话 / 限流 / 挑战状态 / 审计 / 自动封禁） ----------
export async function doCall(env, action, body) {
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=' + action, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    });
    return await resp.json();
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export async function sha256Hex(str) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/// 审计日志（写 DO，失败不影响主流程）
export async function auditLog(env, kind, username, ip, detail) {
  try { await doCall(env, 'audit', { kind, username, ip, detail }); } catch (e) { }
}

/// 自动封禁：查询某 IP 是否处于"拒绝访问"状态
export async function autoBanGet(env, ip) {
  if (!ip) return null;
  const r = await doCall(env, 'autoban_get', { ip });
  return (r && r.banned) ? r : null;
}

/// 自动封禁：触发封禁（阶梯：10 分钟 → 1 小时 → 24 小时）
export async function autoBanSet(env, ip, reason) {
  if (!ip) return null;
  const r = await doCall(env, 'autoban_set', { ip, reason });
  if (r && r.ok) { try { await auditLog(env, 'autoban', '', ip, `${reason}（${r.minutes} 分钟，第 ${r.strikes} 次）`); } catch (e) { } }
  return r;
}

/// 通用请求限流：超限即自动封禁该来源（返回 false 表示应拒绝）
export async function guardRate(env, ip, kind, limit, windowSec) {
  if (!ip) return true;
  const r = await doCall(env, 'rate', { key: kind + ':' + ip, limit, windowSec });
  if (r && r.ok === true) return true;
  await autoBanSet(env, ip, `${kind} 请求次数超限（${limit} 次/${windowSec >= 3600 ? (windowSec / 3600) + ' 小时' : (windowSec / 60) + ' 分钟'}）`);
  return false;
}

// ---------- D1（结构化数据，避免 KV 每日 1000 次 put 限额） ----------
// 账号 / 封禁 / 失败计数 走 D1；D1 不可用时自动回退 KV（保证不中断）
const D1_COLS = ["salt", "hash", "is_admin", "is_super", "is_test", "banned", "ban_reason", "banned_at",
  "created", "last_login", "last_ip", "last_machine", "last_region",
  "last_request_ip", "last_request_at", "last_verify_at", "token", "token_expires"];
const BOOL_COLS = ["is_admin", "is_super", "is_test", "banned"];

function db(env) { return env && env.xsroot_users_db ? env.xsroot_users_db : null; }

function rowToUser(row) {
  const u = {};
  D1_COLS.forEach((c) => {
    let v = row[c];
    if (v === null || v === undefined) return;
    if (BOOL_COLS.includes(c)) v = !!v;
    u[c] = v;
  });
  return u;
}
function userToRow(u) {
  return D1_COLS.map((c) => {
    let v = u ? u[c] : undefined;
    if (v === undefined || v === null || v === "") return null;
    if (BOOL_COLS.includes(c)) return v ? 1 : 0;
    if (typeof v === "boolean") return v ? 1 : 0;
    return v;
  });
}

export async function getUser(env, name) {
  const d = db(env);
  if (d) {
    try {
      const row = await d.prepare("SELECT * FROM users WHERE username = ?").bind(name).first();
      if (row) return rowToUser(row);
      // D1 无记录 → 从 KV 懒迁移一次（旧数据自动搬过来，无需停机）
      const raw = await env.USERS_KV.get(userKey(name));
      if (raw) {
        try {
          const u = JSON.parse(raw);
          await putUser(env, name, u);
          return u;
        } catch (e) { /* 忽略损坏数据 */ }
      }
      return null;
    } catch (e) { /* 回退 KV */ }
  }
  const raw = await env.USERS_KV.get(userKey(name));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function putUser(env, name, user) {
  const vals = userToRow(user);
  const d = db(env);
  if (d) {
    try {
      const placeholders = D1_COLS.map(() => "?").join(", ");
      const updates = D1_COLS.map((c) => c + " = excluded." + c).join(", ");
      await d.prepare(
        "INSERT INTO users (username, " + D1_COLS.join(", ") + ") VALUES (?, " + placeholders + ") " +
        "ON CONFLICT(username) DO UPDATE SET " + updates
      ).bind(name, ...vals).run();
      return true;
    } catch (e) { /* 回退 KV */ }
  }
  await env.USERS_KV.put(userKey(name), JSON.stringify(user));
  return true;
}

export async function deleteUser(env, name) {
  const d = db(env);
  if (d) {
    try { await d.prepare("DELETE FROM users WHERE username = ?").bind(name).run(); } catch (e) { }
  }
  try { await env.USERS_KV.delete(userKey(name)); } catch (e) { }
  return true;
}

export async function listUsers(env) {
  const out = {};
  const d = db(env);
  if (d) {
    try {
      const { results } = await d.prepare("SELECT * FROM users").all();
      for (const row of (results || [])) out[row.username] = rowToUser(row);
      return out;
    } catch (e) { /* 回退 KV */ }
  }
  let cursor;
  do {
    const page = await env.USERS_KV.list({ prefix: USER_PREFIX, cursor });
    for (const k of page.keys) {
      const name = decodeURIComponent(k.name.slice(USER_PREFIX.length));
      const raw = await env.USERS_KV.get(k.name);
      if (raw) {
        try { out[name] = JSON.parse(raw); } catch { }
      }
    }
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/// 把旧版整表数据迁移为每用户独立键（幂等，可重复执行）
/// 旧版整表 KV 数据 → D1（幂等；D1 不可用时保持原样）
export async function migrateLegacy(env) {
  const d = db(env);
  if (!d) return;
  const raw = await env.USERS_KV.get(USERS_KEY);
  if (!raw) return;
  try {
    const users = JSON.parse(raw);
    for (const [name, u] of Object.entries(users)) {
      const cur = await getUser(env, name);
      if (!cur) await putUser(env, name, u);
    }
    await env.USERS_KV.delete(USERS_KEY);
  } catch { }
}

/// 按令牌找用户名：会话令牌统一存 Durable Object（t:<token> -> username），
/// 不再遍历 KV / 不再依赖 KV 写入（避免 KV put 限额导致登录不可用）
export async function findUserByToken(env, token) {
  if (!token) return null;
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=verify', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    const data = await resp.json();
    if (data.valid !== true || data.kicked === true || !data.username) return null;
    const username = String(data.username);
    const user = await getUser(env, username);
    if (!user || user.banned) return null;
    return username;
  } catch (e) {
    return null;
  }
}

// ---------- 防火墙：失败计数 / IP + 机器码封禁 ----------
const FAIL_LIMIT = 5;          // 超过 5 次错误登录
const BAN_TTL = 7 * 24 * 3600; // 封禁 7 天（秒）

export function clientIp(request) {
  // 仅信任 Cloudflare 边缘注入的 CF-Connecting-IP（客户端无法伪造）。
  // 严禁回退到 x-real-ip / X-Forwarded-For：这些头可被客户端伪造，
  // 伪造后即可绕过 IP 限速与封禁，甚至把封禁嫁祸到任意 IP。
  const ip = request.headers.get('CF-Connecting-IP') || '';
  return ip.trim();
}

export async function getBan(env, ip, machine) {
  const d = db(env);
  if (d) {
    try {
      const now = Date.now();
      const out = { ip: false, machine: false, reason: '' };
      if (ip) {
        const r = await d.prepare("SELECT reason, expires FROM bans WHERE kind = 'ip' AND value = ?").bind(ip).first();
        if (r && (!r.expires || r.expires > now)) { out.ip = true; out.reason = r.reason || ''; }
      }
      if (machine) {
        const r = await d.prepare("SELECT reason, expires FROM bans WHERE kind = 'mac' AND value = ?").bind(machine).first();
        if (r && (!r.expires || r.expires > now)) { out.machine = true; out.reason = out.reason || r.reason || ''; }
      }
      return (out.ip || out.machine) ? out : null;
    } catch (e) { /* 回退 KV */ }
  }
  const ipBan = ip ? await env.USERS_KV.get('ban:ip:' + ip) : null;
  const macBan = machine ? await env.USERS_KV.get('ban:mac:' + machine) : null;
  if (!ipBan && !macBan) return null;
  return { ip: !!ipBan, machine: !!macBan, reason: ipBan || macBan || '' };
}

/// 记录一次失败；达到 5 次自动封禁，返回本次新产生的封禁键列表
export async function registerFail(env, ip, machine) {
  const created = [];
  const d = db(env);
  for (const kind of ['ip', 'mac']) {
    const value = kind === 'ip' ? ip : machine;
    if (!value) continue;
    try {
      if (d) {
        const row = await d.prepare("SELECT count FROM fails WHERE kind = ? AND value = ?").bind(kind, value).first();
        const cur = ((row && row.count) || 0) + 1;
        await d.prepare(
          "INSERT INTO fails (kind, value, count, updated) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(kind, value) DO UPDATE SET count = excluded.count, updated = excluded.updated"
        ).bind(kind, value, cur, Date.now()).run();
        if (cur >= FAIL_LIMIT) {
          await d.prepare(
            "INSERT INTO bans (kind, value, reason, expires, created) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT(kind, value) DO UPDATE SET reason = excluded.reason, expires = excluded.expires"
          ).bind(kind, value, '超过' + FAIL_LIMIT + '次错误登录', Date.now() + BAN_TTL * 1000, Date.now()).run();
          await d.prepare("DELETE FROM fails WHERE kind = ? AND value = ?").bind(kind, value).run();
          created.push('ban:' + kind + ':' + value);
        }
        continue;
      }
      const failKey = `fail:${kind}:${value}`;
      const banKey = `ban:${kind}:${value}`;
      const cur = parseInt(await env.USERS_KV.get(failKey) || '0', 10) + 1;
      await env.USERS_KV.put(failKey, String(cur), { expirationTtl: 86400 });
      if (cur >= FAIL_LIMIT) {
        await env.USERS_KV.put(banKey, `超过${FAIL_LIMIT}次错误登录`, { expirationTtl: BAN_TTL });
        await env.USERS_KV.delete(failKey);
        created.push(banKey);
      }
    } catch (e) { /* 写入受限时跳过失败计数，避免登录接口 500 */ }
  }
  return created;
}

export async function clearFails(env, ip, machine) {
  const d = db(env);
  if (d) {
    try {
      if (ip) await d.prepare("DELETE FROM fails WHERE kind = 'ip' AND value = ?").bind(ip).run();
      if (machine) await d.prepare("DELETE FROM fails WHERE kind = 'mac' AND value = ?").bind(machine).run();
      return;
    } catch (e) { /* 回退 KV */ }
  }
  if (ip) await env.USERS_KV.delete('fail:ip:' + ip);
  if (machine) await env.USERS_KV.delete('fail:mac:' + machine);
}

// ---------- 令牌哈希（数据库只存哈希，泄露也无法直接使用） ----------
export async function hashToken(token) {
  if (!token) return '';
  return await sha256Hex('xsroot-tok|' + String(token));
}

/// 账号维度锁定（与 IP 解耦，防"换 IP 继续爆破"） ----------
export const ACC_FAIL_LIMIT = 5;            // 账号连续失败 5 次
export const ACC_LOCK_MS = 15 * 60 * 1000;  // 锁定 15 分钟

/// 读取账号失败记录（D1 fails 表，kind='acc'）
export async function getAccFail(env, username) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) return { count: 0, updated: 0 };
  const d = db(env);
  if (d) {
    try {
      const row = await d.prepare("SELECT count, updated FROM fails WHERE kind = 'acc' AND value = ?").bind(name).first();
      return { count: (row && row.count) || 0, updated: (row && row.updated) || 0 };
    } catch (e) { /* 回退 */ }
  }
  try {
    const raw = await env.USERS_KV.get('fail:acc:' + name);
    if (!raw) return { count: 0, updated: 0 };
    try {
      const parsed = JSON.parse(raw);
      return { count: Number(parsed.count) || 0, updated: Number(parsed.updated) || 0 };
    } catch (e) {
      return { count: parseInt(raw, 10) || 0, updated: 0 };
    }
  } catch (e) { return { count: 0, updated: 0 }; }
}

/// 账号是否处于锁定期
export async function accountLocked(env, username) {
  const f = await getAccFail(env, username);
  if (f.count < ACC_FAIL_LIMIT) return null;
  if (!f.updated || Date.now() - f.updated > ACC_LOCK_MS) return null;   // 已过期
  return { until: f.updated + ACC_LOCK_MS, count: f.count };
}

/// 记一次账号失败
export async function registerAccFail(env, username) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) return;
  const d = db(env);
  if (d) {
    try {
      const row = await d.prepare("SELECT count FROM fails WHERE kind = 'acc' AND value = ?").bind(name).first();
      const cur = ((row && row.count) || 0) + 1;
      await d.prepare(
        "INSERT INTO fails (kind, value, count, updated) VALUES ('acc', ?, ?, ?) " +
        "ON CONFLICT(kind, value) DO UPDATE SET count = excluded.count, updated = excluded.updated"
      ).bind(name, cur, Date.now()).run();
      return;
    } catch (e) { /* 回退 */ }
  }
  try {
    const key = 'fail:acc:' + name;
    const previous = await getAccFail(env, name);
    const cur = previous.count + 1;
    await env.USERS_KV.put(key, JSON.stringify({ count: cur, updated: Date.now() }), { expirationTtl: 3600 });
  } catch (e) { }
}

/// 登录成功后清空账号失败计数
export async function clearAccFail(env, username) {
  const name = String(username || '').trim().toLowerCase();
  if (!name) return;
  const d = db(env);
  if (d) {
    try { await d.prepare("DELETE FROM fails WHERE kind = 'acc' AND value = ?").bind(name).run(); } catch (e) { }
  }
  try { await env.USERS_KV.delete('fail:acc:' + name); } catch (e) { }
}

/// 封禁写入（D1 优先，KV 回退）
export async function putBan(env, kind, value, reason, ttlSec) {
  const expires = ttlSec ? Date.now() + ttlSec * 1000 : null;
  const d = db(env);
  if (d) {
    try {
      await d.prepare(
        "INSERT INTO bans (kind, value, reason, expires, created) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(kind, value) DO UPDATE SET reason = excluded.reason, expires = excluded.expires"
      ).bind(kind, value, reason, expires, Date.now()).run();
      return true;
    } catch (e) { /* 回退 KV */ }
  }
  await env.USERS_KV.put('ban:' + kind + ':' + value, reason, ttlSec ? { expirationTtl: ttlSec } : undefined);
  return true;
}

/// 解除封禁（D1 + KV 都清）
export async function removeBan(env, kind, value) {
  const d = db(env);
  if (d) {
    try { await d.prepare("DELETE FROM bans WHERE kind = ? AND value = ?").bind(kind, value).run(); } catch (e) { }
  }
  try { await env.USERS_KV.delete('ban:' + kind + ':' + value); } catch (e) { }
  return true;
}

/// 列出封禁（D1 优先）
export async function listBans(env) {
  const d = db(env);
  if (d) {
    try {
      const now = Date.now();
      const { results } = await d.prepare("SELECT kind, value, reason, expires FROM bans").all();
      const out = [];
      for (const r of (results || [])) {
        if (r.expires && r.expires <= now) continue;
        out.push({ kind: r.kind, value: r.value, reason: r.reason });
      }
      return out;
    } catch (e) { /* 回退 KV */ }
  }
  const out = [];
  for (const kind of ['ip', 'mac']) {
    const prefix = 'ban:' + kind + ':';
    let cursor;
    do {
      const page = await env.USERS_KV.list({ prefix, cursor });
      for (const k of page.keys) {
        const v = await env.USERS_KV.get(k.name);
        out.push({ kind, value: k.name.slice(prefix.length), reason: v || '' });
      }
      cursor = page.cursor;
    } while (cursor);
  }
  return out;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

export async function hashPassword(password, salt) {
  const s = salt || randomHex(16);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(s), iterations: PBKDF2_ITER, hash: 'SHA-256' },
    key, 256,
  );
  return { salt: s, hash: bytesToHex(new Uint8Array(bits)) };
}

export async function verifyPassword(password, salt, expected) {
  const { hash } = await hashPassword(password, salt);
  if (hash.length !== (expected || '').length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export function makeToken() {
  return randomHex(32);
}

export function now() {
  return Date.now();
}

export function nameOfToken(users, token) {
  if (!token) return null;
  for (const [name, u] of Object.entries(users)) {
    if (u.token && u.token === token && (u.token_expires || 0) >= now()) {
      return name;
    }
  }
  return null;
}

export function isAdminOf(users, adminUser, adminToken, tokenHash) {
  if (!adminUser || !adminToken) return false;
  const u = users[adminUser];
  if (!u || !u.is_admin || !u.token || u.banned) return false;   // 被封禁的管理员立即失去权限
  // 库中存的是令牌哈希；兼容旧数据（明文）
  const match = tokenHash ? (u.token === tokenHash) : (u.token === adminToken);
  return match && (u.token_expires || 0) >= now();
}

/// 管理员强校验：KV 令牌匹配 + Durable Object 会话有效（防止 token 泄露后异地直接接管后台）
/// 后台网页登录的 device 固定为 web-admin-<用户名>，与工具（机器码）互斥。
export async function verifyAdmin(env, adminUser, adminToken) {
  const u = await getUser(env, adminUser);
  const tokenHash = await hashToken(adminToken);
  if (!isAdminOf({ [adminUser]: u }, adminUser, adminToken, tokenHash)) return null;
  try {
    const id = env.SESSION.idFromName('global');
    const stub = env.SESSION.get(id);
    const resp = await stub.fetch('https://session/do?action=verify', {
      method: 'POST',
      body: JSON.stringify({ token: adminToken, device: 'web-admin-' + adminUser }),
    });
    const data = await resp.json();
    if (data.valid !== true) return null;   // 会话已被其他设备踢出 / 令牌已作废
  } catch (e) {
    return null;
  }
  return u;
}
export function md5hex(str) {
  function safeAdd(x, y) {
    const lsw = (x & 0xffff) + (y & 0xffff);
    const msw = (x >> 16) + (y >> 16) + (lsw >> 16);
    return (msw << 16) | (lsw & 0xffff);
  }
  function bitRotateLeft(num, cnt) { return (num << cnt) | (num >>> (32 - cnt)); }
  function md5cmn(q, a, b, x, s, t) { return safeAdd(bitRotateLeft(safeAdd(safeAdd(a, q), safeAdd(x, t)), s), b); }
  function md5ff(a, b, c, d, x, s, t) { return md5cmn((b & c) | (~b & d), a, b, x, s, t); }
  function md5gg(a, b, c, d, x, s, t) { return md5cmn((b & d) | (c & ~d), a, b, x, s, t); }
  function md5hh(a, b, c, d, x, s, t) { return md5cmn(b ^ c ^ d, a, b, x, s, t); }
  function md5ii(a, b, c, d, x, s, t) { return md5cmn(c ^ (b | ~d), a, b, x, s, t); }
  function binl2hex(binarray) {
    const hexTab = '0123456789abcdef';
    let out = '';
    for (let i = 0; i < binarray.length * 4; i++) {
      out += hexTab.charAt((binarray[i >> 2] >> ((i % 4) * 8 + 4)) & 0xf) + hexTab.charAt((binarray[i >> 2] >> ((i % 4) * 8)) & 0xf);
    }
    return out;
  }
  function utf8Encode(string) {
    string = string.replace(/\r\n/g, '\n');
    let utftext = '';
    for (let n = 0; n < string.length; n++) {
      const c = string.charCodeAt(n);
      if (c < 128) utftext += String.fromCharCode(c);
      else if (c > 127 && c < 2048) {
        utftext += String.fromCharCode((c >> 6) | 192);
        utftext += String.fromCharCode((c & 63) | 128);
      } else {
        utftext += String.fromCharCode((c >> 12) | 224);
        utftext += String.fromCharCode(((c >> 6) & 63) | 128);
        utftext += String.fromCharCode((c & 63) | 128);
      }
    }
    return utftext;
  }
  function stringToBinl(str) {
    const bin = [];
    for (let i = 0; i < str.length * 8; i += 8) {
      bin[i >> 5] |= (str.charCodeAt(i / 8) & 255) << (i % 32);
    }
    return bin;
  }
  function binlMD5(x, len) {
    x[len >> 5] |= 0x80 << (len % 32);
    x[(((len + 64) >>> 9) << 4) + 14] = len;
    let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (let i = 0; i < x.length; i += 16) {
      const olda = a, oldb = b, oldc = c, oldd = d;
      a = md5ff(a, b, c, d, x[i], 7, -680876936);
      d = md5ff(d, a, b, c, x[i + 1], 12, -389564586);
      c = md5ff(c, d, a, b, x[i + 2], 17, 606105819);
      b = md5ff(b, c, d, a, x[i + 3], 22, -1044525330);
      a = md5ff(a, b, c, d, x[i + 4], 7, -176418897);
      d = md5ff(d, a, b, c, x[i + 5], 12, 1200080426);
      c = md5ff(c, d, a, b, x[i + 6], 17, -1473231341);
      b = md5ff(b, c, d, a, x[i + 7], 22, -45705983);
      a = md5ff(a, b, c, d, x[i + 8], 7, 1770035416);
      d = md5ff(d, a, b, c, x[i + 9], 12, -1958414417);
      c = md5ff(c, d, a, b, x[i + 10], 17, -42063);
      b = md5ff(b, c, d, a, x[i + 11], 22, -1990404162);
      a = md5ff(a, b, c, d, x[i + 12], 7, 1804603682);
      d = md5ff(d, a, b, c, x[i + 13], 12, -40341101);
      c = md5ff(c, d, a, b, x[i + 14], 17, -1502002290);
      b = md5ff(b, c, d, a, x[i + 15], 22, 1236535329);
      a = md5gg(a, b, c, d, x[i + 1], 5, -165796510);
      d = md5gg(d, a, b, c, x[i + 6], 9, -1069501632);
      c = md5gg(c, d, a, b, x[i + 11], 14, 643717713);
      b = md5gg(b, c, d, a, x[i], 20, -373897302);
      a = md5gg(a, b, c, d, x[i + 5], 5, -701558691);
      d = md5gg(d, a, b, c, x[i + 10], 9, 38016083);
      c = md5gg(c, d, a, b, x[i + 15], 14, -660478335);
      b = md5gg(b, c, d, a, x[i + 4], 20, -405537848);
      a = md5gg(a, b, c, d, x[i + 9], 5, 568446438);
      d = md5gg(d, a, b, c, x[i + 14], 9, -1019803690);
      c = md5gg(c, d, a, b, x[i + 3], 14, -187363961);
      b = md5gg(b, c, d, a, x[i + 8], 20, 1163531501);
      a = md5gg(a, b, c, d, x[i + 13], 5, -1444681467);
      d = md5gg(d, a, b, c, x[i + 2], 9, -51403784);
      c = md5gg(c, d, a, b, x[i + 7], 14, 1735328473);
      b = md5gg(b, c, d, a, x[i + 12], 20, -1926607734);
      a = md5hh(a, b, c, d, x[i + 5], 4, -378558);
      d = md5hh(d, a, b, c, x[i + 8], 11, -2022574463);
      c = md5hh(c, d, a, b, x[i + 11], 16, 1839030562);
      b = md5hh(b, c, d, a, x[i + 14], 23, -35309556);
      a = md5hh(a, b, c, d, x[i + 1], 4, -1530992060);
      d = md5hh(d, a, b, c, x[i + 4], 11, 1272893353);
      c = md5hh(c, d, a, b, x[i + 7], 16, -155497632);
      b = md5hh(b, c, d, a, x[i + 10], 23, -1094730640);
      a = md5hh(a, b, c, d, x[i + 13], 4, 681279174);
      d = md5hh(d, a, b, c, x[i], 11, -358537222);
      c = md5hh(c, d, a, b, x[i + 3], 16, -722521979);
      b = md5hh(b, c, d, a, x[i + 6], 23, 76029189);
      a = md5hh(a, b, c, d, x[i + 9], 4, -640364487);
      d = md5hh(d, a, b, c, x[i + 12], 11, -421815835);
      c = md5hh(c, d, a, b, x[i + 15], 16, 530742520);
      b = md5hh(b, c, d, a, x[i + 2], 23, -995338651);
      a = md5ii(a, b, c, d, x[i], 6, -198630844);
      d = md5ii(d, a, b, c, x[i + 7], 10, 1126891415);
      c = md5ii(c, d, a, b, x[i + 14], 15, -1416354905);
      b = md5ii(b, c, d, a, x[i + 5], 21, -57434055);
      a = md5ii(a, b, c, d, x[i + 12], 6, 1700485571);
      d = md5ii(d, a, b, c, x[i + 3], 10, -1894986606);
      c = md5ii(c, d, a, b, x[i + 10], 15, -1051523);
      b = md5ii(b, c, d, a, x[i + 1], 21, -2054922799);
      a = md5ii(a, b, c, d, x[i + 8], 6, 1873313359);
      d = md5ii(d, a, b, c, x[i + 15], 10, -30611744);
      c = md5ii(c, d, a, b, x[i + 6], 15, -1560198380);
      b = md5ii(b, c, d, a, x[i + 13], 21, 1309151649);
      a = md5ii(a, b, c, d, x[i + 4], 6, -145523070);
      d = md5ii(d, a, b, c, x[i + 11], 10, -1120210379);
      c = md5ii(c, d, a, b, x[i + 2], 15, 718787259);
      b = md5ii(b, c, d, a, x[i + 9], 21, -343485551);
      a = safeAdd(a, olda); b = safeAdd(b, oldb); c = safeAdd(c, oldc); d = safeAdd(d, oldd);
    }
    return [a, b, c, d];
  }
  const s = utf8Encode(str);
  const bin = stringToBinl(s);
  return binl2hex(binlMD5(bin, s.length * 8));
}



