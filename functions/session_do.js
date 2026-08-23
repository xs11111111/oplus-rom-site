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

    return Response.json({ ok: false, error: 'unknown action' }, { status: 400 });
  }
}
