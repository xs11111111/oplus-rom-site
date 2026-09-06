// OPLUS ROM 查询前端（未混淆版）
// 目录从 public/data/*.json 读取（无链接）；链接通过 POST /api/link 按 型号+版本 查询（登录+限速）
(function () {
  "use strict";
  var SERVER = "";
  var TOKEN_KEY = "xsroot_web_token";
  var USER_KEY = "xsroot_web_user";
  var dataCache = {};

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function show(id) { $(id).classList.remove("hidden"); }
  function hide(id) { $(id).classList.add("hidden"); }
  function toast(msg) { var t = $("toast"); t.textContent = msg; t.classList.remove("hidden"); clearTimeout(t._tm); t._tm = setTimeout(function () { t.classList.add("hidden"); }, 3200); }

  // ---------- 登录 ----------
  function token() { return localStorage.getItem(TOKEN_KEY) || ""; }
  function machine() { var m = localStorage.getItem("xsroot_web_machine"); if (!m) { m = "web-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8); localStorage.setItem("xsroot_web_machine", m); } return m; }
  function updateLoginState() {
    var u = localStorage.getItem(USER_KEY) || "";
    $("loginState").textContent = u ? ("已登录：" + u) : "未登录";
  }
  function openLogin() { show("loginModal"); $("loginMsg").textContent = ""; $("loginUser").focus(); }
  function closeLogin() { hide("loginModal"); }
  async function doLogin() {
    var u = $("loginUser").value.trim(), p = $("loginPass").value;
    if (!u || !p) { $("loginMsg").textContent = "请输入账号和密码"; return; }
    $("loginMsg").textContent = "登录中…";
    try {
      var r = await fetch(SERVER + "/api/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: u, password: p, machine: machine() })
      });
      var j = await r.json();
      if (!r.ok || !j.ok) { $("loginMsg").textContent = (j && j.error) || ("登录失败 HTTP " + r.status); return; }
      localStorage.setItem(TOKEN_KEY, j.token);
      localStorage.setItem(USER_KEY, j.username);
      updateLoginState(); closeLogin(); toast("登录成功");
    } catch (e) { $("loginMsg").textContent = "网络错误：" + e.message; }
  }

  // ---------- 数据 ----------
  async function loadData(brand) {
    if (dataCache[brand]) return dataCache[brand];
    var map = { "OPPO": "oppo.json", "一加": "oneplus.json", "真我": "realme.json", "联想": "lenovo.json" };
    var r = await fetch("data/" + (map[brand] || "oppo.json"));
    if (!r.ok) throw new Error("数据加载失败");
    var j = await r.json();
    dataCache[brand] = j;
    return j;
  }

  // ---------- 步骤 ----------
  var curBrand = "", curModel = "", curType = "", curVersions = [], curVerIndex = -1;

  async function loadBrands() {
    try {
      var r = await fetch("data/meta.json");
      var meta = await r.json();
      $("updatedAt").textContent = "数据更新时间：" + (meta["生成时间"] || "");
      var list = $("brandList"); list.innerHTML = "";
      var brands = meta["品牌"] || {};
      Object.keys(brands).forEach(function (b) {
        var st = brands[b];
        var card = document.createElement("div");
        card.className = "brand-card";
        card.innerHTML = '<div class="b-name">' + esc(b) + '</div><div class="b-stat">' + (st["机型数"] || 0) + " 个机型 · " + (st["版本数"] || 0) + " 个版本</div>";
        card.onclick = function () { selectBrand(b); };
        list.appendChild(card);
      });
      var fb = $("footBrands");
      fb.textContent = Object.keys(brands).join(" · ");
    } catch (e) { $("brandList").innerHTML = '<div class="loading">数据加载失败：' + esc(e.message) + '</div>'; }
  }

  async function selectBrand(b) {
    curBrand = b; curModel = ""; curType = ""; curVersions = []; curVerIndex = -1;
    hide("detail");
    try {
      var d = await loadData(b);
      var models = d["机型"] || [];
      $("crumbModel").innerHTML = "品牌：<b>" + esc(b) + "</b>（" + models.length + " 个机型）";
      show("stepModel"); hide("stepType"); hide("stepVersion");
      renderModels(models);
      $("modelSearch").value = "";
    } catch (e) { toast("加载机型失败：" + e.message); }
  }

  function renderModels(models) {
    var box = $("modelResults"); box.innerHTML = "";
    function paint(list) {
      box.innerHTML = "";
      if (!list.length) { box.innerHTML = '<div class="mr-empty">没有匹配的机型</div>'; return; }
      list.forEach(function (m) {
        var item = document.createElement("div");
        item.className = "mr-item";
        item.innerHTML = '<div class="mr-name">' + esc(m["机型"] || "") + '</div><div class="mr-sub">型号：' + esc(m["型号"] || "") + " · " + (m["版本数"] || 0) + " 个版本</div>";
        item.onclick = function () { selectModel(m["型号"] || "", m["机型"] || ""); };
        box.appendChild(item);
      });
    }
    paint(models);
    $("modelSearch").oninput = function () {
      var q = this.value.trim().toLowerCase();
      if (!q) { paint(models); return; }
      paint(models.filter(function (m) {
        return String(m["机型"] || "").toLowerCase().indexOf(q) >= 0 || String(m["型号"] || "").toLowerCase().indexOf(q) >= 0;
      }));
    };
  }

  async function selectModel(model, name) {
    curModel = model; curType = ""; curVersions = []; curVerIndex = -1;
    hide("detail");
    try {
      var d = await loadData(curBrand);
      var versions = (d["版本"] || []).filter(function (v) { return String(v["型号"] || "").toUpperCase() === String(model).toUpperCase(); });
      curVersions = versions;
      var types = [];
      versions.forEach(function (v) { var t = String(v["类型"] || "").trim(); if (t && types.indexOf(t) < 0) types.push(t); });
      $("crumbType").innerHTML = "品牌：<b>" + esc(curBrand) + "</b> · 机型：<b>" + esc(name) + "</b>（" + esc(model) + "）";
      show("stepType"); hide("stepVersion");
      var box = $("typeList"); box.innerHTML = "";
      if (!types.length) { box.innerHTML = '<div class="loading">该机型暂无版本记录</div>'; return; }
      types.forEach(function (t) {
        var card = document.createElement("div");
        card.className = "type-card";
        card.innerHTML = '<div class="t-name">' + esc(t) + '</div>';
        card.onclick = function () { selectType(t); };
        box.appendChild(card);
      });
    } catch (e) { toast("加载版本失败：" + e.message); }
  }

  function selectType(t) {
    curType = t;
    var vs = curVersions.filter(function (v) { return String(v["类型"] || "").trim() === t; });
    $("crumbVersion").innerHTML = "品牌：<b>" + esc(curBrand) + "</b> · 机型：<b>" + esc(curModel) + "</b> · 类型：<b>" + esc(t) + "</b>";
    show("stepVersion");
    var sel = $("versionSelect"); sel.innerHTML = '<option value="">请选择版本…</option>';
    vs.forEach(function (v, i) {
      var opt = document.createElement("option");
      opt.value = String(i);
      // 只显示版本（不显示 OTA 版本 / 安全补丁）
      var label = String(v["版本"] || "");
      opt.textContent = label;
      sel.appendChild(opt);
    });
    curVerIndex = -1;
  }

  async function getLink() {
    var sel = $("versionSelect");
    var idx = parseInt(sel.value, 10);
    if (isNaN(idx) || idx < 0) { toast("请先选择版本"); return; }
    var rec = curVersions.filter(function (v) { return String(v["类型"] || "").trim() === curType; })[idx];
    if (!rec) { toast("版本记录不存在"); return; }
    if (!token()) { toast("请先登录"); openLogin(); return; }

    var versions = [rec["版本"], rec["OTA版本"], rec["版本名"], rec["文件名"]].filter(Boolean);
    $("detailList").innerHTML = '<div class="loading">查询链接中…</div>';
    show("detail");
    try {
      var r = await fetch(SERVER + "/api/link", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token(), machine: machine(), model: rec["型号"], versions: versions, type: curType })
      });
      var j = await r.json();
      if (r.status === 401) { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); updateLoginState(); $("detailList").innerHTML = '<div class="loading">登录已失效，请重新登录</div>'; openLogin(); return; }
      if (r.status === 429) { $("detailList").innerHTML = '<div class="loading">请求过于频繁（限速），请稍后再试</div>'; return; }
      if (!r.ok || !j.ok) { $("detailList").innerHTML = '<div class="loading">查询失败：' + esc((j && j.error) || r.status) + '</div>'; return; }
      renderLinks(j.results || []);
    } catch (e) { $("detailList").innerHTML = '<div class="loading">网络错误：' + esc(e.message) + '</div>'; }
  }

  function isC16(u) {
    return /component-ota-cn\.allawntech\.com|gauss-compota/i.test(u);
  }

  function renderLinks(results) {
    var box = $("detailList"); box.innerHTML = "";
    if (!results.length) { box.innerHTML = '<div class="loading">未查询到该版本的链接（可能未收录）</div>'; return; }
    results.forEach(function (r) {
      var item = document.createElement("div");
      item.className = "detail-item";
      var head = '<div class="d-head"><span class="badge ' + (String(r["类型"] || "").indexOf("卡刷") >= 0 ? "card" : "flash") + '">' + esc(r["类型"] || "") + '</span></div>';
      var rows = '<div class="d-rows">';
      if (r["机型"]) rows += "<div>机型：<b>" + esc(r["机型"]) + "</b></div>";
      if (r["型号"]) rows += "<div>型号：<b>" + esc(r["型号"]) + "</b></div>";
      if (r["版本"]) rows += "<div>版本：<b>" + esc(r["版本"]) + "</b></div>";
      if (r["OTA版本"]) rows += "<div>OTA版本：<b>" + esc(r["OTA版本"]) + "</b></div>";
      if (r["安全补丁"]) rows += "<div>安全补丁：<b>" + esc(r["安全补丁"]) + "</b></div>";
      if (r["地区"]) rows += "<div>地区：<b>" + esc(r["地区"]) + "</b></div>";
      rows += "</div>";
      item.innerHTML = head + rows;
      var links = r["链接"] || [];
      if (!links.length) { item.innerHTML += '<div class="loading">无链接</div>'; }
      links.forEach(function (u, i) {
        var linkBox = document.createElement("div");
        linkBox.style.marginTop = "8px";
        if (isC16(u)) {
          linkBox.innerHTML = '<div class="c16-box"><div class="slider" data-i="' + i + '"><div class="slider-fill"></div><div class="slider-thumb">→</div><div class="slider-text">滑动验证后获取签名链接</div></div><div class="c16-result"></div></div>';
        } else {
          linkBox.innerHTML = '<div class="d-link"><a class="btn primary" href="' + esc(u) + '" target="_blank" rel="noopener">下载 ' + (i + 1) + '</a><button class="btn copy-btn" data-copy="' + esc(u) + '">复制</button><div class="c16-url" style="word-break:break-all;font-size:12px;margin-top:6px">' + esc(u) + '</div></div>';
        }
        item.appendChild(linkBox);
      });
      box.appendChild(item);
    });
    bindSliders(results);
  }

  function bindSliders(results) {
    document.querySelectorAll(".slider").forEach(function (sl) {
      if (sl._bound) return; sl._bound = true;
      var drag = false, startX = 0;
      var box = sl.parentElement, out = box.querySelector(".c16-result");
      sl.addEventListener("mousedown", function (e) { drag = true; startX = e.clientX; });
      window.addEventListener("mousemove", function (e) { if (!drag) return; var dx = Math.max(0, Math.min(e.clientX - startX, sl.clientWidth - 46)); sl.querySelector(".slider-fill").style.width = dx + "px"; sl.querySelector(".slider-thumb").style.left = dx + "px"; });
      window.addEventListener("mouseup", function () {
        if (!drag) return; drag = false;
        var fill = sl.querySelector(".slider-fill"), thumb = sl.querySelector(".slider-thumb");
        if ((parseFloat(fill.style.width) || 0) > (sl.clientWidth - 100)) {
          sl.classList.add("done");
          sl.querySelector(".slider-text").textContent = "验证通过，正在获取签名链接…";
          var idx = parseInt(sl.getAttribute("data-i"), 10);
          resolveC16(results, idx, out);
        } else { fill.style.width = "0px"; thumb.style.left = "0px"; }
      });
    });
  }

  async function resolveC16(results, idx, out) {
    var links = [];
    results.forEach(function (r) { (r["链接"] || []).forEach(function (u) { links.push(u); }); });
    var u = links[idx];
    if (!u) { out.innerHTML = "链接缺失"; return; }
    try {
      var r = await fetch(SERVER + "/api/c16-redirect", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: u })
      });
      var j = await r.json();
      if (!r.ok || !j.ok) { out.innerHTML = "签名失败：" + esc((j && j.error) || r.status); return; }
      var finalUrl = j.location || u;
      out.innerHTML = '<div class="c16-actions"><a class="btn primary" href="' + esc(finalUrl) + '" target="_blank" rel="noopener">下载签名链接</a><button class="btn copy-btn" data-copy="' + esc(finalUrl) + '">复制</button></div><div class="c16-url" style="word-break:break-all;font-size:12px;margin-top:6px">' + esc(finalUrl) + '</div>';
    } catch (e) { out.innerHTML = "网络错误：" + esc(e.message); }
  }

  // ---------- 复制按钮（事件委托） ----------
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
  $("loginToggle").onclick = function () {
    if (token()) {
      var t = token(), u = localStorage.getItem(USER_KEY) || "";
      if (t) {
        try {
          fetch(SERVER + "/api/logout", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: t, username: u, machine: machine() }),
          });
        } catch (e) { /* 忽略网络错误 */ }
      }
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
      updateLoginState();
      toast("已退出登录");
    } else { openLogin(); }
  };
  $("loginOk").onclick = doLogin;
  $("loginCancel").onclick = closeLogin;
  $("loginPass").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
  $("getLinkBtn").onclick = getLink;
  updateLoginState();
  loadBrands();
})();
