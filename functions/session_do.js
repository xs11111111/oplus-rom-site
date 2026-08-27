// Durable Object：强一致会话管理（单账号单设备立即踢出旧会话）
// 存储键：
//   s:<username> = { token, device, prevToken, prevDevice, updatedAt }
//   t:<token>    = username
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
      const old = await st.get('s:' + username);
      const prevToken = old && old.token ? old.token : '';
      const prevDevice = old && old.device ? old.device : '';
      const kickedOld = !!(prevToken && prevDevice && prevDevice !== device);
      await st.put('t:' + token, username);
      await st.put('s:' + username, {
        token, device, prevToken, prevDevice, updatedAt: Date.now(),
      });
      if (prevToken) await st.delete('t:' + prevToken);   // 旧令牌立即失效
      return Response.json({ ok: true, kickedOld, prevToken });
    }

    if (action === 'verify') {
      const token = String(body.token || '');
      const device = String(body.device || '').trim();
      if (!token) return Response.json({ ok: false, valid: false, kicked: false });
      const username = await st.get('t:' + token);
      if (!username) return Response.json({ ok: true, valid: false, kicked: false });
      const s = await st.get('s:' + username);
      if (!s) return Response.json({ ok: true, valid: false, kicked: false });
      // 多设备会话：任意在册 token 均有效，不判定被踢
      if (s.multi && s.tokens) {
        if (s.tokens[token] !== undefined) {
          return Response.json({ ok: true, valid: true, kicked: false, username });
        }
        return Response.json({ ok: true, valid: false, kicked: false });
      }
      if (s.token === token) {
        const kicked = !!(s.device && device && s.device !== device);
        return Response.json({ ok: true, valid: true, kicked, username });
      }
      if (s.prevToken === token) {
        return Response.json({ ok: true, valid: false, kicked: true, username });
      }
      return Response.json({ ok: true, valid: false, kicked: false });
    }

    if (action === 'clear') {
      const username = String(body.username || '').trim();
      if (username) {
        const s = await st.get('s:' + username);
        if (s) {
          if (s.multi && s.tokens) {
            for (const tk of Object.keys(s.tokens)) await st.delete('t:' + tk);
          } else {
            if (s.token) await st.delete('t:' + s.token);
            if (s.prevToken) await st.delete('t:' + s.prevToken);
          }
        }
        await st.delete('s:' + username);
      }
      return Response.json({ ok: true });
    }

    if (action === 'logout') {
      // 立即作废指定令牌（单设备整会话清理；多设备只移除该 token/设备）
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
            if (s.token) await st.delete('t:' + s.token);
            if (s.prevToken) await st.delete('t:' + s.prevToken);
            await st.delete('s:' + username);
            cleared = true;
          }
        }
      }
      return Response.json({ ok: true, cleared });
    }

    return Response.json({ ok: false, error: 'unknown action' }, { status: 400 });
  }
}
