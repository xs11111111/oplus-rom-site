// OPLUS ROM 查询前端
// 左：品牌（横向）→ 机型（竖直靠左）
// 右：版本详情 → 点击获取链接 → 人机验证 → 自动显示最终链接
(function () {
  "use strict";
  var SERVER = "";
  var dataCache = {};
  var metaCache = null;
  var curBrand = "";
  var curModel = "";
  var curModelName = "";
  var curVersions = [];
  var captchaPayload = "";
  var captchaWidget = null;
  var pendingDownload = null;
  var titleTimer = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function toast(msg) {
    var t = $("toast"); t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(t._tm);
    t._tm = setTimeout(function () { t.classList.add("hidden"); }, 3200);
  }

  // ---------- 网络容错 ----------
  // Cloudflare Pages 在部署传播/边缘异常时，可能对未就绪的 /api/* 返回首页 HTML，
  // 直接 r.json() 会抛出 "Unexpected token '<'"。这里统一做：解析失败 → 自动重试 → 友好提示。
  async function fetchJson(url, options, retries) {
    if (typeof retries !== "number") retries = 1;
    for (var attempt = 0; attempt <= retries; attempt++) {
      try {
        var r = await fetch(url, options);
        var text = await r.text();
        try {
          return { ok: true, status: r.status, data: JSON.parse(text), raw: text };
        } catch (e) {
          // 非 JSON（通常是部署切换瞬间返回的首页 HTML）→ 短暂等待后重试
          if (attempt < retries) { await new Promise(function (s) { setTimeout(s, 1200); }); continue; }
          return { ok: false, status: r.status, notJson: true, raw: text.slice(0, 120) };
        }
      } catch (e) {
        if (attempt < retries) { await new Promise(function (s) { setTimeout(s, 1200); }); continue; }
        return { ok: false, error: e.message };
      }
    }
  }
  function apiProblemText(res) {
    if (res.notJson) return "服务器暂时不可用（可能正在更新），请稍后重试";
    return "网络错误：" + (res.error || "未知错误");
  }

  // ---------- 数据 ----------
  async function loadMeta() {
    if (metaCache) return metaCache;
    var r = await fetch("data/meta.json");
    if (!r.ok) throw new Error("数据加载失败");
    metaCache = await r.json();
    return metaCache;
  }
  async function loadBrand(brand) {
    if (dataCache[brand]) return dataCache[brand];
    var map = { "OPPO": "oppo.json", "一加": "oneplus.json", "真我": "realme.json",
                "联想": "lenovo.json", "vivo": "vivo.json", "iQOO": "iqoo.json" };
    var r = await fetch("data/" + (map[brand] || "oppo.json"));
    if (!r.ok) throw new Error("数据加载失败");
    var j = await r.json();
    dataCache[brand] = j;
    return j;
  }

  // ---------- 同源 CAP/WASM 验证，仅在点击获取链接后开始 ----------
  function ensureCaptcha() {
    var box = $("dtCaptcha");
    if (!box) return null;
    // 弹窗已显示时再挂载 widget（在 display:none 下初始化会导致验证不生效）
    if (!captchaWidget || captchaWidget.parentNode !== box) {
      if (captchaWidget && captchaWidget.parentNode) {
        try { captchaWidget.parentNode.removeChild(captchaWidget); } catch (e) { }
      }
      captchaPayload = "";
      pendingDownload = null;
      var w = document.createElement("cap-widget");
      w.id = "captcha";
      w.setAttribute("data-cap-api-endpoint", "/api/cap/");
      w.setAttribute("data-cap-worker-count", "2");
      w.setAttribute("data-cap-disable-haptics", "");
      w.setAttribute("data-cap-i18n-initial-state", "点击快速验证");
      w.setAttribute("data-cap-i18n-verifying-label", "正在快速验证…");
      w.setAttribute("data-cap-i18n-solved-label", "验证通过");
      w.setAttribute("data-cap-i18n-error-label", "验证失败，点击重试");
      w.addEventListener("solve", function (e) {
        if (captchaWidget !== w || !w.isConnected) return;
        captchaPayload = String((e.detail && e.detail.token) || "");
        syncCaptchaState();
        var next = pendingDownload;
        pendingDownload = null;
        if (next && captchaPayload) next();
      });
      w.addEventListener("reset", function () {
        if (captchaWidget !== w) return;
        captchaPayload = "";
        syncCaptchaState();
      });
      w.addEventListener("error", function () {
        if (captchaWidget !== w) return;
        captchaPayload = "";
        var btn = $("dtGet");
        if (btn) { btn.disabled = false; btn.textContent = "重试验证"; }
        syncCaptchaState();
        var status = $("dtState");
        if (status) status.textContent = "验证未完成，请点击验证重试";
      });
      captchaWidget = w;
      box.appendChild(captchaWidget);
    }
    syncCaptchaState();
    return captchaWidget;
  }
  function syncCaptchaState() {
    var st = $("dtState");
    if (!st) return;
    if (captchaPayload) {
      st.textContent = "人机验证已通过 ✓（本次有效）";
      st.className = "captcha-state ok";
    } else {
      st.textContent = pendingDownload ? "请完成人机验证，通过后自动显示链接" : "点击获取链接后进行人机验证";
      st.className = "captcha-state";
    }
  }

  // ---------- 品牌（横向） ----------
  async function initBrands() {
    try {
      var meta = await loadMeta();
      var upd = $("updatedAt");
      if (upd) upd.textContent = "数据更新时间：" + (meta["生成时间"] || "");
      var brands = meta["品牌"] || {};
      var box = $("brandList"); box.innerHTML = "";
      Object.keys(brands).forEach(function (b) {
        var st = brands[b] || {};
        var el = document.createElement("div");
        el.className = "brand-item";
        el.setAttribute("data-brand", b);
        el.innerHTML = '<span class="bi-name">' + esc(b) + '</span>' +
                       '<span class="bi-stat">' + (st["机型数"] || 0) + '</span>';
        el.onclick = function () { selectBrand(b); };
        box.appendChild(el);
      });
      $("footBrands").textContent = Object.keys(brands).join(" · ");
      var first = Object.keys(brands)[0];
      if (first) selectBrand(first);
    } catch (e) {
      $("brandList").innerHTML = '<div class="loading">加载失败：' + esc(e.message) + '</div>';
    }
  }

  async function selectBrand(b) {
    curBrand = b; curModel = ""; curModelName = ""; curVersions = [];
    Array.prototype.forEach.call(document.querySelectorAll(".brand-item"), function (el) {
      el.classList.toggle("active", el.getAttribute("data-brand") === b);
    });
    $("versionList").innerHTML = "";
    $("contentHead").textContent = "请在左侧选择机型";
    $("modelList").innerHTML = '<div class="loading">加载机型中…</div>';
    $("modelCount").textContent = "";
    try {
      var d = await loadBrand(b);
      renderModels(d["机型"] || [], d["版本"] || []);
    } catch (e) {
      $("modelList").innerHTML = '<div class="loading">加载机型失败：' + esc(e.message) + '</div>';
    }
  }

  // ---------- 机型（竖直、靠左） ----------
  function renderModels(models, versions) {
    var box = $("modelList");
    var recordsByModel = Object.create(null), versionCounts = Object.create(null);
    (versions || []).forEach(function (v) {
      var code = String(v["型号"] || "").toUpperCase();
      (recordsByModel[code] || (recordsByModel[code] = [])).push(v);
    });
    Object.keys(recordsByModel).forEach(function (code) {
      versionCounts[code] = groupVersions(recordsByModel[code]).length;
    });
    $("modelCount").textContent = models.length + " 个";
    function paint(list) {
      box.innerHTML = "";
      if (!list.length) { box.innerHTML = '<div class="loading">没有匹配的机型</div>'; return; }
      list.forEach(function (m) {
        var el = document.createElement("div");
        el.className = "model-item";
        el.setAttribute("data-model", String(m["型号"] || ""));
        el.innerHTML = '<div class="mi-name">' + esc(m["机型"] || "") + '</div>' +
                       '<div class="mi-sub">' + esc(m["型号"] || "") + " · " + (versionCounts[String(m["型号"] || "").toUpperCase()] || 0) + " 个版本</div>";
        el.onclick = function () { selectModel(m["型号"] || "", m["机型"] || ""); };
        box.appendChild(el);
      });
    }
    paint(models);
    var search = $("modelSearch");
    search.value = "";
    search.oninput = function () {
      var q = this.value.trim().toLowerCase();
      if (!q) { paint(models); return; }
      paint(models.filter(function (m) {
        return String(m["机型"] || "").toLowerCase().indexOf(q) >= 0 ||
               String(m["型号"] || "").toLowerCase().indexOf(q) >= 0;
      }));
    };
  }

  // ---------- 版本（同版本聚合，尾部类型可点击） ----------
  // 去掉尾部日期/时间戳
  function stripTail(s) {
    return String(s || "").trim().replace(/[_-](?:\d{14}|\d{12}|\d{10}|\d{6})$/, "");
  }
  // 去掉前导型号前缀（OPD2101_ / PEEM00_ / PGFM10_ / PHK110_ / PJD110_ ...）
  function stripModelPrefix(s) {
    // 支持 OPD2101_ / PHK110_ / PEEM00_ / PEEM00FLU_ / PGP110Ovt_ 等变体（大小写不敏感）
    var value = String(s || "").trim(), previous;
    // 来源可能重复拼接型号和 UI 标签，例如 RMX3708_UI RMX3708_16...。
    // 仅规范显示/分组，原记录和查询使用的版本串完整保留。
    do {
      previous = value;
      value = value.replace(/^(?:realme[\s_-]*UI|真我[\s_-]*UI|UI)[\s:：_-]+/i, "")
        .replace(/^[A-Za-z]{2,6}\d{2,5}[A-Za-z]{0,5}[_-]/i, "").trim();
    } while (value !== previous);
    return value.replace(/^(\d+)_([A-Z])\./i, "$1.$2.");
  }
  // 识别型号变体（FLU = 摄影师版）
  function variantOf(rec) {
    var s = (String((rec && rec["版本"]) || "") + "|" + String((rec && rec["OTA版本"]) || "")).toUpperCase();
    if (/[A-Z]{2,6}\d{2,5}FLU/.test(s) || /_FLU|FLU_/.test(s)) return "FLU";        // 摄影师版
    if (/[A-Z]{2,6}\d{2,5}OVT/.test(s) || /_OVT|OVT_/.test(s)) return "OVT";        // 定制版（CN01Mxxx）
    return "";
  }
  // 规范化 key：去掉型号前缀/日期后缀/(CN01)，但**保留变体标识**（避免把不同变体合并）
  function baseVerKey(s) {
    var v = stripModelPrefix(stripTail(s));
    // 无后缀与标准 CN01 可合并，其余渠道/补丁标识保留，避免混包。
    v = v.replace(/（/g, "(").replace(/）/g, ")").replace(/\(CN01\)$/i, "");
    return v.toLowerCase();
  }
  function normVer(s, rec) {
    var k = baseVerKey(s);
    var vv = variantOf(rec);
    return (vv ? vv + "|" : "") + k;
  }
  // 显示用版本号：去掉型号前缀和日期后缀，保留 (CN01) 这类标识
  function displayVer(s) {
    return stripModelPrefix(stripTail(s));
  }
  function groupVersions(list) {
    var map = Object.create(null), order = [];
    list.forEach(function (v) {
      var k = normVer(v["版本"], v);
      if (!k || k === "|") k = "ota:" + String(v["OTA版本"] || "") + "|" + String(v["版本"] || "") + "|" + variantOf(v);
      if (!map[k]) { map[k] = []; order.push(k); }
      map[k].push(v);
    });
    return order.map(function (k) { return map[k]; });
  }

  async function selectModel(model, name) {
    curModel = model; curModelName = name;
    Array.prototype.forEach.call(document.querySelectorAll(".model-item"), function (el) {
      el.classList.toggle("active", el.getAttribute("data-model") === model);
    });
    try {
      var d = await loadBrand(curBrand);
      curVersions = (d["版本"] || []).filter(function (v) {
        return String(v["型号"] || "").toUpperCase() === String(model).toUpperCase();
      });
      renderVersions();
    } catch (e) { toast("加载版本失败：" + e.message); }
  }

  function renderVersions() {
    var box = $("versionList");
    box.innerHTML = "";
    var groups = groupVersions(curVersions);
    // 统计同一版本号下存在的变体（用于标注「标准版 / 摄影师版」）
    var variantMap = {};
    groups.forEach(function (g) {
      var bk = baseVerKey(g[0]["版本"]);
      if (!variantMap[bk]) variantMap[bk] = {};
      variantMap[bk][variantOf(g[0]) || "STD"] = true;
    });
    $("contentHead").innerHTML = '<b>' + esc(curModelName) + '</b> <span class="ch-sub">' + esc(curModel) +
      " · " + groups.length + ' 个版本（点击尾部「线刷包 / 卡刷包」查看详情与链接）</span>';
    if (!groups.length) {
      box.innerHTML = '<div class="loading">该机型暂无版本记录</div>';
      return;
    }
    // 版本列表排序：按版本号数字段降序（新版本在前，保证连贯）
    function verRank(g) {
      var v = String((g[0] || {})["版本"] || "");
      var m = v.match(/\d+\.\d+\.\d+(?:\.\d+)?/);
      if (m) return m[0].split(".").map(function (x) { return parseInt(x, 10); });
      var m2 = v.match(/(\d+)[_\.]([A-Z])\.(\d+)/);           // 11.F.32 形式
      if (m2) return [parseInt(m2[1], 10), m2[2].charCodeAt(0) - 65, parseInt(m2[3], 10)];
      return [0, 0, 0];
    }
    groups.sort(function (a, b) {
      var ra = verRank(a), rb = verRank(b);
      var nseg = Math.max(ra.length, rb.length);
      for (var i = 0; i < nseg; i++) {
        if ((ra[i] || 0) !== (rb[i] || 0)) return (rb[i] || 0) - (ra[i] || 0);
      }
      // 同一版本号排序：标准版 → 定制版(Ovt) → 摄影师版(FLU)
      function vorder(g) {
        var v = variantOf(g[0]);
        return v === "OVT" ? 1 : v === "FLU" ? 2 : 0;
      }
      return vorder(a) - vorder(b);
    });

    groups.forEach(function (g) {
      var el = document.createElement("div");
      el.className = "version-item";
      // 主版本：优先不带日期后缀，取最长（最完整），并统一去掉型号前缀
      var cands = g.map(function (v) { return String(v["版本"] || ""); }).filter(Boolean);
      var noDate = cands.filter(function (s) { return !/[_-]\d{6}$/.test(s); });
      var pool = (noDate.length ? noDate : cands).slice();
      pool.sort(function (a, b) { return b.length - a.length; });
      var main = displayVer(pool[0] || "");

      // 按类型分组（线刷包 / 卡刷包）
      var byType = {};
      g.forEach(function (v) {
        var t = String(v["类型"] || "").trim() || "其他";
        (byType[t] = byType[t] || []).push(v);
      });
      var order = Object.keys(byType).sort(function (a, b) {
        var wa = a.indexOf("线刷") >= 0 ? 0 : a.indexOf("卡刷") >= 0 ? 1 : 2;
        var wb = b.indexOf("线刷") >= 0 ? 0 : b.indexOf("卡刷") >= 0 ? 1 : 2;
        return wa - wb;
      });
      var chips = order.map(function (t) {
        var cls = t.indexOf("线刷") >= 0 ? "flash" : t.indexOf("卡刷") >= 0 ? "card" : "other";
        return '<button class="type-chip ' + cls + '">' + esc(t) + '</button>';
      }).join("");

      // 变体标识：摄影师版（FLU）/ 与其并存时的标准版
      var variant = "";
      var vv = variantOf(g[0]);
      var bk = baseVerKey(g[0]["版本"]);
      var vm = variantMap[bk] || {};
      var others = Object.keys(vm).filter(function (k) { return k !== (vv || "STD"); });
      if (vv === "FLU") variant = "摄影师版";
      else if (vv === "OVT") variant = "定制版";
      else if (others.length) variant = "标准版";

      el.innerHTML = '<div class="vi-name">' + esc(main) +
                       (variant ? '<span class="vi-tag">' + esc(variant) + '</span>' : "") +
                     '</div>' +
                     '<div class="vi-types">' + chips + '</div>';
      Array.prototype.slice.call(el.querySelectorAll(".type-chip")).forEach(function (btn, i) {
        var t = order[i];
        btn.onclick = function (ev) { ev.stopPropagation(); openDetail(byType[t], t); };
      });
      box.appendChild(el);
    });
  }

  // ---------- 弹窗：详细信息 + 人机验证 + 获取链接 ----------
  function openModal() { $("modal").classList.remove("hidden"); }
  function closeModal() { pendingDownload = null; captchaPayload = ""; captchaWidget = null; $("modal").classList.add("hidden"); $("modalBody").innerHTML = ""; }

  function openDetail(recs, type) {
    if (!recs || !recs.length) return;
    var rec = recs[0];
    var isFlash = String(type).indexOf("线刷") >= 0;
    $("modalTitle").innerHTML = '<span class="badge ' + (isFlash ? "flash" : "card") + '">' + esc(type) + '</span>' +
      '<span class="mt-model">' + esc(rec["机型"] || "") + " · " + esc(rec["型号"] || "") + '</span>';

    var rows = '<div class="d-rows">';
    if (rec["机型"]) rows += "<div>机型：<b>" + esc(rec["机型"]) + "</b></div>";
    if (rec["型号"]) rows += "<div>型号：<b>" + esc(rec["型号"]) + "</b></div>";
    if (rec["类型"]) rows += "<div>类型：<b>" + esc(rec["类型"]) + "</b></div>";
    if (rec["版本"]) rows += "<div>版本：<b>" + esc(displayVer(rec["版本"])) + "</b></div>";
    if (rec["OTA版本"]) rows += "<div>OTA版本：<b>" + esc(rec["OTA版本"]) + "</b></div>";
    if (rec["安全补丁"]) rows += "<div>安全补丁：<b>" + esc(rec["安全补丁"]) + "</b></div>";
    if (rec["地区"]) rows += "<div>地区：<b>" + esc(rec["地区"]) + "</b></div>";
    rows += "</div>";

    $("modalBody").innerHTML =
      rows +
      '<div class="dt-captcha hidden" id="dtCaptcha"></div>' +
      '<div class="dt-actions">' +
        '<button class="btn primary" id="dtGet">获取链接</button>' +
        '<span class="captcha-state" id="dtState">点击获取链接后进行人机验证</span>' +
      '</div>' +
      '<div class="dt-links" id="dtLinks"></div>';

    openModal();
    $("dtGet").onclick = function () { fetchLinks(recs, type); };
  }

  async function fetchLinks(recs, type) {
    var out = $("dtLinks");
    var btn = $("dtGet");
    if (!captchaPayload) {
      $("dtCaptcha").classList.remove("hidden");
      var widget = ensureCaptcha();
      pendingDownload = function () { fetchLinks(recs, type); };
      btn.disabled = true;
      btn.textContent = "正在验证…";
      syncCaptchaState();
      customElements.whenDefined("cap-widget").then(function () {
        if (captchaWidget === widget && widget.isConnected && pendingDownload) return widget.solve();
      }).catch(function () {
        if (captchaWidget !== widget || !widget.isConnected) return;
        btn.disabled = false;
        btn.textContent = "重试验证";
        $("dtState").textContent = "验证未完成，请重试";
      });
      return;
    }
    var versions = [];
    recs.forEach(function (v) {
      [v["版本"], v["OTA版本"], v["版本名"], v["文件名"]].forEach(function (x) {
        if (x && versions.indexOf(x) < 0) versions.push(x);
      });
    });
    var model = String((recs[0] || {})["型号"] || "");
    btn.disabled = true;
    btn.textContent = "正在获取…";
    $("dtState").textContent = "验证通过，正在获取最终链接…";
    out.innerHTML = '<div class="loading">查询下载链接中…</div>';
    try {
      var res = await fetchJson(SERVER + "/api/link", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: model, versions: versions, type: type, captcha: captchaPayload })
      }, 0);
      if ($("dtLinks") !== out) return;
      if (!res.ok) {
        if (res.notJson) captchaPayload = "";
        resetCaptcha();
        out.innerHTML = '<div class="loading">' + esc(apiProblemText(res)) + '</div>';
        return;
      }
      var r = { status: res.status, ok: res.status >= 200 && res.status < 300 };
      var j = res.data;
      if (r.status === 429) { out.innerHTML = '<div class="loading">服务器繁忙，请稍后再试</div>'; return; }
      if (!j || j.needCaptcha) {
        captchaPayload = "";
        resetCaptcha();
        out.innerHTML = '<div class="loading">' + esc((j && j.error) || "人机验证失效，请重新验证") + '</div>';
        return;
      }
      if (!r.ok || !j.ok) { out.innerHTML = '<div class="loading">查询失败：' + esc((j && j.error) || r.status) + '</div>'; return; }
      renderLinks(j.results || []);
      // 每次获取链接后都重置人机验证（下一次查询需重新验证）
      captchaPayload = "";
      resetCaptcha();
    } catch (e) {
      if ($("dtLinks") === out) out.innerHTML = '<div class="loading">网络错误：' + esc(e.message) + '</div>';
    } finally {
      if ($("dtLinks") === out) {
        resetCaptcha();
        btn.disabled = false;
        btn.textContent = "获取链接";
        if (out.querySelector(".copy-btn")) $("dtState").textContent = "链接已就绪，可直接复制";
      }
    }
  }

  // 重置人机验证组件状态（恢复为「未验证」）
  function resetCaptcha() {
    captchaPayload = "";
    pendingDownload = null;
    try {
      if (captchaWidget && typeof captchaWidget.reset === "function") captchaWidget.reset();
    } catch (e) { }
    var box = $("dtCaptcha");
    if (box) box.classList.add("hidden");
    syncCaptchaState();
  }

  function renderLinks(results) {
    var out = $("dtLinks");
    out.innerHTML = "";
    if (!results.length) {
      out.innerHTML = '<div class="loading">未查询到该版本的链接（可能未收录）</div>';
      return;
    }
    results.forEach(function (r) {
      var item = document.createElement("div");
      item.className = "detail-item";
      item.innerHTML = '<div class="d-head"><span class="badge ' +
        (String(r["类型"] || "").indexOf("卡刷") >= 0 ? "card" : "flash") + '">' + esc(r["类型"] || "") + '</span></div>' +
        '<div class="d-rows"><div>版本：<b>' + esc(displayVer(r["版本"])) + '</b></div>' +
        (r["OTA版本"] ? "<div>OTA版本：<b>" + esc(r["OTA版本"]) + "</b></div>" : "") +
        (r["安全补丁"] ? "<div>安全补丁：<b>" + esc(r["安全补丁"]) + "</b></div>" : "") +
        (r["地区"] ? "<div>地区：<b>" + esc(r["地区"]) + "</b></div>" : "") + '</div>';
      var links = r["链接"] || [];
      if (!links.length) item.innerHTML += '<div class="loading">' +
        esc(r["签名错误"] || "该版本暂无链接") + '</div>';
      links.forEach(function (u, i) {
        var linkBox = document.createElement("div");
        linkBox.style.marginTop = "8px";
        linkBox.innerHTML = '<div class="d-link"><button class="btn primary copy-btn" data-copy="' + esc(u) +
          '">复制</button><div class="c16-url">' + esc(u) + '</div></div>';
        item.appendChild(linkBox);
      });
      out.appendChild(item);
    });
  }

  // ---------- 复制 ----------
  document.addEventListener("click", function (e) {
    var btn = e.target.closest(".copy-btn");
    if (!btn) return;
    var url = btn.getAttribute("data-copy") || "";
    if (!url) return;
    var done = function () { var old = btn.textContent; btn.textContent = "已复制"; setTimeout(function () { btn.textContent = old; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, function () { fallbackCopy(url); done(); });
    } else { fallbackCopy(url); done(); }
  });
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
  }

  // ---------- 初始化 ----------
  $("modalClose").onclick = closeModal;
  $("modal").addEventListener("click", function (e) { if (e.target === $("modal")) closeModal(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeModal(); });
  initBrands();
})();
