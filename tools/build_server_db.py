# -*- coding: utf-8 -*-
"""合并全部品牌数据库 -> database/_server_db.json

网站 /api/link（按型号+版本查链接）读取的就是这个合并库（经 AES-GCM 加密后放 KV）。
之前只上传 OPLUS 一个文件，导致联想/vivo/iQOO 只有版本目录、查不到链接。

来源：OPLUS(OPPO/一加/真我) + 联想 + vivo/iQOO
用法：python tools/build_server_db.py
"""

import json
import os
import time
from rom_regions import is_site_visible

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(BASE, "database", "_server_db.json")

SOURCES = [
    ("OPLUS全部版本信息_CN_标准格式.json", None),
    ("联想线刷_标准格式.json", {"联想"}),
    ("VIVO_iQOO_CN_标准格式.json", {"vivo", "iQOO"}),
]


def load(path):
    with open(path, encoding="utf-8-sig") as f:
        data = json.load(f)
    return data.get("结果", data) if isinstance(data, dict) else data


def main():
    rows, seen, stat = [], set(), {}
    for name, brands in SOURCES:
        path = os.path.join(BASE, "database", name)
        if not os.path.exists(path):
            print("跳过（不存在）:", name)
            continue
        n = 0
        for r in load(path):
            if not is_site_visible(r):
                continue
            brand = str(r.get("品牌") or "").strip()
            if brands and brand not in brands:
                continue
            key = (brand, str(r.get("型号") or ""), str(r.get("版本") or ""),
                   str(r.get("类型") or ""))
            if key in seen:
                continue
            seen.add(key)
            rows.append(r)
            stat[brand] = stat.get(brand, 0) + 1
            n += 1
        print(f"{name}: +{n}")

    payload = {
        "生成时间": time.strftime("%Y-%m-%d %H:%M:%S"),
        "说明": "网站查询合并库（OPLUS + 联想 + vivo/iQOO）",
        "结果": rows,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    size = os.path.getsize(OUT)
    print(f"合并库: {len(rows)} 条 / {size/1048576:.2f} MB -> {OUT}")
    print("品牌分布:", stat)


if __name__ == "__main__":
    main()
