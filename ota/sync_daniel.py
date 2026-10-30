"""Import the public Daniel Springer OTA catalog, excluding Xiaomi/Redmi/POCO.

CN records feed the site; all other regions remain in the overseas Git archive.
The bundled cache contains only the allowed brands and is used on HTTP 304 or
temporary network failure. Download URLs are stored exactly as published.
"""
import argparse
import json
import re
import time
from collections import Counter
from urllib.parse import urlparse

import requests

from sync_upstream import BASE, read_json, write_json, merge_seeds, row_key, valid_link

API = "https://roms.danielspringer.at/api/ota.php"
CACHE = BASE / "ota/sources/daniel_catalog.json"
STATE = BASE / "ota/daniel_sync.json"


def brand_of(device):
    if re.search(r"\b(?:xiaomi|redmi|poco)\b|小米|红米", device, re.I):
        return None
    if re.match(r"^(?:OP\s|OnePlus\b)", device, re.I):
        return "一加"
    if re.match(r"^OPPO\b", device, re.I):
        return "OPPO"
    if re.match(r"^Realme\b|^真我", device, re.I):
        return "真我"
    return None


def chinese_name(device, brand):
    name = re.sub(r"^(?:OP|OnePlus)\s+", "一加 ", device, flags=re.I)
    name = re.sub(r"^Realme\s+", "真我 ", name, flags=re.I)
    for old, new in ((r"\bACE\b", "Ace"), (r"\bPRO\b", "Pro"),
                     (r"\bULTRA\b", "Ultra"), (r"\bFIND\b", "Find"),
                     (r"\bRENO\b", "Reno"), (r"\bNEO\b", "Neo"),
                     (r"\bPAD\s*(\d*)", r"平板 \1"), (r"\bRACING\b", "竞速版")):
        name = re.sub(old, new, name, flags=re.I)
    if brand == "一加":
        name = name.replace("Ultra", "至尊版")
    return re.sub(r"\s+", " ", name).strip()


def normalize_catalog(data, known):
    releases = data.get("releases")
    if not isinstance(releases, list) or len(releases) != data.get("count", len(releases)):
        raise ValueError("Incomplete OTA catalog response; existing databases preserved")
    rows, devices, cached = [], [], []
    for release in releases:
        brand = brand_of(str(release.get("device") or ""))
        if not brand:
            continue
        model = str(release.get("model") or "").strip().upper()
        version = str(release.get("version") or "").strip()
        region = str(release.get("region") or "").strip().upper()
        if not model or not version or not region:
            raise ValueError("Missing model/version/region in allowed catalog entry")
        region = {"GLO": "GL", "GLOBAL": "GL", "EEA": "EU"}.get(region, region)
        url = str(release.get("source_url") or "").strip()
        if not (valid_link(url) or (urlparse(url).scheme == "https" and urlparse(url).hostname == "android.googleapis.com")):
            raise ValueError("Unsupported source_url in allowed catalog entry")
        # Model code lookup retains satellite/carrier labels needed by publication filters.
        name = known.get((brand, model)) if region == "CN" else None
        name = name or chinese_name(release["device"], brand)
        ota = str(release.get("ota_version") or "").strip()
        row = {"品牌": brand, "机型": name, "型号": model, "地区": region,
               "类型": "卡刷包", "版本": version, "OTA版本": ota,
               "安全补丁": release.get("security_patch") or "", "链接": url,
               "来源": API, "来源ID": release.get("id") or "", "状态": "ok", "错误": "",
               "MD5": release.get("md5") or "", "大小": release.get("size") or "",
               "更新日志": release.get("changelog_url") or ""}
        rows.append(row)
        devices.append({"品牌": brand, "机型": name, "型号": model, "地区": region,
                        "OTA版本": [ota] if ota else []})
        cached.append(release)
    if not rows:
        raise ValueError("Catalog has no supported OTA entries; preserving existing data")
    return rows, devices, cached


