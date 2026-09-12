// OPLUS ROM 查询前端（两栏版）
// 左：品牌（最上方）→ 点击后展开该品牌全部机型（竖直向下）
// 右：选中机型的版本列表 → 双击版本查看下载链接（免登录）
(function () {
  "use strict";
  var SERVER = "";
  var dataCache = {};
  var metaCache = null;
  var curBrand = "";
  var curModel = "";
  var curModelName = "";
  var curVersions = [];
  var curRow = null;
  var captchaPayload = "";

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

  // ---------- 数据加载 ----------
  async function loadMeta() {
    if (metaCache) return metaCache;
    var r = await fetch("data/meta.json");
    if (!r.ok) throw new Error("数据加载失败");
    metaCache = await r.json();
    return metaCache;
  }

  async function loadBrand(brand) {
    if (dataCache[brand]) return dataCache[brand];
    var map = { "OPPO": "oppo.json", "一加": "oneplus.json", "真我": "realme.json", "联想": "lenovo.json" };
    var r = await fetch("data/" + (map[brand] || "oppo.json"));
    if (!r.ok) throw new Error("数据加载失败");
    var j = await r.json();
    dataCache[brand] = j;
    return j;
  }

  // ---------- 人机验证（ALTCHA） ----------
  function initCaptcha() {
    var w = $("captcha");
    var box = $("captchaBox");
    var st = $("captchaState");
    if (!w || !st) return;
    function sync() {
      var v = "";
      try { v = w.value || ""; } catch (e) { v = ""; }
      if (v) captchaPayload = v;
      if (captchaPayload) {
        st.textContent = "人机验证已通过 ✓（5 分钟内有效）";
        st.className = "captcha-state ok";
      } else {
        st.textContent = "首次查询前请完成人机验证（点击开始验证）";
        st.className = "captcha-state";
      }
    }
    w.addEventListener("verified", function (e) {
      var p = "";
      try { p = (e && e.detail && (e.detail.payload || e.detail)) || w.value || ""; } catch (err) { p = ""; }
      if (p) captchaPayload = String(p);
      sync();
    });
    w.addEventListener("expired", function () { captchaPayload = ""; sync(); });
    w.addEventListener("error", function () { sync(); });
    setTimeout(sync, 800);
    setInterval(sync, 2000);
  }

  // ---------- 左侧：品牌 ----------
  async function initBrands() {
    try {
      var meta = await loadMeta();
      $("updatedAt").textContent = "数据更新时间：" + (meta["生成时间"] || "");
      var brands = meta["品牌"] || {};
      var box = $("brandList"); box.innerHTML = "";
      Object.keys(brands).forEach(function (b) {
        var st = brands[b] || {};
        var el = document.createElement("div");
        el.className = "brand-item";
        el.setAttribute("data-brand", b);
        el.innerHTML = '<span class="bi-name">' + esc(b) + '</span>' +
                       '<span class="bi-stat">' + (st["机型数"] || 0) + ' 机型</span>';
        el.onclick = function () { selectBrand(b); };
        box.appendChild(el);
      });
      $("footBrands").textContent = Object.keys(brands).join(" · ");
      // 默认选中第一个品牌，直接展开机型
      var first = Object.keys(brands)[0];
      if (first) selectBrand(first);
    } catch (e) {
      $("brandList").innerHTML = '<div class="loading">加载失败：' + esc(e.message) + '</div>';
    }
  }

  async function selectBrand(b) {
    curBrand = b; curModel = ""; curModelName = ""; curVersions = []; curRow = null;
    Array.prototype.forEach.call(document.querySelectorAll(".brand-item"), function (el) {
      el.classList.toggle("active", el.getAttribute("data-brand") === b);
    });
    $("versionList").innerHTML = "";
    $("detailPanel").classList.add("hidden");
    $("contentHead").textContent = "请在左侧选择机型";
    $("modelList").innerHTML = '<div class="loading">加载机型中…</div>';
    $("modelCount").textContent = "";
    try {
      var d = await loadBrand(b);
      var models = d["机型"] || [];
      renderModels(models);
    } catch (e) {
      $("modelList").innerHTML = '<div class="loading">加载机型失败：' + esc(e.message) + '</div>';
    }
  }

  // ---------- 左侧：机型（竖直向下） ----------
  function renderModels(models) {
    var box = $("modelList");
    $("modelCount").textContent = models.length + " 个";
    function paint(list) {
      box.innerHTML = "";
      if (!list.length) { box.innerHTML = '<div class="loading">没有匹配的机型</div>'; return; }
      list.forEach(function (m) {
        var el = document.createElement("div");
        el.className = "model-item";
        el.setAttribute("data-model", String(m["型号"] || ""));
        el.innerHTML = '<div class="mi-name">' + esc(m["机型"] || "") + '</div>' +
                       '<div class="mi-sub">' + esc(m["型号"] || "") + " · " + (m["版本数"] || 0) + " 个版本</div>";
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

  // ---------- 右侧：版本列表 ----------
  async function selectModel(model, name) {
    curModel = model; curModelName = name; curRow = null;
    Array.prototype.forEach.call(document.querySelectorAll(".model-item"), function (el) {
      el.classList.toggle("active", el.getAttribute("data-model") === model);
    });
    $("detailPanel").classList.add("hidden");
    try {
      var d = await loadBrand(curBrand);
      curVersions = (d["版本"] || []).filter(function (v) {
        return String(v["型号"] || "").toUpperCase() === String(model).toUpperCase();
      });
      renderVersions();
    } catch (e) { toast("加载版本失败：" + e.message); }
  }

  // 版本号规范化：用于把「卡刷包 / 线刷包」等同版本记录合并显示
  // OPD2101_13.1.0.196(CN01)_240715 -> 13.1.0.196
  // PJD110_16.0.0.201(CN01)        -> 16.0.0.201
  function normVer(s) {
    s = String(s || "").trim();
    if (!s) return "";
    s = s.replace(/[_-]\d{12,}$/, "");                 // 去掉尾部时间戳 _202407151832
    s = s.replace(/[_-]\d{6}$/, "");                   // 去掉尾部日期 _240715
    s = s.replace(/^[A-Z]{2,5}\d{3,4}[_-]/, "");        // 去掉型号前缀 OPD2101_ / PHK110_
    s = s.replace(/[（(][A-Za-z0-9]{2,6}[)）]$/, "");    // 去掉 (CN01)
    return s.toLowerCase();
  }

  // 同一「规范化版本号」+ 同型号 的记录聚合成一条
  function groupVersions(list) {
    var map = {}, order = [];
    list.forEach(function (v) {
      var k = normVer(v["版本"]);
      if (!k) k = "ota:" + String(v["OTA版本"] || "") + "|" + String(v["版本"] || "");
      if (!map[k]) { map[k] = []; order.push(k); }
      map[k].push(v);
    });
    return order.map(function (k) { return map[k]; });
  }

  function renderVersions() {
    var box = $("versionList");
    box.innerHTML = "";
    var groups = groupVersions(curVersions);
    $("contentHead").innerHTML = '<b>' + esc(curModelName) + '</b> <span class="ch-sub">' + esc(curModel) +
      " · " + groups.length + ' 个版本（双击版本查看下载链接）</span>';
    if (!groups.length) {
      box.innerHTML = '<div class="loading">该机型暂无版本记录</div>';
      return;
    }
    groups.forEach(function (g) {
      var el = document.createElement("div");
      el.className = "version-item";
      var types = [];
      g.forEach(function (v) {
        var t = String(v["类型"] || "").trim();
        if (t && types.indexOf(t) < 0) types.push(t);
      });
      // 主版本：优先不带日期后缀的写法，再取最长的（最完整，如 OPD2101_13.1.0.196(CN01)）
      var cands = g.map(function (v) { return String(v["版本"] || ""); }).filter(Boolean);
      var noDate = cands.filter(function (s) { return !/[_-]\d{6}$/.test(s); });
      var pool = (noDate.length ? noDate : cands).slice();
      pool.sort(function (a, b) { return b.length - a.length; });
      var main = pool[0] || "";
      // 类型文字放条目尾部：两者都有→"线刷包和卡刷包"；只有一种→"卡刷包"/"线刷包"
      var hasCard = types.some(function (x) { return x.indexOf("卡刷") >= 0; });
      var hasFlash = types.some(function (x) { return x.indexOf("线刷") >= 0; });
      var typeText = hasCard && hasFlash ? "线刷包和卡刷包"
                   : hasFlash ? "线刷包"
                   : hasCard ? "卡刷包"
                   : (types[0] || "");
      el.innerHTML = '<div class="vi-name">' + esc(main) + '</div>' +
        '<div class="vi-sub"><span class="vi-hint">双击查看下载链接</span>' +
        '<span class="vi-types">' + esc(typeText) + '</span></div>';
      el.ondblclick = function () { showDetail(g, el); };
      el.onclick = function () {
        Array.prototype.forEach.call(document.querySelectorAll(".version-item"), function (x) { x.classList.remove("active"); });
        el.classList.add("active");
      };
      box.appendChild(el);
    });
  }

  // ---------- 双击版本 → 下载链接信息（聚合组：含卡刷/线刷等全部链接） ----------
  async function showDetail(group, el) {
    var recs = Array.isArray(group) ? group : [group];
    curRow = recs[0] || null;
    Array.prototype.forEach.call(document.querySelectorAll(".version-item"), function (x) { x.classList.remove("active"); });
    if (el) el.classList.add("active");
    var panel = $("detailPanel");
    panel.innerHTML = '<div class="loading">查询下载链接中…</div>';
    panel.classList.remove("hidden");

    var versions = [];
    recs.forEach(function (v) {
      [v["版本"], v["OTA版本"], v["版本名"], v["文件名"]].forEach(function (x) {
        if (x && versions.indexOf(x) < 0) versions.push(x);
      });
    });
    var model = String((recs[0] || {})["型号"] || "");
    if (!captchaPayload) {
      toast("请先完成人机验证");
      var cb = $("captchaBox");
      if (cb) {
        cb.classList.add("hl");
        cb.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(function () { cb.classList.remove("hl"); }, 2600);
      }
      panel.classList.add("hidden");
      panel.innerHTML = "";
      return;
    }
    try {
      var r = await fetch(SERVER + "/api/link", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: model, versions: versions, altcha: captchaPayload })
      });
      var j = await r.json();
      if (r.status === 429) { panel.innerHTML = '<div class="loading">同一 IP 每小时最多获取 30 条链接，请稍后再试</div>'; return; }
      if (j && j.needCaptcha) {
        captchaPayload = "";
        panel.innerHTML = '<div class="loading">' + esc(j.error || "人机验证失效，请重新验证") + '</div>';
        var cb2 = $("captchaBox");
        if (cb2) cb2.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      if (!r.ok || !j.ok) { panel.innerHTML = '<div class="loading">查询失败：' + esc((j && j.error) || r.status) + '</div>'; return; }
      renderLinks(j.results || [], recs);
    } catch (e) { panel.innerHTML = '<div class="loading">网络错误：' + esc(e.message) + '</div>'; }
  }

  function isC16(u) {
    return /component-ota-cn\.allawntech\.com|gauss-compota|component-ota-gray\.coloros\.com/i.test(u);
  }

  function renderLinks(results, rec) {
    var panel = $("detailPanel");
    panel.innerHTML = "";
    var head = document.createElement("div");
    head.className = "detail-head";
    head.innerHTML = '<span class="dh-title">下载链接</span>' +
      '<button class="btn dh-close" id="detailClose">关闭</button>';
    panel.appendChild(head);
    panel.querySelector("#detailClose").onclick = function () {
      panel.classList.add("hidden");
      panel.innerHTML = "";
      Array.prototype.forEach.call(document.querySelectorAll(".version-item"), function (x) { x.classList.remove("active"); });
    };

    if (!results.length) {
      var none = document.createElement("div");
      none.className = "loading";
      none.textContent = "未查询到该版本的链接（可能未收录）";
      panel.appendChild(none);
      return;
    }

    var seen = {};
    results.forEach(function (r) {
      if (seen[r["类型"] + "|" + r["版本"]]) return;
      seen[r["类型"] + "|" + r["版本"]] = 1;
      var item = document.createElement("div");
      item.className = "detail-item";
      var rows = '<div class="d-rows">';
      if (r["机型"]) rows += "<div>机型：<b>" + esc(r["机型"]) + "</b></div>";
      if (r["型号"]) rows += "<div>型号：<b>" + esc(r["型号"]) + "</b></div>";
      if (r["版本"]) rows += "<div>版本：<b>" + esc(r["版本"]) + "</b></div>";
      if (r["OTA版本"]) rows += "<div>OTA版本：<b>" + esc(r["OTA版本"]) + "</b></div>";
      if (r["安全补丁"]) rows += "<div>安全补丁：<b>" + esc(r["安全补丁"]) + "</b></div>";
      if (r["地区"]) rows += "<div>地区：<b>" + esc(r["地区"]) + "</b></div>";
      rows += "</div>";
      item.innerHTML = '<div class="d-head"><span class="badge ' +
        (String(r["类型"] || "").indexOf("卡刷") >= 0 ? "card" : "flash") + '">' + esc(r["类型"] || "") + '</span></div>' + rows;
      var links = r["链接"] || [];
      if (!links.length) {
        item.innerHTML += '<div class="loading">该版本暂无链接</div>';
      }
      links.forEach(function (u, i) {
        var linkBox = document.createElement("div");
        linkBox.style.marginTop = "8px";
        if (isC16(u)) {
          linkBox.innerHTML = '<div class="c16-box"><div class="slider" data-u="' + esc(u) +
            '"><div class="slider-fill"></div><div class="slider-thumb">→</div><div class="slider-text">滑动验证后获取签名链接</div></div><div class="c16-result"></div></div>';
        } else {
          linkBox.innerHTML = '<div class="d-link"><a class="btn primary" href="' + esc(u) +
            '" target="_blank" rel="noopener">下载 ' + (i + 1) + '</a><button class="btn copy-btn" data-copy="' + esc(u) +
            '">复制</button><div class="c16-url">' + esc(u) + '</div></div>';
        }
        item.appendChild(linkBox);
      });
      panel.appendChild(item);
    });
    bindSliders();
  }

  function bindSliders() {
    document.querySelectorAll(".slider").forEach(function (sl) {
      if (sl._bound) return; sl._bound = true;
      var drag = false, startX = 0;
      var box = sl.parentElement, out = box.querySelector(".c16-result");
      sl.addEventListener("mousedown", function (e) { drag = true; startX = e.clientX; });
      window.addEventListener("mousemove", function (e) {
        if (!drag) return;
        var dx = Math.max(0, Math.min(e.clientX - startX, sl.clientWidth - 46));
        sl.querySelector(".slider-fill").style.width = dx + "px";
        sl.querySelector(".slider-thumb").style.left = dx + "px";
      });
      window.addEventListener("mouseup", function () {
        if (!drag) return; drag = false;
        var fill = sl.querySelector(".slider-fill"), thumb = sl.querySelector(".slider-thumb");
        if ((parseFloat(fill.style.width) || 0) > (sl.clientWidth - 100)) {
          sl.classList.add("done");
          sl.querySelector(".slider-text").textContent = "验证通过，正在获取签名链接…";
          resolveC16(sl.getAttribute("data-u"), out);
        } else { fill.style.width = "0px"; thumb.style.left = "0px"; }
      });
    });
  }

  async function resolveC16(u, out) {
    if (!u) { out.innerHTML = "链接缺失"; return; }
    try {
      var r = await fetch(SERVER + "/api/c16-redirect", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: u })
      });
      var j = await r.json();
      if (!r.ok || !j.ok) { out.innerHTML = "签名失败：" + esc((j && j.error) || r.status); return; }
      var finalUrl = j.location || u;
      out.innerHTML = '<div class="c16-actions"><a class="btn primary" href="' + esc(finalUrl) +
        '" target="_blank" rel="noopener">下载签名链接</a><button class="btn copy-btn" data-copy="' + esc(finalUrl) +
        '">复制</button></div><div class="c16-url">' + esc(finalUrl) + '</div>';
    } catch (e) { out.innerHTML = "网络错误：" + esc(e.message); }
  }

  // ---------- 复制按钮 ----------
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

  initCaptcha();
  initBrands();
})();
