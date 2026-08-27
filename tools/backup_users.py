# -*- coding: utf-8 -*-
"""用户库备份：读取 KV 全部用户键，写入 users_backup.json（提交 GitHub 防丢失）。
用法: python tools/backup_users.py
"""
import json, os, urllib.request, urllib.parse

CF_TOKEN = os.environ.get("CLOUDFLARE_API_TOKEN", "")
ACCOUNT = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
NS = "8f8892fd9545436c9c7b04f965c91db3"

def cf(method, path):
    import time
    url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/storage/kv/namespaces/{NS}/{path}"
    last = None
    for a in range(6):
        try:
            r = urllib.request.Request(url, method=method)
            r.add_header("Authorization", "Bearer " + CF_TOKEN)
            with urllib.request.urlopen(r, timeout=40) as resp:
                return json.loads(resp.read().decode())
        except Exception as e:
            last = e
            time.sleep(4)
    raise last

keys = cf("GET", "keys?prefix=u:&limit=1000").get("result", [])
users = {}
for k in keys:
    name = k["name"][2:]
    raw = cf("GET", "values/" + urllib.parse.quote(k["name"], safe=""))
    if "salt" in raw:
        users[name] = {kk: vv for kk, vv in raw.items() if kk != "token"}  # 不备份令牌
out = os.path.join(os.path.dirname(__file__), "..", "users_backup.json")
with open(out, "w", encoding="utf-8") as f:
    json.dump({"backup_at": __import__("datetime").datetime.now().isoformat(), "users": users}, f, ensure_ascii=False, indent=1)
print(f"已备份 {len(users)} 个用户 -> {os.path.abspath(out)}")
