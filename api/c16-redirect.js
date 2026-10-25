// 旧 Vercel 签名入口已停用。
// ColorOS 16 链接只能在 /api/link 完成人机验证后于同一次请求中签名。
export default function handler(_req, res) {
  res.status(410).json({
    ok: false,
    error: "此接口已停用，请通过网站查询并完成人机验证"
  });
}
