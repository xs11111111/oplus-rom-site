// 客户端版本强制更新检查：返回服务器当前要求的最新版本号。
// 发布新版流程：更新 DEFAULT_VERSION -> 重新部署 -> 旧版客户端启动即提示"请更新"。
// 也可通过 KV 键 xsroot_version 覆盖（后台/手动设置），优先级高于默认常量。
const DEFAULT_VERSION = "1.0.0";

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

export async function onRequestGet({ env }) {
  try {
    const stored = await env.USERS_KV.get("xsroot_version");
    const version = (stored && stored.trim()) || DEFAULT_VERSION;
    return new Response(JSON.stringify({ ok: true, version }), { status: 200, headers: HEADERS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: true, version: DEFAULT_VERSION }), { status: 200, headers: HEADERS });
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: HEADERS });
}
