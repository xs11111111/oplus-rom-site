# OPLUS ROM 查询网站

OPPO / 一加 / 真我 国行 ROM（卡刷包 / 线刷包）版本链接查询网站。

- 前端：纯静态页面，源码位于 `src/`，部署前生成 `public/` 中的混淆版本
- 数据源：`database/OPLUS全部版本信息_CN_标准格式.json`（数量以生成统计为准）
- 更新：GitHub Actions 每天自动跑 OTA 查询，新版本合并回数据库并重新生成站点数据
- 部署：Cloudflare Pages + 独立 Durable Object 会话 Worker

## 目录结构

```
├── public/                  # 网站静态文件（Vercel 输出目录）
│   ├── index.html
│   ├── style.css
│   ├── app.js                 # 构建生成的压缩混淆文件（不要直接编辑）
│   └── data/                # 按品牌分片数据（meta/oppo/oneplus/realme.json）
├── database/
│   └── OPLUS全部版本信息_CN_标准格式.json   # 主数据库（每日更新）
├── ota/
│   ├── oplus_query.py       # OTA 查询核心（realme-ota 官方接口）
│   ├── update_daily.py      # 每日更新脚本（种子+链式查询、合并去重）
│   ├── requirements.txt     # OTA 更新依赖（仅 Actions 使用，不影响 Vercel 静态识别）
│   └── last_update.json     # 最近一次更新统计（运行后生成）
├── tools/
│   └── build_site_data.py   # 数据库 -> 网站分片数据
├── .github/workflows/daily-update.yml  # 每日自动更新
└── vercel.json
```

## 部署

推送到 `main` 后，`.github/workflows/deploy.yml` 会先安装依赖、执行审计和测试，
随后依次部署 `xsroot-session` 会话 Worker 与 `oplus-rom-site` Pages 项目。

GitHub Actions 需要配置 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。
Pages 项目的敏感值必须使用 Cloudflare Secret 保存，至少包括：
`DB_ENC_KEY`、`PUB_API_KEY`、`ALTCHA_HMAC_KEY`、`DL_123_KEY` 和
`DEEPSEEK_API_KEY`。任何密钥都不得提交到仓库。

管理后台中的 DeepSeek 助手只通过服务端 `/api/admin/ai` 调用 API；浏览器不会接触密钥。
当前建议的便记入口是 ROM 站 `xsrom.pages.dev`、视频站 `xsmedia.pages.dev`。
Pages 默认域名是否可创建必须由 Cloudflare 在登录状态下最终确认；绑定前保留现有生产域名。

## 每日更新

### 本地目录整合 / 最终链接复制（2026-10-31）

- ColorOS 16/17 问题清单中的 291 个既有 `downloadCheck` 入口已复核实际单字节下载；203 个国行卡刷版本通过，其中新增 74 条、更新 120 个已有版本、9 个无需修改。仅保存原始入口，未把临时签名直链写入库。补录记录见 `ota/verified_downloadcheck_import_20261031.json`。
- 以原始 317 个问题版本为范围，尚有 114 个缺少有效卡刷入口（OPPO 48、一加 9、真我 57）；逐项清单见 `ota/downloadcheck_remaining_20261031.json`。这是指定清单的未解决数量，不代表整个网站的固件缺失数。
- 按用户确认的卡刷类型补录 `直链结果_最终.json`：365 条非 16/17 国行记录中，357 条通过官方直链单字节 Range 校验并加入卡刷库；8 条返回 404，保留在 `ota/direct_card_import_20261031.json` 待补。已有 OTA 版本及补丁字段沿用来源，来源为空时保持为空。
- 两份 `oneplus_ota_final.json` 按校验和保存到 `ota/sources/local_catalogs/`，国行合并到网站库，海外按地区独立归档。
- `ota/extract_catalog_meta.py` 用 HTTP Range 读取固件元数据并缓存真实 OTA 版本，未取得版本时保留明确状态；显示版本号不冒充 OTA 种子。
- `OTA_MAX_SEEDS=0` 会遍历全部真实 OTA 种子；`OTA_MAX_SECONDS=0` 不设本轮时间截止。查询仍保持公开更新通道，且保留原始成功查询型号。
- 网页链接结果仅提供复制按钮。ColorOS 16/17 的 `downloadCheck` 均由服务端发送 `HEAD`、`userid: oplus-ota|`，只返回最终包链接，不向浏览器下发中转地址。
- 普通直链不再重复 HEAD；相同签名请求合并，成功结果短时缓存，外部请求有超时。签名失败时不回退到原始 `downloadCheck`。
- 下载查询优先读取 32 个 AES-GCM 分桶之一，并在 Worker 内短时缓存，不再每次下载、解密和扫描整份数据库。旧整库接口与回退保留，新增分桶不包含海外数据。

