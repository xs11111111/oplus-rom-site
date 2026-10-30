# -*- coding: utf-8 -*-
"""从 OPLUS 标准格式数据库生成网站分片数据。

输出（public/data/）：
  meta.json           生成时间 / 品牌统计
  oppo.json           品牌 OPPO 的机型 + 版本
  oneplus.json        品牌 一加
  realme.json         品牌 真我

用法：python tools/build_site_data.py
"""

import json
import os
import time
from collections import Counter, defaultdict
from rom_regions import is_site_visible

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(BASE, "database", "OPLUS全部版本信息_CN_标准格式.json")
# 联想：独立数据源（无 OTA版本/安全补丁，线刷为主），与 OPLUS 合并输出
LENOVO_DB = os.path.join(BASE, "database", "联想线刷_标准格式.json")
# vivo / iQOO：独立数据源（vivo 官方 OTA 全量包 / 增量包）
VIVO_DB = os.path.join(BASE, "database", "VIVO_iQOO_CN_标准格式.json")
OUT = os.path.join(BASE, "public", "data")

BRAND_KEY = {
    "OPPO": "oppo",
    "一加": "oneplus",
    "真我": "realme",
    "联想": "lenovo",
    "vivo": "vivo",
    "iQOO": "iqoo",
}

_KEEP = (
    "机型", "型号", "版本", "类型", "OTA版本", "安全补丁",
    "地区",
)


def main():
    rows = []
    with open(DB, encoding="utf-8-sig") as f:
        data = json.load(f)
    rows += data.get("结果", data) if isinstance(data, dict) else data
    if os.path.exists(LENOVO_DB):
        try:
            with open(LENOVO_DB, encoding="utf-8-sig") as f:
                ldata = json.load(f)
            lrows = ldata.get("结果", ldata) if isinstance(ldata, dict) else ldata
            rows = rows + [r for r in lrows if str(r.get("品牌") or "").strip() == "联想"]
        except Exception:
            pass
    if os.path.exists(VIVO_DB):
        try:
            with open(VIVO_DB, encoding="utf-8-sig") as f:
                vdata = json.load(f)
            vrows = vdata.get("结果", vdata) if isinstance(vdata, dict) else vdata
            rows = rows + [r for r in vrows
                           if str(r.get("品牌") or "").strip() in ("vivo", "iQOO")]
        except Exception:
            pass

    rows = [r for r in rows if is_site_visible(r)]
    os.makedirs(OUT, exist_ok=True)
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    meta = {
        "生成时间": now,
        "说明": "OPLUS(OPPO/一加/真我) 国行 ROM 版本目录（下载链接需登录后按型号+版本通过接口查询）",
        "品牌": {},
        "统计": {"总版本数": len(rows)},
    }

    groups = defaultdict(list)
    for r in rows:
        brand = str(r.get("品牌") or "").strip()
        if brand not in BRAND_KEY:
            continue
        groups[brand].append(r)

    catalog_path = os.path.join(BASE, "database", "OPLUS机型目录_CN.json")
    catalog = []
    if os.path.exists(catalog_path):
        with open(catalog_path, encoding="utf-8-sig") as f:
            catalog = [r for r in json.load(f).get("机型", []) if is_site_visible(r)]
    for model in catalog:
        if model.get("品牌") in BRAND_KEY:
            groups.setdefault(model["品牌"], [])

    for brand in sorted(groups, key=lambda b: -len(groups[b])):
        brand_rows = groups[brand]
        # 机型汇总（机型+型号，含版本数）
        model_map = defaultdict(int)
        for r in brand_rows:
            key = (str(r.get("机型") or "").strip(), str(r.get("型号") or "").strip())
            model_map[key] += 1
        known_codes = {code for _, code in model_map}
        for r in catalog:
            if r.get("品牌") == brand and r.get("型号") not in known_codes:
                model_map[(r["机型"], r["型号"])] = 0
                known_codes.add(r["型号"])
        models = [
            {"机型": k[0], "型号": k[1], "版本数": v}
            for k, v in sorted(
                model_map.items(),
                key=lambda kv: (-kv[1], kv[0][0], kv[0][1]),
            )
        ]
        # 版本明细（精简字段，不含链接；链接只能通过 /api/link 查询）
        versions = []
        for r in brand_rows:
            v = {k: r.get(k, "") for k in _KEEP}
            versions.append(v)
        versions.sort(
            key=lambda x: (str(x.get("机型")), str(x.get("型号")), str(x.get("版本")))
        )
        key = BRAND_KEY[brand]
        payload = {
            "生成时间": now,
            "品牌": brand,
            "统计": {"机型数": len(models), "版本数": len(versions)},
            "机型": models,
            "版本": versions,
        }
        path = os.path.join(OUT, key + ".json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        meta["品牌"][brand] = {
            "文件": key + ".json",
            "机型数": len(models),
            "版本数": len(versions),
        }
        meta["统计"][brand] = len(versions)
        print(f"{brand}: {len(models)} 机型 / {len(versions)} 版本 -> {key}.json")

    with open(os.path.join(OUT, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    print("meta.json 已生成")
    total = sum(v for k, v in meta["统计"].items() if k != "总版本数")
    print(f"完成：{total} 条版本目录（源库 {len(rows)} 条，链接需登录后通过接口查询）")


if __name__ == "__main__":
    main()
