# -*- coding: utf-8 -*-
"""把 rom.oppo.help 抓取结果里的 VIVO / iQOO 数据导入站点标准库。

来源文件结构（按机型）：
  品牌/子品牌/机型/机型代码(PD 码)/ROMs[]
  每个 ROM 含 BaseUrl(线刷全量包) + BaseVersion + ComboUrl(XML 引导) +
  PreloadUrl(预装镜像) + VgcUrl(运营商包)，全部是 vivo 官方 sysupwrrdl CDN 直链。

同时把每个机型「最新的真实版本号」写进 ota/vivo_seeds.json，
让官方 OTA 接口（必须用真实在售版本作种子）每天继续往后跟踪新版本。

用法：
  python tools/import_vivo_romhelp.py --input "F:\\...\\rom.oppo.help_全部.json"
"""

import argparse
import collections
import io
import json
import os
import re
import sys
import time
import urllib.request

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB = os.path.join(BASE, "database", "VIVO_iQOO_CN_标准格式.json")
SEEDS = os.path.join(BASE, "ota", "vivo_seeds.json")
MD_CACHE = os.path.join(BASE, "ota", "cache", "vivo_cn.md")
MD_URL = "https://raw.githubusercontent.com/KHwang9883/MobileModels/master/brands/vivo_cn.md"

DEFAULT_INPUT = r"F:\真我\bin\固件链接整合\00_汇总\rom.oppo.help_全部.json"


def load_vivo_models():
    """MobileModels 的 vivo/iQOO 机型表：PD 码 -> V 码列表 / 机型名"""
    try:
        os.makedirs(os.path.dirname(MD_CACHE), exist_ok=True)
        if not os.path.exists(MD_CACHE) or time.time() - os.path.getmtime(MD_CACHE) > 7 * 86400:
            with urllib.request.urlopen(MD_URL, timeout=60) as r:
                io.open(MD_CACHE, "wb").write(r.read())
    except Exception as e:
        print("  机型表下载失败（用现有缓存）:", e)
    pd2v, pd2name = collections.defaultdict(list), {}
    if not os.path.exists(MD_CACHE):
        return pd2v, pd2name
    txt = io.open(MD_CACHE, encoding="utf-8").read()
    cur_name = cur_code = ""
    for line in txt.split("\n"):
        m = re.match(r"\*\*(.+?)\s*\(`([A-Za-z0-9]+)`\):\*\*", line.strip())
        if m:
            cur_name, cur_code = m.group(1).strip(), m.group(2).strip()
            if cur_code:
                pd2name.setdefault(cur_code, cur_name)
            continue
        m = re.match(r"`([A-Za-z0-9]+)`:", line.strip())
        if m and cur_code and m.group(1) not in pd2v[cur_code]:
            pd2v[cur_code].append(m.group(1))
    return pd2v, pd2name


def norm_codes(raw):
    """机型代码可能是 'PD2309, PD2359' 或带 MA 后缀，统一成一串 PD 码"""
    out = []
    for c in re.split(r"[,，/\s]+", str(raw or "")):
        c = c.strip().upper()
        if not c:
            continue
        c = re.sub(r"MA$", "", c)
        if c and c not in out:
            out.append(c)
    return out


