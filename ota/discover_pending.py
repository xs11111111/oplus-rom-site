"""Probe zero-version CN models using model-derived candidate OTA identifiers.

Candidates are query inputs, never firmware releases or trusted OTA seeds.
Only official responses containing a real OTA version and package URL can be
merged into the archive and real seed list. Published A/C/F/H/J prefix probing:
https://github.com/JerryTse-OSS/OPlus-Tracker/blob/main/README_zh-cn.md
"""
import argparse
import re
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed

from sync_upstream import BASE, read_json, write_json, merge_rows, merge_seeds, valid_link
from oplus_query import query_ota, REGIONS
from oplus_v6 import query_v6

sys.path.insert(0, str(BASE / "tools"))
from rom_regions import is_site_visible

DB = BASE / "database/OPLUS全部版本信息_CN_标准格式.json"
CATALOG = BASE / "database/OPLUS机型目录_CN.json"
SEEDS = BASE / "ota/ota_seeds.json"
MARKER = "197001010000"


def candidate_versions(model):
    model = str(model).strip().upper()
    if not re.fullmatch(r"[A-Z][A-Z0-9]{3,17}", model):
        return []
    return [f"{model}_11.{branch}.01_0001_{MARKER}" for branch in "ACFHJ"]


def pending_models(catalog, versions):
    known = {str(r.get("型号") or "").strip().upper() for r in versions
             if str(r.get("地区") or "CN").upper() == "CN"}
    devices = {}
    for row in catalog:
        model = str(row.get("型号") or "").strip().upper()
        if (row.get("品牌") in ("OPPO", "一加", "真我") and is_site_visible(row)
                and model not in known and candidate_versions(model)):
            devices[model] = {**row, "型号": model, "地区": "CN"}
    return sorted(devices.values(), key=lambda r: (r["品牌"], r["型号"]))


def firmware_row(device, content):
    """Reject echoed synthetic versions, foreign models and non-package URLs."""
    ota = content.get("realOtaVersion") or content.get("otaVersion") or ""
    model = device["型号"]
    if not isinstance(ota, str) or not ota.upper().startswith(model + "_") or MARKER in ota:
        return None
    for component in sorted(content.get("components") or [], key=lambda x: x.get("componentName") != "my_manifest"):
        packets = component.get("componentPackets") or {}
        for field in ("manualUrl", "url"):
            link = packets.get(field)
            if not isinstance(link, str) or not valid_link(link):
                continue
            if not re.search(r"\.zip(?:[?#]|$)|/downloadCheck\?", link, re.I):
                continue
            return {
                "品牌": device["品牌"], "机型": device["机型"], "型号": model,
                "地区": "CN", "类型": "卡刷包",
                "版本": content.get("realVersionName") or content.get("versionName") or ota,
                "OTA版本": ota, "链接": link, "MD5": packets.get("md5") or "",
                "大小": packets.get("size") or "",
                "安全补丁": content.get("securityPatchVendor") or content.get("securityPatch") or "",
                "来源": "型号候选种子OTA发现（官方响应）", "状态": "ok", "错误": "",
            }
    return None


def discover(device, deadline, timeout, query=None):
    query = query or {"v3": query_ota, "v6": query_v6}
    attempts, found = [], []
    for candidate in candidate_versions(device["型号"]):
        for protocol, fn in query.items():
            if time.monotonic() >= deadline:
                return found, {"型号": device["型号"], "状态": "待下次续查", "查询": attempts}
            attempt = {"候选": candidate, "协议": protocol}
            try:
                content = fn(device["型号"], candidate, REGIONS["CN"][1], 1, timeout=timeout)
                row = firmware_row(device, content)
                attempt["状态"] = "取得真实固件" if row else "响应无有效固件"
                if row:
                    found.append(row)
            except Exception as error:
                message = str(error)
                empty = any(s in message.lower() for s in ("2004", "empty", "v6 response 304"))
                attempt["状态"] = "无公开固件" if empty else "查询失败"
                attempt["错误"] = (type(error).__name__ + ": " + message)[:240]
            attempts.append(attempt)
    state = "取得真实固件" if found else "查询失败" if any(a["状态"] == "查询失败" for a in attempts) else "暂未取得有效固件"
    return found, {"型号": device["型号"], "状态": state, "查询": attempts}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--max-seconds", type=int, default=600)
    parser.add_argument("--timeout", type=int, default=10)
    parser.add_argument("--prepare-only", action="store_true")
    args = parser.parse_args()
    rows = read_json(DB, "结果")
    devices = pending_models(read_json(CATALOG, "机型"), rows)
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    write_json(BASE / "ota/generated_candidates_CN.json", {
        "生成时间": now, "说明": "仅作查询输入，不是真实OTA种子或固件；官方响应确认后才入库",
        "机型数": len(devices), "机型": [
            {**{k: d[k] for k in ("品牌", "机型", "型号", "地区")}, "查询候选": candidate_versions(d["型号"])} for d in devices],
    })
    print(f"Prepared candidate queries for {len(devices)} zero-version CN models", flush=True)
    if args.prepare_only:
        return
    deadline = time.monotonic() + max(1, args.max_seconds)
    reports, incoming = [], []
    with ThreadPoolExecutor(max_workers=max(1, min(args.threads, 8))) as pool:
        futures = {pool.submit(discover, d, deadline, (3.05, max(1, args.timeout))): d for d in devices}
        for future in as_completed(futures):
            found, report = future.result()
            reports.append(report)
            incoming.extend(found)
            print(f"[{len(reports)}/{len(devices)}] {report['型号']}: {report['状态']} ({len(found)} responses)", flush=True)
    merged, added = merge_rows(rows, incoming)
    if incoming:
        write_json(DB, {"生成时间": now, "说明": "OPLUS CN 国行官方固件归档", "结果": merged})
        seeds = merge_seeds(read_json(SEEDS, "机型"), [
            {**{k: r[k] for k in ("品牌", "机型", "型号", "地区")}, "OTA版本": [r["OTA版本"]]} for r in incoming])
        write_json(SEEDS, {"生成时间": now, "统计": {"机型数": len(seeds), "OTA版本总数": sum(len(d["OTA版本"]) for d in seeds)}, "机型": seeds})
    summary = {"生成时间": now, "候选机型数": len(devices), "新增版本数": added,
               "状态统计": dict(Counter(r["状态"] for r in reports)), "机型": sorted(reports, key=lambda x: x["型号"])}
    write_json(BASE / "ota/pending_discovery.json", summary)
    print(f"Saved discovery report; {added} real firmware releases added", flush=True)


if __name__ == "__main__":
    main()