### 零版本机型发现 / 型号屏蔽（2026-10-31）

- `config/site-model-policy.json` 保存用户要求移除的 29 个型号。构建脚本与 API 读取同一份规则，改名、出现新固件或每日同步均不会让它们重新出现；手表、手环也不展示。
- `ota/discover_pending.py` 为其余国行零版本机型按型号生成 A/C/F/H/J 分支查询候选，并尝试官方 OTA 接口。
- 候选仅保存在 `ota/generated_candidates_CN.json`，不混入真实固件或 `ota_seeds.json`。接口返回真实 OTA 版本和官方包链接后才入库，并进入每日链式更新。
- 无有效返回的型号仍待后续每日重试；网络异常与无公开更新分别记录在 `ota/pending_discovery.json`。
- 国行每日链式查询在旧接口无结果或失败时，先尝试同地区 v6，避免漏掉只在新版接口公开的型号。

### Daniel OTA Catalog + CAP 快速验证（2026-10-31）

- 每日从 `https://roms.danielspringer.at/api/ota.php` 同步全部可用固件历史。
  小米、红米、POCO 在导入阶段即排除，缓存也不保存这些品牌。
- CN 固件与真实 OTA 种子合并到网站国行库；其他地区按型号/地区分别归档、查询，绝不加入公开目录或网站查询库。
  原有卫星通信版、运营商版、手表隐藏规则持续生效。
- `ota/sync_daniel.py` 支持 ETag/304；网络临时不可用时保留经过品牌筛选的本地缓存。
  导入统计见 `ota/daniel_sync.json`，数据去重并补全安全补丁、MD5、大小和原始 downloadCheck 链接。
- 网站下载验证改为自托管 CAP（固定版本 widget/core/WASM），所有资源从本站加载。
  点击“获取链接”后才显示并开始验证；验证通过后自动获取并显示最终链接，无需再次点击。
- CAP 挑战有 HMAC 签名、三分钟时效和来源绑定；兑换防重放及下载票据消费在 Durable Object 中串行校验。
  一张验证票据只能查询一次，工具登录认证与下载限流保留。
- `npm run build:js` 同时生成 CAP 服务端打包文件和前端资源。Pages 需要 `nodejs_compat`。
  可设置独立 Secret `CAP_SECRET`；迁移期间安全复用现有服务端密钥，不在浏览器暴露。

### 国行展示 / 海外 Git 归档（2026-10-30）

