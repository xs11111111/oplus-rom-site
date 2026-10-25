// 兼容旧客户端的接口已关闭。ColorOS 16 签名现在只能在 /api/link 完成登录校验
// 或一次性人机验证后执行，避免攻击者绕过验证直接把本站当签名代理。
import { json } from './_lib.js';

export async function onRequestPost() {
  return json(410, {
    ok: false,
    error: '该接口已停用，请先通过人机验证后使用固件查询获取签名链接',
  });
}

export async function onRequestOptions() {
  return json(204, {});
}
