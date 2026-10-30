// Durable Object：三类会话分组管理
// 分组规则（按 device 前缀）：
//   - "web-admin-" = 后台
//   - "web-"       = 网站
//   - 其余         = 工具（设备机器码）
// 互斥规则：
//   - 同一组内最多 1 个会话：同组新登录踢旧会话
//   - 工具 / 网站 / 后台 三组可同时共存（同一账号可同时登录工具+网站+后台）
//   - 测试账号（multiDevice）：多设备自由并存，互不踢除
// 存储键：
//   s:<username> = { tool, site, admin: {token,device,expires} } 或 { multi:true, tokens:{token:{device,expires}} }
//   t:<token>    = username

/// 按 device 前缀分会话组：web-admin-=后台 / web-=网站 / 其余=工具
function groupOf(device) {
  const d = String(device || '');
  if (d.startsWith('web-admin-')) return 'admin';
  if (d.startsWith('web-')) return 'site';
  return 'tool';
}

function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export class SessionDO {
  constructor(ctx) {
    this.ctx = ctx;
    this.capQueue = Promise.resolve();
  }

  async capLocked(run) {
    const previous = this.capQueue;
    let release;
    this.capQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await run(); } finally { release(); }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.searchParams.get('action') || '';
    const body = await request.json().catch(() => ({}));
    const st = this.ctx.storage;

    if (['cap_nonce', 'cap_issue', 'cap_consume'].includes(action)) {
      return this.capLocked(async () => {
        const key = String(body.key || '');
        const isNonce = action === 'cap_nonce';
        if (!(isNonce ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{16}:[a-f0-9]{64}$/).test(key)) {
          return Response.json({ ok: false, error: '验证格式错误' });
        }
        const storageKey = (isNonce ? 'cap:n:' : 'cap:t:') + key;
        const now = Date.now();
        const record = await st.get(storageKey);
        if (action === 'cap_consume') {
          if (!record || record.exp <= now || record.used || !body.ip || record.ip !== body.ip) {
            return Response.json({ ok: false, error: '验证已失效，请重新验证' });
          }
          record.used = true;
          await st.put(storageKey, record);
          return Response.json({ ok: true });
        }
        const exp = Number(body.exp);
        if (!Number.isFinite(exp) || exp <= now || exp > now + 181000) return Response.json({ ok: false });
        if (record && record.exp > now) return Response.json({ ok: false, error: '验证已使用' });
        await st.put(storageKey, { exp, ip: String(body.ip || ''), used: isNonce });
        return Response.json({ ok: true });
      });
    }

    // ---- 下载签发 / 消费 / 限额（存 DO SQLite，不依赖 KV 写入，避免 KV put 每日限额）----
    // ---- 人机验证挑战状态（服务端一次性 + 来源绑定 + 短时效）----
    //   alt:<salt> = { ip: <ipHash>, exp, used }
    if (action === 'altcha_issue') {
      const salt = String(body.salt || '');
      const ip = String(body.ip || '');
      const exp = parseInt(body.exp || '0', 10);
      if (!salt) return Response.json({ ok: false, error: 'salt 缺失' });
      await st.put('alt:' + salt, { ip, exp, used: false });
      return Response.json({ ok: true });
    }

    if (action === 'altcha_check') {
      const salt = String(body.salt || '');
      const ip = String(body.ip || '');
      const consume = body.consume === true;
      if (!salt) return Response.json({ ok: false, error: 'salt 缺失' });
      const rec = await st.get('alt:' + salt);
      if (!rec) return Response.json({ ok: false, error: 'challenge 未签发或已失效' });
      if (rec.exp && Date.now() > rec.exp) {
        await st.delete('alt:' + salt);
        return Response.json({ ok: false, error: '验证已过期，请重新验证' });
      }
      if (rec.ip && ip && rec.ip !== ip) {
        return Response.json({ ok: false, error: '验证与请求来源不一致' });
      }
      if (rec.used && consume) return Response.json({ ok: false, error: '验证已使用，请重新验证' });
      if (consume) {
        rec.used = true;
        await st.put('alt:' + salt, rec);
      }
      return Response.json({ ok: true });
    }

    // ---- 审计日志（登录/封禁/增删改密/异常查询等，仅保留最近 500 条）----
    if (action === 'audit') {
      let list = (await st.get('audit')) || [];
      if (!Array.isArray(list)) list = [];
      list.unshift({
        ts: Date.now(),
        kind: String(body.kind || ''),
        username: String(body.username || ''),
        ip: String(body.ip || ''),
        detail: String(body.detail || '').slice(0, 300),
      });
      if (list.length > 500) list.length = 500;
      await st.put('audit', list);
      return Response.json({ ok: true });
    }

    if (action === 'audit_list') {
      const list = (await st.get('audit')) || [];
      return Response.json({ ok: true, list: Array.isArray(list) ? list : [] });
    }

    // ---- 超限自动封禁（IP 维度的"拒绝访问"状态）----
    //   ab:<ip> = { until, strikes, reason }
    if (action === 'autoban_set') {
      const ip = String(body.ip || '');
      if (!ip) return Response.json({ ok: false });
      const prev = (await st.get('ab:' + ip)) || { strikes: 0 };
      const strikes = (prev.strikes || 0) + 1;
      // 阶梯封禁：1 次 10 分钟 → 2 次 1 小时 → 3 次及以上 24 小时
      const mins = strikes <= 1 ? 10 : strikes === 2 ? 60 : 1440;
      const rec = { until: Date.now() + mins * 60000, strikes, reason: String(body.reason || '请求次数超限') };
      await st.put('ab:' + ip, rec);
      return Response.json({ ok: true, minutes: mins, strikes, until: rec.until });
    }

    if (action === 'autoban_get') {
      const ip = String(body.ip || '');
      if (!ip) return Response.json({ ok: true, banned: false });
      const rec = await st.get('ab:' + ip);
      if (!rec) return Response.json({ ok: true, banned: false });
      if (rec.until && Date.now() > rec.until) {
        await st.delete('ab:' + ip);
        return Response.json({ ok: true, banned: false });
      }
      return Response.json({ ok: true, banned: true, until: rec.until, reason: rec.reason, strikes: rec.strikes });
    }

    if (action === 'autoban_clear') {
      const ip = String(body.ip || '');
      if (ip) await st.delete('ab:' + ip);
      return Response.json({ ok: true });
    }

    if (action === 'autoban_list') {
      const out = [];
      const entries = await st.list({ prefix: 'ab:', limit: 500 });
      for (const kv of entries.keys) {
        const rec = await st.get(kv.name);
        if (!rec) continue;
        if (rec.until && Date.now() > rec.until) { await st.delete(kv.name); continue; }
        out.push({ ip: kv.name.slice(3), until: rec.until, reason: rec.reason, strikes: rec.strikes });
      }
      return Response.json({ ok: true, list: out });
    }

    // ---- 最近请求 IP（后台查看/封禁用）：存 DO，避免每次请求写 KV 耗光日额度 ----
    if (action === 'reqip_add') {
      const ip = String(body.ip || '').trim();
      if (!ip) return Response.json({ ok: false });
      let list = (await st.get('reqips')) || [];
      if (!Array.isArray(list)) list = [];
      const idx = list.findIndex((x) => x && x.ip === ip);
      if (idx >= 0) list.splice(idx, 1);
      list.unshift({ ip, t: Date.now() });
      if (list.length > 100) list.length = 100;
      await st.put('reqips', list);
      return Response.json({ ok: true });
    }

    if (action === 'reqip_list') {
      const list = (await st.get('reqips')) || [];
      return Response.json({ ok: true, list: Array.isArray(list) ? list : [] });
    }

    // ---- 限流计数（小时/分钟窗口，存 DO SQLite，不消耗 KV put 额度）----
    if (action === 'rate') {
      const key = String(body.key || '');
      const limit = parseInt(body.limit || '0', 10) || 0;
      const windowSec = parseInt(body.windowSec || '3600', 10) || 3600;
      if (!key) return Response.json({ ok: false, error: 'key 缺失' });
      const bucket = Math.floor(Date.now() / (windowSec * 1000));
      const k = 'rl:' + key + ':' + bucket;
      const cur = parseInt((await st.get(k)) || '0', 10);
      if (cur >= limit) return Response.json({ ok: false, count: cur, limit });
      const next = cur + 1;
      await st.put(k, String(next));
      return Response.json({ ok: true, count: next, limit });
    }

    // ---- 人机验证（ALTCHA）challenge 重放防重：记录已用过的 challenge ----
    if (action === 'altcha_use') {
      const ch = String(body.challenge || '');
      if (!ch) return Response.json({ ok: false, error: 'challenge 缺失' });
      const k = 'alt:' + ch;
      const used = await st.get(k);
      if (used) return Response.json({ ok: false, reused: true });
      await st.put(k, String(Date.now()));
      return Response.json({ ok: true });
    }

    if (action === 'dl_issue') {
      const user = String(body.user || '').trim();
      const ip = String(body.ip || '').trim();
      const path = String(body.path || '');
      const name = String(body.name || '');
      const size = Number(body.size || 0);
      if (!user || !path) return Response.json({ ok: false, error: '参数缺失' });
      // 每日限额计数（DO 存储）
      const day = new Date().toISOString().slice(0, 10);
      const ck = 'dlc:' + user + ':' + day;
      const cur = parseInt((await st.get(ck)) || '0', 10) + 1;
      const limit = body.isTest === true ? 10000 : 200;
      if (cur > limit) return Response.json({ ok: false, code: 429, error: '今日下载次数已达上限' });
      await st.put(ck, String(cur));
      const dlToken = randomHex(32);
      await st.put('dl:' + dlToken, JSON.stringify({
        path, name, size, ip,
        exp: Date.now() + 5 * 60 * 1000,
        used: false,
      }));
      return Response.json({ ok: true, token: dlToken, count: cur });
    }

    if (action === 'dl_consume') {
      const token = String(body.token || '');
      const ip = String(body.ip || '').trim();
      if (!token) return Response.json({ ok: false, code: 400, error: '缺少下载令牌' });
      const raw = await st.get('dl:' + token);
      if (!raw) return Response.json({ ok: false, code: 404, error: '下载链接不存在或已销毁' });
      let rec;
      try { rec = JSON.parse(raw); } catch {
        await st.delete('dl:' + token);
        return Response.json({ ok: false, code: 404, error: '下载链接无效' });
      }
      if (rec.used) {
        await st.delete('dl:' + token);
        return Response.json({ ok: false, code: 404, error: '下载链接已使用' });
      }
      if (rec.exp < Date.now()) {
        await st.delete('dl:' + token);
        return Response.json({ ok: false, code: 404, error: '下载链接已过期' });
      }
      if (rec.ip && rec.ip !== ip) {
        await st.delete('dl:' + token);
        return Response.json({ ok: false, code: 403, error: '下载链接与请求设备不匹配' });
      }
      rec.used = true;
      await st.put('dl:' + token, JSON.stringify(rec));
      return Response.json({ ok: true, path: rec.path, name: rec.name, size: rec.size });
    }

    if (action === 'dl_clear') {
      // 清理某用户当日限额（后台重置用）
      const user = String(body.user || '').trim();
      const day = String(body.day || new Date().toISOString().slice(0, 10));
      if (user) await st.delete('dlc:' + user + ':' + day);
      return Response.json({ ok: true });
    }

    if (action === 'login') {
      const username = String(body.username || '').trim();
      const token = String(body.token || '');
      const device = String(body.device || '').trim();
      const expires = Number(body.expires || 0);
      if (!username || !token || !Number.isSafeInteger(expires) || expires <= Date.now()) {
        return Response.json({ ok: false, error: '参数缺失或会话已过期' }, { status: 400 });
      }
      // 测试账号（multiDevice）：多设备同时在线，互不踢除
      if (body.multiDevice === true) {
        const old = await st.get('s:' + username);
        const tokens = (old && old.tokens) ? old.tokens : {};
        tokens[token] = { device, expires };
        await st.put('t:' + token, username);
        await st.put('s:' + username, { multi: true, tokens, updatedAt: Date.now() });
        return Response.json({ ok: true, kickedOld: false });
      }
      const group = groupOf(device);
      const s = (await st.get('s:' + username)) || {};
      const prevSame = s[group];
      const kickedOld = !!(prevSame && prevSame.token && prevSame.device !== device);
      // 同组旧会话令牌立即作废；不同组（工具/网站/后台）互不踢除，可共存
      if (prevSame && prevSame.token) await st.delete('t:' + prevSame.token);
      s[group] = { token, device, expires, updatedAt: Date.now() };
      await st.put('t:' + token, username);
      await st.put('s:' + username, s);
      return Response.json({ ok: true, kickedOld, prevToken: prevSame ? prevSame.token : '' });
    }

    if (action === 'verify') {
      const token = String(body.token || '');
      const device = String(body.device || '').trim();
      if (!token) return Response.json({ ok: false, valid: false, kicked: false });
      const username = await st.get('t:' + token);
      if (!username) return Response.json({ ok: true, valid: false, kicked: false });
      const s = await st.get('s:' + username);
      if (!s) return Response.json({ ok: true, valid: false, kicked: false });
      // 多设备会话：任意在册 token 均有效
      if (s.multi && s.tokens) {
        const current = s.tokens[token];
        if (current && typeof current === 'object' && Number(current.expires) > Date.now()) {
          return Response.json({ ok: true, valid: true, kicked: false, username });
        }
        if (current !== undefined) {
          delete s.tokens[token];
          await st.delete('t:' + token);
          if (Object.keys(s.tokens).length) await st.put('s:' + username, s);
          else await st.delete('s:' + username);
        }
        return Response.json({ ok: true, valid: false, kicked: false });
      }
      // 分组校验：token 必须属于当前 device 对应的组
      const group = groupOf(device);
      const cur = s[group];
      if (cur && cur.token === token) {
        if (!Number.isFinite(Number(cur.expires)) || Number(cur.expires) <= Date.now()) {
          await st.delete('t:' + token);
          delete s[group];
          if (s.tool || s.site || s.admin) await st.put('s:' + username, s);
          else await st.delete('s:' + username);
          return Response.json({ ok: true, valid: false, kicked: false, username });
        }
        const kicked = !!(cur.device && device && cur.device !== device);
        return Response.json({ ok: true, valid: true, kicked, username });
      }
      // token 已注册但组不匹配（同组被新会话顶替等）
      for (const g of ['tool', 'site', 'admin']) {
        if (s[g] && s[g].token === token) {
          return Response.json({ ok: true, valid: false, kicked: true, username });
        }
      }
      return Response.json({ ok: true, valid: false, kicked: false, username });
    }

    if (action === 'clear') {
      const username = String(body.username || '').trim();
      if (username) {
        const s = await st.get('s:' + username);
        if (s) {
          if (s.multi && s.tokens) {
            for (const tk of Object.keys(s.tokens)) await st.delete('t:' + tk);
          } else {
            for (const g of ['tool', 'site', 'admin']) {
              if (s[g] && s[g].token) await st.delete('t:' + s[g].token);
            }
          }
        }
        await st.delete('s:' + username);
      }
      return Response.json({ ok: true });
    }

    if (action === 'logout') {
      // 只作废令牌自身；禁止仅凭 username 或 device 清理其他会话。
      const token = String(body.token || url.searchParams.get('token') || '');
      let username = String(body.username || url.searchParams.get('username') || '').trim();
      let cleared = false;
      if (!token) return Response.json({ ok: false, error: '缺少令牌' }, { status: 400 });
      const mappedUsername = String((await st.get('t:' + token)) || '');
      if (!mappedUsername || (username && username !== mappedUsername)) {
        return Response.json({ ok: false, error: '令牌与账号不匹配' }, { status: 403 });
      }
      username = mappedUsername;
      if (username) {
        const s = await st.get('s:' + username);
        if (s) {
          if (s.multi && s.tokens) {
            if (s.tokens[token] !== undefined) {
              delete s.tokens[token];
              if (Object.keys(s.tokens).length) await st.put('s:' + username, s);
              else await st.delete('s:' + username);
              cleared = true;
            }
          } else {
            for (const g of ['tool', 'site', 'admin']) {
              if (s[g] && s[g].token === token) {
                delete s[g];
                cleared = true;
                break;
              }
            }
            if (cleared) {
              if (s.tool || s.site || s.admin) await st.put('s:' + username, s);
              else await st.delete('s:' + username);
            }
          }
        }
      }
      if (cleared) await st.delete('t:' + token);
      return Response.json({ ok: true, cleared });
    }

    return Response.json({ ok: false, error: 'unknown action' }, { status: 400 });
  }
}

// Worker 入口（DO 由绑定调用）
export default {
  async fetch() {
    return new Response('xsroot-session');
  },
};
