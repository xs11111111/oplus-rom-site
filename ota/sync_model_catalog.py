"""Refresh complete model lists; never invent firmware or confirmed OTA seeds.

Devices without a known OTA seed remain pending. discover_pending.py probes
model-derived query candidates and promotes only actual official responses.
"""
import os
import re
import time
from collections import Counter

import requests

from sync_upstream import BASE, read_json, write_json

REPO = "KHwang9883/MobileModels"
SOURCES = (("oppo_cn.md", "OPPO", "CN"), ("oppo_global_en.md", "OPPO", "GL"),
           ("realme_cn.md", "真我", "CN"), ("realme_global_en.md", "真我", "GL"),
           ("oneplus_en.md", "一加", None))


def domestic_oneplus_names(text):
    """Use the source's Chinese labels; remove shared overseas SKU qualifiers.

    A code can be sold in China and overseas, so keep only its domestic label
    instead of displaying e.g. 'China / North America' as a Chinese model name.
    """
    names = {}
    foreign = re.compile(r"国际|全球|海外|印度|欧洲|北美|美版|日版|韩版|欧版|T-Mobile|Sprint|Visible|Verizon", re.I)
    for line in text.splitlines():
        match = re.match(r"^((?:`[^`]+`\s*)+)[：:]\s*(.+)$", line)
        if not match:
            continue
        parts = [p.strip() for p in match[2].split("/") if not foreign.search(p)]
        if not parts or not parts[0].startswith("一加"):
            continue
        name = " / ".join(parts)
        for code in re.findall(r"`([^`]+)`", match[1]):
            names[code.strip().upper()] = name
    return names


def parse_models(text, brand, fixed_region):
    out = []
    for line in text.splitlines():
        match = re.match(r"^((?:`[^`]+`\s*)+)[：:]\s*(.+)$", line)
        if not match:
            continue
        name = re.sub(r"\[([^]]+)\]\([^)]*\)", r"\1", match[2]).strip()
        for code in re.findall(r"`([^`]+)`", match[1]):
            code = code.strip().upper()
            regions = [fixed_region] if fixed_region else []
            if not regions:
                if "China" in name:
                    regions.append("CN")
                if "India" in name:
                    regions.append("IN")
                if "Europe" in name:
                    regions.append("EU")
                if any(word in name for word in ("Global", "North America", "T-Mobile", "Sprint")) or not regions:
                    regions.append("GL")
            for region in regions:
                out.append({"品牌": brand, "机型": name, "型号": code, "地区": region,
                            "来源": REPO, "状态": "待取得OTA种子"})
    return out


def main():
    session = requests.Session()
    session.headers["User-Agent"] = "xs-rom-model-catalog"
    gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
    if gh_token:
        session.headers["Authorization"] = f"Bearer {gh_token}"
    response = session.get(f"https://api.github.com/repos/{REPO}/commits/master", timeout=60)
    if response.status_code in (403, 429):
        sha = "master"
    else:
        response.raise_for_status()
        sha = response.json()["sha"]
    chinese = session.get(f"https://raw.githubusercontent.com/{REPO}/{sha}/brands/oneplus.md", timeout=60)
    chinese.raise_for_status()
    domestic_names = domestic_oneplus_names(chinese.content.decode("utf-8-sig"))
    if not domestic_names:
        raise RuntimeError("No Chinese OnePlus model labels parsed; preserving existing catalogs")
    rows = []
    for filename, brand, region in SOURCES:
        response = session.get(f"https://raw.githubusercontent.com/{REPO}/{sha}/brands/{filename}", timeout=60)
        response.raise_for_status()
        devices = parse_models(response.content.decode("utf-8-sig"), brand, region)
        if not devices:
            raise RuntimeError(f"No model rows parsed from {filename}")
        rows.extend(devices)
    for row in rows:
        if row["品牌"] == "一加" and row["地区"] == "CN":
            row["原始名称"] = row["机型"]
            row["机型"] = domestic_names.get(row["型号"], row["机型"])
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    for domestic in (True, False):
        scope = "CN" if domestic else "海外"
        path = BASE / f"database/OPLUS机型目录_{scope}.json"
        devices = {(r["型号"], r["地区"]): r for r in read_json(path, "机型")}
        for row in rows:
            if (row["地区"] == "CN") == domestic:
                key = (row["型号"], row["地区"])
                if key in devices and row["机型"] not in devices[key]["机型"] and not (domestic and row["品牌"] == "一加"):
                    row["机型"] = devices[key]["机型"] + " / " + row["机型"]
                devices[key] = row
        seeds = read_json(BASE / ("ota/ota_seeds.json" if domestic else "ota/ota_seeds_overseas.json"), "机型")
        for seed in seeds:
            key = (seed["型号"], seed.get("地区") or "CN")
            devices[key] = {**devices.get(key, {}), **{k: seed.get(k) or ("CN" if k == "地区" else "")
                           for k in ("品牌", "机型", "型号", "地区")}, "状态": "每日OTA查询"}
        result = sorted(devices.values(), key=lambda r: (r["品牌"], r["机型"], r["型号"], r["地区"]))
        payload = {"生成时间": now, "来源": REPO, "上游提交": sha,
                   "统计": {"机型地区数": len(result), "按品牌": dict(Counter(r["品牌"] for r in result)),
                          "按状态": dict(Counter(r["状态"] for r in result))}, "机型": result}
        write_json(path, payload)
        print(scope, payload["统计"])


if __name__ == "__main__":
    main()
