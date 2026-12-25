"""Import ALL available CN/overseas devices and historical links from a pinned
chlink2025/oplusrom snapshot. Only data is read; upstream programs are never run.
Overseas records/seeds live outside the public site database.
"""
import io
import json
import os
import re
import time
import zipfile
from collections import Counter
from pathlib import Path
from urllib.parse import urlparse

import requests

BASE = Path(__file__).resolve().parents[1]
REPO = "chlink2025/oplusrom"
CN_DB = BASE / "database/OPLUS全部版本信息_CN_标准格式.json"
GLOBAL_DB = BASE / "database/OPLUS全部版本信息_海外_标准格式.json"


def read_json(path, key):
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    return data.get(key, []) if isinstance(data, dict) else data


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    # Windows readers/antivirus can briefly hold the destination without delete
    # sharing. Retrying keeps long-running query journals from losing progress.
    for attempt in range(7):
        try:
            temp.replace(path)
            return
        except PermissionError:
            if attempt == 6:
                raise
            time.sleep(min(0.05 * (2 ** attempt), 0.5))


def fields(text):
    return dict(line.split(":", 1) for line in text.splitlines() if ":" in line)


def region_of(name, value):
    region = value.strip().upper()
    region = {"GLO": "GL", "GLOBAL": "GL", "EEA": "EU"}.get(region, region)
    if region:
        if region not in {"CN", "GL", "IN", "EU", "RU", "TR", "TW", "TH", "ID", "MEA",
                          "NA", "SG", "MY", "VN", "APC", "OCA", "SA", "PH", "LATAM",
                          "LK", "EG", "BR", "KZ", "MX", "JP"}:
            raise ValueError(f"Unrecognized upstream region: {name}: {region}")
        return region
    match = re.search(r"\((GLO|GL|GLOBAL|IN|EU|RU|TR|TW|TH|ID|MEA|NA|SG|MY|VN|APC|OCA|SA|PH|LATAM|LK|EG|BR|KZ|MX|JP)\)", name, re.I)
    if match:
        return {"GLO": "GL", "GLOBAL": "GL"}.get(match[1].upper(), match[1].upper())
    # An English overseas model without a region must never be published as CN.
    return "GL" if re.match(r"OnePlus\s", name, re.I) else "CN"


def valid_link(value):
    url = urlparse(value)
    host = (url.hostname or "").lower()
    return url.scheme == "https" and any(
        host == suffix or host.endswith("." + suffix)
        for suffix in ("allawntech.com", "allawnos.com", "allawnfs.com",
                       "allawnofs.com", "coloros.com", "h2os.com", "realmemobile.com")
    )


def parse_snapshot(archive, code_names):
    """Return records and seeds; preserve region in every identity."""
    files = {}
    for item in archive.infolist():
        parts = item.filename.split("/", 1)
        if len(parts) == 2 and not item.is_dir():
            files[parts[1]] = item

    def read(path):
        item = files.get(path)
        return archive.read(item).decode("utf-8-sig") if item else ""

    records, seeds = [], []
    model_dirs = sorted({p.split("/")[1] for p in files if p.startswith("models/")})
    for name in model_dirs:
        prefix = "models/" + name + "/"
        latest = {k.strip(): v.strip() for k, v in fields(read(prefix + "latest-update.txt")).items()}
        region = region_of(name, read(prefix + "region.txt") or latest.get("查询地区", ""))
        versions, by_version = [], {}
        for line in read(prefix + "ota-version.txt").splitlines():
            ota, _, comment = line.partition("#")
            ota = ota.strip()
            if not re.match(r"^[A-Za-z0-9]+_", ota):
                continue
            versions.append(ota)
            display = re.sub(r"^\s*ColorOS\s*:\s*", "", comment, flags=re.I).strip()
            if display:
                by_version[display] = ota
        current = latest.get("最新 OTA 版本", "")
        if current and current not in versions:
            versions.append(current)
        # Multiple hardware variants in one folder must each keep their own seeds.
        codes = sorted({v.split("_", 1)[0].upper() for v in versions})
        for code in codes:
            brand, display_name = code_names.get(code, ("", ""))
            if not brand:
                brand = "真我" if code.startswith("RMX") or "真我" in name else "一加" if "一加" in name or name.lower().startswith("oneplus") else "OPPO"
            if region != "CN" or not display_name:
                display_name = name
            device = {"品牌": brand, "机型": display_name, "型号": code, "地区": region}
            seeds.append({**device, "OTA版本": [v for v in versions if v.upper().startswith(code + "_")]})
            links = {p.rsplit("/", 1)[-1][:-4]: read(p).strip()
                     for p in files if p.startswith("links/" + name + "/") and p.endswith(".txt")}
            latest_display = latest.get("ColorOS 版本") or latest.get("版本名称", "")
            if latest_display and valid_link(latest.get("ROM 下载链接", "")):
                links[latest_display] = latest["ROM 下载链接"]
            for version, link in sorted(links.items()):
                if not valid_link(link):
                    continue
                # Don't assign a second variant's version to the first device.
                version_code = re.match(r"^([A-Za-z0-9]+)_", version)
                if version_code and version_code[1].upper() != code:
                    continue
                ota = by_version.get(version, current if version == latest_display else "")
                if not version_code and len(codes) > 1 and not ota.upper().startswith(code + "_"):
                    continue
                records.append({**device, "类型": "卡刷包", "版本": version,
                    "OTA版本": ota, "安全补丁": latest.get("安全补丁", "") if version == latest_display else "",
                    "链接": link, "来源": REPO, "状态": "ok", "错误": ""})
    return records, seeds


