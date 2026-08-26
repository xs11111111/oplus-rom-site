// XSROOT 会话服务（独立 Worker + Durable Object）
// 强一致会话管理：单账号单设备，新设备登录立即踢掉旧设备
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
      const old = await st.get('s:' + username);
      const prevToken = old && old.token ? old.token : '';
      const prevDevice = old && old.device ? old.device : '';
      const kickedOld = !!(prevToken && prevDevice && prevDevice !== device);
      await st.put('t:' + token, username);
      await st.put('s:' + username, {
        token, device, prevToken, prevDevice, updatedAt: Date.now(),
      });
      // 保留旧令牌映射，便于旧设备校验时明确返回「被踢下线」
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
        if (s && s.token) await st.delete('t:' + s.token);
        if (s && s.prevToken) await st.delete('t:' + s.prevToken);
        await st.delete('s:' + username);
      }
      return Response.json({ ok: true });
    }

    if (action === 'logout') {
      const username = String(url.searchParams.get('username') || body.username || '').trim();
      const token = String(url.searchParams.get('token') || body.token || '');
      if (!username && !token) return Response.json({ ok: false, error: '参数缺失' });
      const s = username ? await st.get('s:' + username) : null;
      if (s) {
        if (s.token) await st.delete('t:' + s.token);
        if (s.prevToken && s.prevToken !== s.token) await st.delete('t:' + s.prevToken);
        await st.delete('s:' + username);
      } else if (token) {
        await st.delete('t:' + token);
      }
      return Response.json({ ok: true });
    }

    return Response.json({ ok: false, error: 'unknown action' }, { status: 400 });
  }
}

export default {
  async fetch() {
    return new Response('xsroot-session', { status: 200 });
  },
};
