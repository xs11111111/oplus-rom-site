# -*- coding: utf-8 -*-
"""联想（Lenovo 平板）线刷 ROM 每日更新：官方 getPadFlashingMachine 接口。

输出：database/联想线刷_标准格式.json（无 OTA版本/安全补丁，链接为 http 需重定向）。
用法：python ota/update_lenovo.py
"""
import io, sys, json, os, datetime, urllib.request

_HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.dirname(_HERE)
API = "https://ptstpd.lenovo.com.cn/home/ConfigurationQuery/getPadFlashingMachine"
OUT = os.path.join(BASE, "database", "联想线刷_标准格式.json")


def fetch(mtm="CN", timeout=30):
    body = json.dumps({"mtm": mtm}).encode("utf-8")
    req = urllib.request.Request(API, data=body, headers={
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


def field(obj, *names):
    if isinstance(obj, dict):
        for n in names:
            if obj.get(n) is not None:
                return obj.get(n)
        for v in obj.values():
            r = field(v, *names)
            if r: return r
    elif isinstance(obj, list):
        for v in obj:
            r = field(v, *names)
            if r: return r
    return None


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    resp = fetch()
    items = []
    if isinstance(resp, list):
        items = resp
    elif isinstance(resp, dict) and isinstance(resp.get("data"), list):
        items = resp["data"]
    elif isinstance(resp, dict) and resp.get("data"):
        items = [resp["data"]]
    elif isinstance(resp, dict):
        items = [resp]

    rows, seen = [], set()
    for it in items:
        market = str(field(it, "market_name") or "").strip()
        model = str(field(it, "product_model") or "").strip()
        version = str(field(it, "latest_version") or "").strip()
        url = str(field(it, "download_url") or "").strip()
        if not url:
            continue
        key = (market, model, version)
        if key in seen:
            continue
        seen.add(key)
        rows.append({
            "品牌": "联想", "机型": market, "型号": model, "类型": "线刷包",
            "版本": version, "OTA版本": "", "安全补丁": "", "地区": "CN",
            "链接": url, "来源": "联想官方接口(getPadFlashingMachine)",
            "状态": "ok", "错误": "",
        })
    rows.sort(key=lambda r: (r["机型"], r["型号"], r["版本"]))
    data = {
        "生成时间": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "说明": "联想平板线刷 ROM（官方接口每日更新，无 OTA版本/安全补丁，链接为 http 需重定向）",
        "结果": rows,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8-sig") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"联想线刷记录: {len(rows)} -> {OUT}", flush=True)


if __name__ == "__main__":
    main()