def row_key(row):
    return tuple(str(row.get(k) or "").strip() for k in ("型号", "地区", "类型", "版本"))


def merge_rows(existing, incoming):
    result = list(existing)
    indexes = {row_key(row): i for i, row in enumerate(result)}
    added = 0
    for row in incoming:
        key = row_key(row)
        if key not in indexes:
            indexes[key] = len(result)
            result.append(row)
            added += 1
        else:
            old = result[indexes[key]]
            # Refresh expiring upstream URLs; keep richer local metadata.
            old.update({k: v for k, v in row.items() if v and k not in {"机型", "品牌"}})
    return result, added


def merge_seeds(existing, incoming):
    devices = {}
    for source in (existing, incoming):
        for item in source:
            item = {**item, "地区": item.get("地区") or "CN"}
            key = tuple(item.get(k, "") for k in ("型号", "地区"))
            if key not in devices:
                devices[key] = {**item, "OTA版本": []}
            versions = set(devices[key]["OTA版本"]) | set(item.get("OTA版本") or [])
            devices[key]["OTA版本"] = sorted(versions, key=lambda v: re.search(r"\d{12}$", v)[0] if re.search(r"\d{12}$", v) else v, reverse=True)
    return sorted(devices.values(), key=lambda d: (d["品牌"], d["机型"], d["型号"], d["地区"]))


def main():
    session = requests.Session()
    session.headers["User-Agent"] = "xs-rom-upstream-sync"
    gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
    if gh_token:
        session.headers["Authorization"] = f"Bearer {gh_token}"
    meta = session.get(f"https://api.github.com/repos/{REPO}/commits/main", timeout=60)
    if meta.status_code in (403, 429):
        sha = "main"
        zip_url = f"https://codeload.github.com/{REPO}/zip/refs/heads/main"
    else:
        meta.raise_for_status()
        sha = meta.json()["sha"]
        zip_url = f"https://codeload.github.com/{REPO}/zip/{sha}"
    response = session.get(zip_url, timeout=180)
    response.raise_for_status()
    cn_rows = read_json(CN_DB, "结果")
    code_names = {r["型号"]: (r["品牌"], r["机型"]) for r in cn_rows if r.get("型号")}
    records, seeds = parse_snapshot(zipfile.ZipFile(io.BytesIO(response.content)), code_names)
    if not records or not seeds:
        raise RuntimeError("Upstream snapshot has no valid records/seeds; preserving existing data")
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    summary = {"生成时间": now, "上游": REPO, "上游提交": sha, "范围": {}}
    for scope, db, seed_file in (("CN", CN_DB, BASE / "ota/ota_seeds.json"),
                                  ("海外", GLOBAL_DB, BASE / "ota/ota_seeds_overseas.json")):
        belongs = lambda row: (row.get("地区") == "CN") == (scope == "CN")
        selected = [r for r in records if belongs(r)]
        rows, added = merge_rows(read_json(db, "结果"), selected)
        devices = merge_seeds(read_json(seed_file, "机型"), [s for s in seeds if belongs(s)])
        write_json(db, {"生成时间": now, "说明": f"OPLUS {scope} 全部版本；海外仅 Git 归档，不发布到网站", "结果": rows})
        write_json(seed_file, {"生成时间": now, "说明": f"{scope} 全机型 OTA 种子（自动发现上游新增机型）",
            "统计": {"机型数": len(devices), "OTA版本总数": sum(len(d["OTA版本"]) for d in devices)}, "机型": devices})
        summary["范围"][scope] = {"上游版本数": len(selected), "新增版本数": added,
            "数据库版本数": len(rows), "查询机型地区数": len(devices), "地区": dict(Counter(d["地区"] for d in devices))}
    write_json(BASE / "ota/upstream_sync.json", summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