def merge_catalog(existing, incoming):
    result = list(existing)
    by_version = {row_key(r): r for r in result}
    by_ota = {(r.get("型号"), r.get("地区") or "CN", r.get("类型"), r.get("OTA版本")): r
              for r in result if r.get("OTA版本")}
    added = enriched = 0
    for row in incoming:
        old = by_version.get(row_key(row)) or by_ota.get((row["型号"], row["地区"], row["类型"], row["OTA版本"]))
        if old is None:
            result.append(row)
            by_version[row_key(row)] = row
            if row["OTA版本"]:
                by_ota[(row["型号"], row["地区"], row["类型"], row["OTA版本"])] = row
            added += 1
            continue
        changed = False
        for key in ("OTA版本", "安全补丁", "MD5", "大小", "更新日志"):
            if row.get(key) and not old.get(key):
                old[key] = row[key]
                changed = True
        if "downloadCheck" in row["链接"] and "downloadCheck" not in str(old.get("链接")):
            old["链接"] = row["链接"]
            changed = True
        if changed:
            old["补充来源"] = API
            enriched += 1
    return result, added, enriched


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", help="Initial user-supplied JSON export; no network request")
    args = parser.parse_args()
    old_state = json.loads(STATE.read_text(encoding="utf-8")) if STATE.exists() else {}
    etag, cached_use = old_state.get("etag", ""), False
    if args.file:
        data = json.loads(open(args.file, encoding="utf-8-sig").read())
    else:
        try:
            headers = {"User-Agent": "XS-ROM-Catalog/1.0", "Accept": "application/json"}
            if etag:
                headers["If-None-Match"] = etag
            response = requests.get(API, headers=headers, timeout=90)
            if response.status_code == 304:
                data = json.loads(CACHE.read_text(encoding="utf-8"))
                cached_use = True
            else:
                response.raise_for_status()
                data = response.json()
                etag = response.headers.get("ETag", "")
        except (requests.RequestException, ValueError):
            if not CACHE.exists():
                raise
            data = json.loads(CACHE.read_text(encoding="utf-8"))
            cached_use = True
            print("Source temporarily unavailable; preserving cached catalog")
    cn_db = BASE / "database/OPLUS全部版本信息_CN_标准格式.json"
    known = {}
    for row in read_json(BASE / "database/OPLUS机型目录_CN.json", "机型") + read_json(cn_db, "结果"):
        known[(row["品牌"], row["型号"])] = row["机型"]
    incoming, devices, cached = normalize_catalog(data, known)
    # Store no Xiaomi, Redmi or POCO records, including in the source cache.
    write_json(CACHE, {"api_version": data.get("api_version", "1"),
        "catalog_updated_at": data.get("catalog_updated_at"), "count": len(cached), "releases": cached})
    summary = {"生成时间": time.strftime("%Y-%m-%d %H:%M:%S"), "来源": API,
               "catalog_updated_at": data.get("catalog_updated_at"), "etag": etag,
               "使用缓存": cached_use, "导入记录数": len(incoming), "范围": {}}
    for domestic in (True, False):
        scope = "CN" if domestic else "海外"
        db = cn_db if domestic else BASE / "database/OPLUS全部版本信息_海外_标准格式.json"
        seed_path = BASE / ("ota/ota_seeds.json" if domestic else "ota/ota_seeds_overseas.json")
        selected = [r for r in incoming if (r["地区"] == "CN") == domestic]
        rows, added, enriched = merge_catalog(read_json(db, "结果"), selected)
        seeds = merge_seeds(read_json(seed_path, "机型"),
            [d for d in devices if (d["地区"] == "CN") == domestic and d["OTA版本"]])
        write_json(db, {"生成时间": summary["生成时间"], "说明": f"OPLUS {scope} OTA 归档；海外不发布到网站", "结果": rows})
        write_json(seed_path, {"生成时间": summary["生成时间"],
            "统计": {"机型数": len(seeds), "OTA版本总数": sum(len(d["OTA版本"]) for d in seeds)}, "机型": seeds})
        summary["范围"][scope] = {"源记录数": len(selected), "新增版本数": added, "补全版本数": enriched,
            "源机型地区数": len({(r["型号"], r["地区"]) for r in selected}),
            "地区": dict(Counter(r["地区"] for r in selected))}
    write_json(STATE, summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