- 每天北京时间 06:00（GitHub 调度可能延迟）同步 `chlink2025/oplusrom` 全部地区的机型、历史链接和 OTA 种子。
- `KHwang9883/MobileModels` 的 OPPO、真我国行/海外及一加完整型号列表每天同步，新增型号自动纳入机型目录。
- 国行版本库：`database/OPLUS全部版本信息_CN_标准格式.json`；全部国行机型目录：`database/OPLUS机型目录_CN.json`。
- 海外版本库：`database/OPLUS全部版本信息_海外_标准格式.json`；全部海外机型目录：`database/OPLUS机型目录_海外.json`。两者只在 Git 维护，**不复制到 public、不加入网站服务端查询库**。
- 有真实 OTA 种子的机型按地区分别进行每日链式查询（`OTA_SCOPE=CN` / `OTA_SCOPE=overseas`）；没有种子的国行机型每天按型号生成查询候选，官方接口或上游返回真实种子后自动转入链式查询，不会伪造固件版本或下载链接。
- 数据先提交至 Git，然后上传 KV / 发布网站，发布失败不会丢失当天归档。EdgeOne 故障不阻塞 Cloudflare 发布。
- 网站静态目录、服务端合并库和 API 均过滤海外记录；网站中新加入且尚无固件的国行型号显示“暂无版本记录”。
- 网站同时隐藏卫星通信版、移动/联通/电信等运营商版本和所有手表；原始数据仍在 Git 中每日维护，正常手机、平板和其他主题版本不受影响。此规则在构建和 API 层共同执行，避免更新后重新出现。
- 上游快照提交和数量见 `ota/upstream_sync.json`；查询统计见 `ota/last_update.json`、`ota/last_update_overseas.json`。
- 如官方查询接口故障或拒绝请求，统计会标明异常并保留历史数据；没有可用种子不能保证每天取得该型号的新固件。

```bash
python ota/sync_upstream.py
python ota/sync_model_catalog.py
OTA_SCOPE=overseas python ota/update_daily.py
python tools/build_site_data.py
python tools/build_server_db.py
```

- GitHub Actions 每天 06:00（北京时间）自动运行 `ota/update_daily.py`
- 逻辑：以数据库已有 OTA 版本为种子，取最新版本链式查询 → 查到新版本继续查，
  查不到换下一个种子版本 → 新版本（同链接/同版本去重）合并回数据库 →
  重新生成 `public/data/*.json` → 自动提交推送 → Vercel 自动重新部署
- 也可在 Actions 页面手动点击 **Run workflow** 立即更新
- 更新统计见 `ota/last_update.json`

## 本地运行

```bash
pip install -r ota/requirements.txt

# 1) 每日更新（查询 OTA 并合并新版本）
python ota/update_daily.py

# 2) 重新生成网站数据
python tools/build_site_data.py

# 3) 本地预览（public 目录即网站内容）
python -m http.server 8000 -d public
```

前端源码位于 `src/app.js`。修改后先运行 `npm install`，再运行
`npm run build:js`，部署目录 `public/` 中只保留生成后的混淆版本。
浏览器端代码无法真正加密；混淆仅用于提高复制成本，鉴权、签名、限流和数据密钥必须始终留在服务端。

## 数据说明

同一机型的版本展示会去掉重复型号、UI 标签和文件日期，同版本的线刷包、卡刷包在同一行列出；侧栏与版本列表均按合并后的数量显示。原始版本串继续用于查询链接，摄影师版、定制版及不同渠道/补丁标识分别显示。

- 品牌：OPPO / 一加 / 真我（国行）
- 类型：卡刷包 / 线刷包
- 链接：部分卡刷包（ColorOS16 等）下载时需带 `userid: oplus-ota|` 请求头，
  网页端如遇 403 请使用工具（ROOT 工具 / OTA 查询工具）内下载

## 数据维护规则（重要）

- **以后所有数据添加/修改一律直接改网站仓库的数据库**：
  `database/OPLUS全部版本信息_CN_标准格式.json`（这是网站的唯一数据源，每天 06:00 由 GitHub Actions 自动更新维护）
- **禁止使用本地 `F:\真我\bin\固件链接整合\00_汇总` 下的数据库**——本地库不会自动更新，改它不会同步到网站。
- 改完数据库后必须重新生成网站分片数据：`python tools/build_site_data.py`
- 再提交推送 GitHub（main），并部署 Cloudflare Pages（`wrangler pages deploy public --project-name oplus-rom-site --branch main`），
  同时把数据库上传到 KV（namespace `8f8892fd9545436c9c7b04f965c91db3`，key `xsroot_db_v1`）供 /api/db 与 ROOT 工具使用。
- 只存**原始链接**（如 `component-ota-cn.allawntech.com/downloadCheck?...`）；带签名的 gauss 链接有时效，网站在人机验证通过后的同一次 `/api/link` 请求中实时签名并直接返回，旧 `/api/c16-redirect` 入口已关闭，避免绕过验证滥用。
