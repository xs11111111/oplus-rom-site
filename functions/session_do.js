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
//   s:<username> = { tool, site, admin: {token,device} } 或 { multi:true, tokens:{token:device} }
//   t:<token>    = username

/// 按 device 前缀分会话组：web-admin-=后台 / web-=网站 / 其余=工具
function groupOf(device) {
  const d = String(device || '');
  if (d.startsWith('web-admin-')) return 'admin';
  if (d.startsWith('web-')) return 'site';
  return 'tool';
}

export class SessionDO {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const action = url.searchParams.get('action') || '';
    const body = await request.json().catch(() => ({}));
    const st = this.ctx.storage;

    if (action === 'login') {
      const username = String(body.username || '').trim();
      const token = String(body.token || '');
      const device = String(body.device || '').trim();
      if (!username || !token) return Response.json({ ok: false, error: '参数缺失' });
      // 测试账号（multiDevice）：多设备同时在线，互不踢除
      if (body.multiDevice === true) {
        const old = await st.get('s:' + username);
        const tokens = (old && old.tokens) ? old.tokens : {};
        tokens[token] = device;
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
      s[group] = { token, device, updatedAt: Date.now() };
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
        if (s.tokens[token] !== undefined) {
          return Response.json({ ok: true, valid: true, kicked: false, username });
        }
        return Response.json({ ok: true, valid: false, kicked: false });
      }
      // 分组校验：token 必须属于当前 device 对应的组
      const group = groupOf(device);
      const cur = s[group];
      if (cur && cur.token === token) {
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
      // 立即作废指定令牌（分组内移除）
      const token = String(body.token || url.searchParams.get('token') || '');
      const username = String(body.username || url.searchParams.get('username') || '').trim();
      const device = String(body.device || url.searchParams.get('device') || '').trim();
      let cleared = false;
      if (token) {
        await st.delete('t:' + token);
        cleared = true;
      }
      if (username) {
        const s = await st.get('s:' + username);
        if (s) {
          if (s.multi && s.tokens) {
            if (token && s.tokens[token] !== undefined) {
              delete s.tokens[token];
              await st.put('s:' + username, s);
              cleared = true;
            } else if (!token && device) {
              for (const [tk, dv] of Object.entries(s.tokens)) {
                if (dv === device) { delete s.tokens[tk]; await st.delete('t:' + tk); cleared = true; }
              }
              await st.put('s:' + username, s);
            }
          } else {
            const group = groupOf(device);
            if (s[group]) {
              if (s[group].token) await st.delete('t:' + s[group].token);
              delete s[group];
              await st.put('s:' + username, s);
              cleared = true;
            } else if (!device) {
              // 未指定 device：清除全部
              for (const g of ['tool', 'site', 'admin']) {
                if (s[g] && s[g].token) await st.delete('t:' + s[g].token);
              }
              await st.delete('s:' + username);
              cleared = true;
            }
          }
        }
      }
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