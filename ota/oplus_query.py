# -*- coding: utf-8 -*-
"""OPLUS(OPPO/一加/真我) OTA 查询核心（移植自本地查询OTA链接.py）。

依赖：pip install realme-ota requests
"""

import json
import sys
import re
import threading
import time

import requests
from realme_ota.utils.request import Request

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

REGIONS = {
    "97": ("CN China", "10010111"),
    "CN": ("CN China", "10010111"),
    "GL": ("Global", "10100111"),
    "IN": ("India", "00011011"),
    "EU": ("Europe", "01000100"),
    "NA": ("North America", "10100001"),
    "SG": ("Singapore", "00101100"),
    "RU": ("Russia", "00110111"),
    "TR": ("Turkey", "01010001"),
    "TH": ("Thailand", "00111001"),
    "ID": ("Indonesia", "00110011"),
    "TW": ("Taiwan", "00011010"),
    "MY": ("Malaysia", "00111000"),
    "VN": ("Vietnam", "00111100"),
    "APC": ("Asia Pacific", "10100100"),
    "OCA": ("Oceania", "10100101"),
    "MEA": ("Middle East Africa", "10100110"),
    "SA": ("Saudi Arabia", "10000011"),
    "PH": ("Philippines", "00111110"),
    "LATAM": ("Latin America", "10011010"),
    "LK": ("Sri Lanka", "01100000"),
    "EG": ("Egypt", "01110101"),
    "BR": ("Brazil", "10011110"),
    "KZ": ("Kazakhstan", "01011010"),
    "MX": ("Mexico", "01111011"),
}

# CN 服务器的轮询顺序（失败时换端点）
SERVER_ORDER = {
    "97": [1, 3, 0, 2],
    "CN": [1, 3, 0, 2],
    "GL": [0],
    "IN": [2],
    "EU": [3],
    "NA": [0], "SG": [0], "RU": [0], "TR": [0], "TH": [0],
    "ID": [0], "TW": [0], "MY": [0], "VN": [0],
    "APC": [0], "OCA": [0], "MEA": [0], "SA": [0], "PH": [0],
    "LATAM": [0], "LK": [0], "EG": [0], "BR": [0], "KZ": [0], "MX": [0],
}

REQ = {"total": 0, "ok": 0, "fail": 0, "empty": 0}
req_lock = threading.Lock()


def get_request_stats():
    with req_lock:
        return dict(REQ)


def query_ota(model, ota_version, nv, region, timeout=30, proxy=None, model_override=None):
    """查询单个 OTA 版本，返回解密后的 JSON。"""
    if region != 1:
        from oplus_v6 import query_v6
        return query_v6(model, ota_version, nv, region, timeout, proxy, model_override=model_override)
    # Preserve the proven legacy CN protocol for existing domestic devices.
    request = Request(
        req_version=2,
        model=model_override or model,
        ota_version=ota_version,
        rui_version=6,
        nv_identifier=nv,
        region=region,
    )
    request.set_vars()
    request.set_body_headers()
    proxies = {"http": proxy, "https": proxy} if proxy else None
    resp = requests.post(
        request.url,
        data=request.body,
        headers=request.headers,
        timeout=timeout,
        proxies=proxies,
    )
    request.validate_response(resp)
    content = json.loads(
        request.decrypt(json.loads(resp.content)[request.resp_key])
    )
    request.validate_content(content)
    return content


def extract_download(content):
    """从响应中提取 (链接, MD5, 大小)。"""
    comps = sorted(content.get("components") or [], key=lambda c: c.get("componentName") != "my_manifest")
    for c in comps:
        pk = c.get("componentPackets") or {}
        for key in ("manualUrl", "url"):
            u = pk.get(key)
            if u and str(u).startswith("http"):
                return u, pk.get("md5") or "", pk.get("size") or ""
    text = json.dumps(content, ensure_ascii=False)
    m = re.search(r"https?://[^\s\"']+", text)
    if m:
        return m.group(0), "", ""
    return "", "", ""


def query_with_retry(model, ota_version, nv, order, timeout=30, proxy=None, model_override=None):
    """按服务器顺序查询，返回 (content, region_num)；全部失败返回 (None, None)。
    CN 旧接口无结果或失败时先回退同地区 v6；确认空结果后停止跨区轮询。"""
    endpoints = [(region, modern_cn) for region in order
                 for modern_cn in ((False, True) if region == 1 else (False,))]
    for region_num, modern_cn in endpoints:
        with req_lock:
            REQ["total"] += 1
        t0 = time.time()
        try:
            if modern_cn:
                from oplus_v6 import query_v6
                query = query_v6
            else:
                query = query_ota
            content = query(
                model, ota_version, nv, region_num,
                timeout=timeout, proxy=proxy, **({'model_override': model_override} if model_override else {}),
            )
            dl, _, _ = extract_download(content)
            dt = time.time() - t0
            if not dl:
                with req_lock:
                    REQ["fail"] += 1
                print(f"  返回无链接 server={region_num} 耗时{dt:.1f}s", flush=True)
                continue
            new_ota = content.get("realOtaVersion") or content.get("otaVersion") or ""
            with req_lock:
                REQ["ok"] += 1
            print(f"  成功 server={region_num} 耗时{dt:.1f}s -> {new_ota or '?'}", flush=True)
            return content, region_num
        except Exception as e:
            dt = time.time() - t0
            msg = str(e)
            if "2004" in msg or "v6 response 304" in msg or "artifactV1Result is empty" in msg or "empty" in msg.lower():
                with req_lock:
                    REQ["empty"] += 1
                print(
                    f"  空结果 server={region_num} 耗时{dt:.1f}s "
                    f"（该版本无更新），停止轮询",
                    flush=True,
                )
                if region_num == 1 and not modern_cn:
                    print("  CN 旧接口无结果，尝试同地区 v6", flush=True)
                    continue
                return None, None
            with req_lock:
                REQ["fail"] += 1
            print(
                f"  失败 server={region_num} 耗时{dt:.1f}s "
                f"{type(e).__name__}: {msg[:120]}",
                flush=True,
            )
            continue
    return None, None