def vkey(s):
    nums = re.findall(r"\d+", str(s or ""))
    return [int(x) for x in nums[:6]] or [0]


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", default=DEFAULT_INPUT)
    args = ap.parse_args()
    if not os.path.exists(args.input):
        print("找不到输入文件:", args.input)
        return 1

    data = json.load(io.open(args.input, encoding="utf-8-sig"))
    rows = data.get("数据", data) if isinstance(data, dict) else data
    vivo = [r for r in rows if str(r.get("品牌") or "").upper() == "VIVO"]
    print(f"输入机型 {len(rows)} 个，其中 VIVO/iQOO {len(vivo)} 个")

    pd2v, pd2name = load_vivo_models()
    print(f"机型表: {len(pd2v)} 个 PD 码")

    # 已有库（OTA 抓的也在这里）
    if os.path.exists(DB):
        old = json.load(io.open(DB, encoding="utf-8-sig"))
        db_rows = old.get("结果", old) if isinstance(old, dict) else old
    else:
        db_rows = []
    have = {(str(r.get("型号")), str(r.get("版本")), str(r.get("类型"))) for r in db_rows}

    added = skipped_model = 0
    seed_map = {}
    for rec in vivo:
        brand = "iQOO" if str(rec.get("子品牌") or "").lower() == "iqoo" else "vivo"
        codes = norm_codes(rec.get("机型代码"))
        market = ""
        vcodes = []
        for c in codes:
            market = market or pd2name.get(c, "")
            for v in pd2v.get(c, []):
                if v not in vcodes:
                    vcodes.append(v)
        if not vcodes:
            # 机型表里没有（Pad/双码等）：用 PD 码占位，保证仍能按代码匹配
            vcodes = codes[:1]
            if not vcodes:
                skipped_model += 1
                continue
        market = market or (str(rec.get("机型") or "").strip() + "（" + "/".join(codes) + "）")

        roms = rec.get("ROMs") or []
        if not roms:
            continue
        best = max(roms, key=lambda x: vkey(x.get("BaseVersion") or x.get("VersionShow")))
        for code in codes[:1]:
            bs = [str(best.get("BaseVersion") or best.get("VersionShow") or "").strip()]
            for x in sorted(roms, key=lambda x: vkey(x.get("BaseVersion") or ""), reverse=True):
                v = str(x.get("BaseVersion") or x.get("VersionShow") or "").strip()
                if v and v not in bs:
                    bs.append(v)
                if len(bs) >= 4:
                    break
            dtype = "tablet" if re.match(r"DPD", code) else "phone"
            seed_map[(code, tuple(vcodes[:2]))] = {
                "market": market, "brand": brand, "device": vcodes[0],
                "model_sw": code, "type": dtype, "android": 16, "base_versions": bs,
            }

        for rom in roms:
            ver = str(rom.get("BaseVersion") or rom.get("VersionShow") or "").strip()
            url = str(rom.get("BaseUrl") or "").strip()
            if not ver or not url:
                continue
            rec_out = {
                "品牌": brand,
                "机型": market,
                "型号": vcodes[0],
                "类型": "线刷包",
                "版本": ver,
                "版本名": str(rom.get("VersionShow") or ver).strip(),
                "OTA版本": str(rom.get("ComboVersion") or "").strip(),
                "安全补丁": "",
                "地区": "CN",
                "文件名": str(rom.get("BaseName") or "").strip(),
                "大小(字节)": str(rom.get("BaseLength") or "").strip(),
                "SHA256": str(rom.get("BaseChecksum") or "").strip(),
                "链接": url,
                "XML引导": str(rom.get("ComboUrl") or "").strip(),
                "预装镜像": str(rom.get("PreloadUrl") or "").strip(),
                "VGC包": str(rom.get("VgcUrl") or "").strip(),
                "添加时间": str(rom.get("AddTime") or "").strip(),
                "来源": "rom.oppo.help（vivo 官方 CDN）",
                "状态": "ok",
                "错误": "",
            }
            for dev in vcodes:
                r2 = dict(rec_out)
                r2["型号"] = dev
                key = (dev, ver, "线刷包")
                if key in have:
                    continue
                have.add(key)
                db_rows.append(r2)
                added += 1

    payload = {
        "生成时间": time.strftime("%Y-%m-%d %H:%M:%S"),
        "说明": "vivo / iQOO 国行 ROM（官方 OTA 全量包 + 官方售后线刷包）",
        "结果": db_rows,
    }
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    io.open(DB, "w", encoding="utf-8").write(json.dumps(payload, ensure_ascii=False, indent=1))
    print(f"导入完成：新增 {added} 条，库中合计 {len(db_rows)} 条 -> {DB}")

    # 种子：合并进 ota/vivo_seeds.json（按 model_sw 去重，保留已有成功记录）
    try:
        doc = json.load(io.open(SEEDS, encoding="utf-8-sig")) if os.path.exists(SEEDS) else {"设备": []}
    except Exception:
        doc = {"设备": []}
    exist = {str(s.get("model_sw")) for s in doc.get("设备", [])}
    n = 0
    for (code, _vc), seed in seed_map.items():
        if code in exist:
            continue
        doc.setdefault("设备", []).append(seed)
        exist.add(code)
        n += 1
    doc["_说明"] = ("vivo/iQOO OTA 种子：base_versions 必须是该机型真实在售版本号，"
                    "脚本会用第一个成功的版本查询并自动把结果写成下次的种子。")
    io.open(SEEDS, "w", encoding="utf-8").write(json.dumps(doc, ensure_ascii=False, indent=1))
    print(f"种子新增 {n} 个，合计 {len(doc.get('设备', []))} 个 -> {SEEDS}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
