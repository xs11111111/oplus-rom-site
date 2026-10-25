// XS ROOT 授权后台（未混淆版）
(function () {
  "use strict";
  var API = location.origin;
  var token = sessionStorage.getItem("xs_admin_token") || "";
  var adminUser = sessionStorage.getItem("xs_admin_user") || "";
  var isSuper = sessionStorage.getItem("xs_admin_super") === "1";

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function fmt(ts) { if (!ts) return "—"; try { return new Date(ts).toLocaleString("zh-CN", { hour12: false }); } catch (e) { return "—"; } }
  function msg(el, text, ok) { el.textContent = text; el.className = "msg " + (ok ? "ok" : "err"); }

  async function call(path, body) {
    var r = await fetch(API + path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    var data = {};
    try { data = await r.json(); } catch (e) {}
    if (r.status === 403 && data && data.error && /管理员验证失败/.test(data.error || "")) {
      forceLogout("登录已失效，请重新登录");
    }
    return { status: r.status, data: data };
  }

  function forceLogout(reason) {
    if (reason) alert(reason);
    sessionStorage.clear();
    location.reload();
  }

  function badgeType(u) {
    if (u.is_super) return '<span class="badge super">超级管理员</span>';
    if (u.is_admin) return '<span class="badge admin">管理员</span>';
    return '<span class="badge">普通</span>';
  }
  function badgeStatus(u) {
    return u.banned ? '<span class="badge ban">已封禁</span>' : '<span class="badge ok">正常</span>';
  }

  function opsCell(u) {
    var h = '<div class="ops">';
    if (u.banned) h += '<button class="btn-success" data-act="unban" data-user="' + esc(u.username) + '">解封</button>';
    else h += '<button class="btn-danger" data-act="ban" data-user="' + esc(u.username) + '">封禁</button>';
    h += '<button class="btn-ghost" data-act="pass" data-user="' + esc(u.username) + '">改密</button>';
    h += '<button class="btn-danger" data-act="del" data-user="' + esc(u.username) + '">删除</button>';
    h += '</div>';
    return h;
  }

  async function refresh() {
    var r = await call("/api/admin/list", { admin_user: adminUser, admin_token: token });
    if (!r.data || !r.data.ok) { msg($("listMsg"), (r.data && r.data.error) || "加载失败", false); return; }
    var users = r.data.users || [];
    $("statTotal").textContent = users.length;
    $("statBan").textContent = users.filter(function (u) { return u.banned; }).length;
    $("statAdmin").textContent = users.filter(function (u) { return u.is_admin || u.is_super; }).length;
    var tb = $("userRows"); tb.innerHTML = "";
    users.forEach(function (u) {
      var tr = document.createElement("tr");
      var onlineBadge = u.is_online
        ? '<span class="badge ok">在线</span>'
        : '<span class="badge">离线</span>';
      var reqIp = u.last_request_ip || "";
      var reqTime = u.last_request_at ? fmt(u.last_request_at) : "";
      tr.innerHTML =
        "<td><b>" + esc(u.username) + "</b></td>" +
        "<td>" + badgeType(u) + "</td>" +
        "<td>" + badgeStatus(u) + "</td>" +
        "<td>" + onlineBadge + "</td>" +
        "<td>" + esc(u.last_ip || "—") + (u.last_ip ? " <button class='btn-danger btn-mini' data-banip='" + esc(u.last_ip) + "'>封禁</button>" : "") + "</td>" +
        "<td>" + (reqIp ? esc(reqIp) + " <button class='btn-danger btn-mini' data-banip='" + esc(reqIp) + "'>封禁</button><div style='font-size:11px;color:var(--muted,#8A93A6)'>" + esc(reqTime) + "</div>" : "—") + "</td>" +
        "<td style='font-size:11px'>" + esc(u.last_machine || "—") + "</td>" +
        "<td>" + esc(u.last_region || "—") + "</td>" +
        "<td>" + fmt(u.created) + "</td>" +
        "<td>" + fmt(u.last_login) + "</td>" +
        "<td>" + esc(u.ban_reason || "—") + "</td>" +
        "<td>" + opsCell(u) + "</td>";
      tb.appendChild(tr);
    });
  }

  async function refreshBans() {
    var r = await call("/api/admin/list_bans", { admin_user: adminUser, admin_token: token });
    if (!r.data || !r.data.ok) { msg($("banMsg"), (r.data && r.data.error) || "加载失败", false); return; }
    var ipTb = $("banIpRows"); ipTb.innerHTML = "";
    (r.data.ips || []).forEach(function (b) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + esc(b.ip) + "</td><td>" + esc(b.reason || "") + "</td>" +
        "<td><button class='btn-success' data-ip='" + esc(b.ip) + "'>解封</button></td>";
      tr.querySelector("button").onclick = function () { unbanIp(b.ip); };
      ipTb.appendChild(tr);
    });
    var macTb = $("banMacRows"); macTb.innerHTML = "";
    (r.data.macs || []).forEach(function (b) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td style='font-size:11px'>" + esc(b.machine) + "</td><td>" + esc(b.reason || "") + "</td>" +
        "<td><button class='btn-success' data-mac='" + esc(b.machine) + "'>解封</button></td>";
      tr.querySelector("button").onclick = function () { unbanMac(b.machine); };
      macTb.appendChild(tr);
    });
  }

  async function refreshReqIps() {
    var r = await call("/api/admin/list_ips", { admin_user: adminUser, admin_token: token });
    if (!r.data || !r.data.ok) { msg($("reqIpMsg"), (r.data && r.data.error) || "加载失败", false); return; }
    var tb = $("reqIpRows"); tb.innerHTML = "";
    (r.data.ips || []).forEach(function (x) {
      var tr = document.createElement("tr");
      tr.innerHTML = "<td>" + esc(x.ip) + "</td>" +
        "<td>" + fmt(x.t) + "</td>" +
        "<td><button class='btn-danger' data-reqbanip='" + esc(x.ip) + "'>封禁</button></td>";
      tb.appendChild(tr);
    });
  }
  function buildPanel() {
    $("loginCard").classList.add("hidden");
    $("panel").classList.remove("hidden");
    $("logoutBtn").classList.remove("hidden");
    if (isSuper) $("typeWrap").classList.remove("hidden");
    refresh();
    refreshBans();
    refreshReqIps();
  }

  // ---------- 操作 ----------
  async function banUser(name) {
    var reason = prompt("封禁原因（可选）：", "管理员封禁");
    if (reason === null) return;
    var r = await call("/api/admin/ban", { admin_user: adminUser, admin_token: token, username: name, reason: reason || "管理员封禁" });
    alert(r.data && r.data.error ? r.data.error : "已封禁 " + name);
    refresh();
  }
  async function unbanUser(name) {
    var r = await call("/api/admin/unban", { admin_user: adminUser, admin_token: token, username: name });
    alert(r.data && r.data.error ? r.data.error : "已解封 " + name);
    refresh();
  }
  async function changePass(name) {
    var pwd = prompt("输入 " + name + " 的新密码：");
    if (!pwd) return;
    var r = await call("/api/admin/change_pass", { admin_user: adminUser, admin_token: token, username: name, new_password: pwd });
    alert(r.data && r.data.error ? r.data.error : "密码已修改，对方需重新登录");
    refresh();
  }
  async function delUser(name) {
    if (!confirm("确定删除账户 " + name + " ？")) return;
    var r = await call("/api/admin/delete", { admin_user: adminUser, admin_token: token, username: name });
    alert(r.data && r.data.error ? r.data.error : "已删除 " + name);
    refresh();
  }
  async function banIp(ip) {
    if (!confirm("确定封禁 IP " + ip + " ？（7 天）")) return;
    var r = await call("/api/admin/ban_ip", { admin_user: adminUser, admin_token: token, ip: ip });
    alert(r.data && r.data.error ? r.data.error : "已封禁 IP " + ip);
    refresh();
  }
  async function unbanIp(ip) {
    var r = await call("/api/admin/unban_ip", { admin_user: adminUser, admin_token: token, ip: ip });
    alert(r.data && r.data.error ? r.data.error : "已解封 IP " + ip);
    refreshBans();
  }
  async function unbanMac(mac) {
    var r = await call("/api/admin/unban_mac", { admin_user: adminUser, admin_token: token, machine: mac });
    alert(r.data && r.data.error ? r.data.error : "已解封机器码");
    refreshBans();
  }

  // ---------- 事件 ----------
  $("loginBtn").onclick = async function () {
    var u = $("adminUser").value.trim(), p = $("adminPass").value;
    if (!u || !p) { msg($("loginMsg"), "请输入账户和密码", false); return; }
    msg($("loginMsg"), "登录中…", true);
    var r = await call("/api/login", { username: u, password: p, machine: "web-admin-" + u });
    if (r.status !== 200 || !r.data.ok) { msg($("loginMsg"), (r.data && r.data.error) || "登录失败", false); return; }
    if (!r.data.is_admin) { msg($("loginMsg"), "该账户不是管理员", false); return; }
    token = r.data.token;
    adminUser = r.data.username;
    isSuper = !!r.data.is_super;
    sessionStorage.setItem("xs_admin_token", token);
    sessionStorage.setItem("xs_admin_user", adminUser);
    sessionStorage.setItem("xs_admin_super", isSuper ? "1" : "0");
    buildPanel();
  };
  $("adminPass").addEventListener("keydown", function (e) { if (e.key === "Enter") $("loginBtn").click(); });

  $("aiAskBtn").onclick = async function () {
    var promptText = $("aiPrompt").value.trim();
    if (!promptText) { msg($("aiMsg"), "请输入问题", false); return; }
    $("aiAskBtn").disabled = true;
    msg($("aiMsg"), "DeepSeek 思考中…", true);
    $("aiAnswer").textContent = "正在生成回复…";
    try {
      var r = await call("/api/admin/ai", {
        admin_user: adminUser,
        admin_token: token,
        prompt: promptText,
      });
      if (!r.data || !r.data.ok) {
        msg($("aiMsg"), (r.data && r.data.error) || "请求失败", false);
        $("aiAnswer").textContent = "未获得回复。";
        return;
      }
      msg($("aiMsg"), "回复完成 · " + (r.data.model || "DeepSeek"), true);
      $("aiAnswer").textContent = String(r.data.answer || "");
    } catch (e) {
      msg($("aiMsg"), "网络错误，请稍后重试", false);
      $("aiAnswer").textContent = "未获得回复。";
    } finally {
      $("aiAskBtn").disabled = false;
    }
  };

  $("logoutBtn").onclick = function () {
    // 通知服务器作废令牌（程序/页面退出后旧令牌立即失效）
    var t = sessionStorage.getItem("xs_admin_token") || "";
    var u = sessionStorage.getItem("xs_admin_user") || "";
    if (t) {
      try {
        fetch(API + "/api/logout", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: t, username: u, machine: "web-admin-" + u }),
        });
      } catch (e) { /* 忽略网络错误，本地照常清理 */ }
    }
    sessionStorage.clear();
    location.reload();
  };

  $("createBtn").onclick = async function () {
    var u = $("newUser").value.trim(), p = $("newPass").value;
    if (!u || !p) { msg($("createMsg"), "用户名和密码不能为空", false); return; }
    var wantAdmin = isSuper && $("newType").value === "admin";
    var r = await call("/api/admin/create", {
      admin_user: adminUser, admin_token: token, username: u, password: p, is_admin: wantAdmin,
    });
    msg($("createMsg"), r.data && r.data.error ? r.data.error : "已创建账户 " + u, !r.data.error);
    if (!r.data.error) { $("newUser").value = ""; $("newPass").value = ""; refresh(); }
  };

  $("reqIpRows").addEventListener("click", function (e) {
    var btn = e.target.closest("button");
    if (!btn) return;
    var bip = btn.getAttribute("data-reqbanip");
    if (bip) banIp(bip);
  });
  $("userRows").addEventListener("click", function (e) {
    var btn = e.target.closest("button");
    if (!btn) return;
    var bip = btn.getAttribute("data-banip");
    if (bip) { banIp(bip); return; }
    var act = btn.getAttribute("data-act"), name = btn.getAttribute("data-user");
    if (act === "ban") banUser(name);
    else if (act === "unban") unbanUser(name);
    else if (act === "pass") changePass(name);
    else if (act === "del") delUser(name);
  });

  // ---------- 初始化 ----------
  if (token && adminUser) {
    call("/api/admin/list", { admin_user: adminUser, admin_token: token }).then(function (r) {
      if (r.data && r.data.ok) buildPanel();
      else { sessionStorage.clear(); location.reload(); }
    });
  }
})();
