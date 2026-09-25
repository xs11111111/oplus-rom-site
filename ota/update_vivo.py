# -*- coding: utf-8 -*-
"""vivo / iQOO 国行 OTA 全量包每日更新（官方 sysupgrade.vivo.com.cn 接口）。

协议来源：VIVO-OTA-Tracker（AES-128-CBC + 自定义协议包），本文件为自包含实现。
接口特性：必须用「该机型真实在售版本号」作为种子，服务器才会返回可升级的新版本
          （随手编的版本号会返回 retcode 210 / No update），因此用 ota/vivo_seeds.json
          维护每个机型的种子版本；每次查询成功后会把这个新版本写成下一次的种子（自动接续）。

输出：database/VIVO_iQOO_CN_标准格式.json（站点标准格式，含链接）
用法：python ota/update_vivo.py [--threads 4]
"""

import argparse
import base64
import concurrent.futures as futures
import gzip
import io
import json
import os
import random
import ssl
import sys
import time
import urllib.parse
import urllib.request
import zlib

try:
    from Crypto.Cipher import AES
    from Crypto.Util.Padding import pad, unpad
except ImportError:  # pragma: no cover
    AES = None

_HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.dirname(_HERE)
SEEDS = os.path.join(_HERE, "vivo_seeds.json")
OUT = os.path.join(BASE, "database", "VIVO_iQOO_CN_标准格式.json")

API = "https://sysupgrade.vivo.com.cn/vgc/v2/getVgcAndPatch.do?"
TOKEN_NATIVE = "jnisgmain_v2@com.bbk.updater"
AES_IV = bytes.fromhex("047cd76d65d3b28b4ccc2c0246681aa6")
AES_KEY_V1 = bytes.fromhex("5da590863052089893199b2a901b6470")
AES_KEY_V2 = bytes.fromhex("836e75afddae728551ad22b2bae6ca57")
FILE_BASE = "https://sysuptxdl.vivo.com.cn/upgrade/oem/files/"

_CTX = ssl.create_default_context()
_CTX.check_hostname = False
_CTX.verify_mode = ssl.CERT_NONE


# --------------------------------------------------------------------------- 协议
def _aes_encrypt(data: bytes, kv: int) -> bytes:
    key = AES_KEY_V1 if kv == 1 else AES_KEY_V2
    return AES.new(key, AES.MODE_CBC, AES_IV).encrypt(pad(data, 16))


def _aes_decrypt(data: bytes, kv: int) -> bytes:
    key = AES_KEY_V1 if kv == 1 else AES_KEY_V2
    return unpad(AES.new(key, AES.MODE_CBC, AES_IV).decrypt(data), 16)


def _build_package(kv: int, data: bytes) -> bytes:
    token = TOKEN_NATIVE.encode("utf-8")
    header = bytearray()
    header += (1).to_bytes(2, "big")
    header += len(token).to_bytes(1, "big")
    header += token
    header += kv.to_bytes(2, "big")
    header += (5).to_bytes(1, "big")            # msg_type=5 加密
    crc = zlib.crc32(bytes(header)) & 0xFFFFFFFF
    out = bytearray()
    out += (16 + len(token)).to_bytes(2, "big")
    out += crc.to_bytes(8, "big")
    out += header
    out += data
    return bytes(out)


def _encrypt_param(plaintext: str, kv: int = 2) -> str:
    return base64.urlsafe_b64encode(
        _build_package(kv, _aes_encrypt(plaintext.encode("utf-8"), kv))
    ).decode("ascii")


def _decrypt_response(b64: str, kv: int = 2) -> str:
    # 服务器返回的是「URL 编码过的 base64」（可能带 %3D、- _ 等），需先反转义再补 padding
    s = urllib.parse.unquote(b64.strip())
    s = s.replace("-", "+").replace("_", "/")
    pad_len = 4 - len(s) % 4
    if pad_len != 4:
        s += "=" * pad_len
    raw = base64.b64decode(s)
    header_len = int.from_bytes(raw[:2], "big")
    return _aes_decrypt(raw[header_len:], kv).decode("utf-8", errors="replace")


def _http_post(url: str, body: str, timeout: int = 60) -> str:
    req = urllib.request.Request(
        url,
        data=body.encode("utf-8"),
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": "okhttp/4.3.23",
            "Host": "sysupgrade.vivo.com.cn",
            "Accept-Encoding": "gzip",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout, context=_CTX) as r:
        content = r.read()
    if content[:2] == b"\x1f\x8b":
        try:
            content = gzip.decompress(content)
        except Exception:
            pass
    return content.decode("utf-8", errors="replace")


# --------------------------------------------------------------------------- 参数
def _build_params(seed: dict, version: str) -> dict:
    model_sw = str(seed.get("model_sw") or "").strip()      # 例如 PD2408
    device = str(seed.get("device") or "").strip()           # 例如 V2408A
    is_phone = str(seed.get("type") or "phone").lower() != "tablet"
    android_ver = int(seed.get("android") or 16)

    if ".W" in version:
        full_sw = version + ".V000L1"
        full_ver = f"{model_sw}_A_{version}.V000L1"
        version_long = f"{model_sw}_N_{model_sw}MA_{version}.V000L1"
    else:
        full_sw = version
        full_ver = f"{model_sw}_A_{version}"
        version_long = f"{model_sw}_N_{model_sw}MA_{version}"

    params = {
        "vgcNewActiveVer": "", "nt": "WIFI", "vgcSwVer": "1.1.1", "fullVer": full_ver,
        "emmcid": "", "sm1": "null", "sm2": "null", "model": model_sw, "hasVgc": 1,
        "vgcNewPassiveVer": "", "ch": "N", "gn": 0, "newActiveVer": "",
        "version": version_long, "st2": 0, "cu": "N", "srm2": 0, "srm1": 0,
        "cy": "CN-ZH", "sn2": "null", "ne": "null", "sn1": "null",
        "public_model": device, "newPassiveVer": "", "hwVer": model_sw + "MA",
        "swVer": full_sw, "language": "zh_CN", "isMan": 1,
        "isFull": 1 if seed.get("isfull", True) else 0,
        "protocalversion": "1.0", "checkTrige": "MANUL", "isstlifeover": "false",
        "hwFingerprint": "",
    }
    if is_phone:
        params.update({
            "vgcCu": "V000", "sf": 1, "si": "null", "dType": "phone", "s_n": "null",
            "elapsedtime": 140000 + random.randint(0, 80000),
            "st1": 100000 + random.randint(0, 60000),
            "imei": "".join(str(random.randint(0, 9)) for _ in range(15)),
            "ms": 0, "mtype": "no", "radiotype": "L",
        })
    else:
        params.update({
            "romVersion": f"Funtouch {android_ver}.0",
            "occurTime": time.strftime("%y_%m_%d-%H_%M_%S"),
            "vgcCu": "NULL", "battery": 69, "sf": 0, "si": "",
            "oem": f"{model_sw}_CN-ZH_FULL_SC_NULL", "dType": "tablet",
            "oemProjects": f"{model_sw}+{model_sw}B", "verName": "1.1.1.1",
            "elapsedtime": 2000000 + random.randint(0, 500000),
            "verCode": "000000001", "st1": 0,
            "snp": str(seed.get("snp") or "A0000000000000A"),
            "imei": "", "sdkVersion": 34, "isCharge": "false", "ms": -1,
            "mtype": "FULL_SC", "radiotype": "A",
        })
    return params


def _pick(obj, key, default=""):
    try:
        v = obj.get(key)
        return default if v is None else v
    except Exception:
        return default


def query_once(seed: dict, version: str, timeout: int = 60) -> dict:
    """查询一次，返回 {ok, version, pk_name, size, sha256, h5, os_ver, ard_ver, sec_patch, raw}"""
    body = "jvq_param=" + _encrypt_param(
        "&".join(f"{k}={v}" for k, v in _build_params(seed, version).items())
    )
    text = _http_post(API, body, timeout=timeout)
    if not text.startswith(("ACw", "ACo")):
        return {"ok": False, "error": "接口返回异常: " + text[:120]}
    plain = _decrypt_response(text)
    try:
        obj = json.loads(plain)
    except Exception:
        return {"ok": False, "error": "响应解析失败: " + plain[:120]}
    if obj.get("retcode") not in (0, "0"):
        return {"ok": False, "error": f"retcode={obj.get('retcode')} {obj.get('message', '')}"}
    patch = _pick(obj.get("data") or {}, "patch") or {}
    ext = _pick(obj.get("data") or {}, "ext") or {}
    pk_name = str(_pick(patch, "pkName")).strip()
    ver = str(_pick(patch, "version")).strip()
    if not pk_name or not ver:
        return {"ok": False, "error": "响应缺少 pkName/version"}
    return {
        "ok": True,
        "version": ver,
        "pk_name": pk_name,
        "size": str(_pick(patch, "pkLen")).strip(),
        "sha256": str(_pick(patch, "pkSha256")).strip(),
        "h5": str(_pick(patch, "h5Url")).strip(),
        "os_ver": str(_pick(patch, "osVer")).strip(),
        "ard_ver": str(_pick(patch, "ardVer")).strip(),
        "sec_patch": str(_pick(ext, "ggBugDate")).strip(),
        "ota_type": str(_pick(patch, "otaType")).strip(),
        "url": FILE_BASE + pk_name,
    }


# 已知真实版本池：新机型猜不中自己的版本时，会拿这些版本逐个试（命中即说明该版本确实在售）
KNOWN_POOL = [
    "16.1.16.5.W10", "16.1.19.7.W10", "15.1.16.5.W10", "15.1.19.1.W10",
    "8.7.22", "8.7.30",
]


def query_seed(seed: dict, pool=None) -> dict:
    """先试种子自带版本；失败再试全站已知真实版本池；全量包优先，其次增量包。"""
    own = seed.get("base_versions") or ([seed["base"]] if seed.get("base") else [])
    cands = []
    for v in list(own) + list(pool or []) + KNOWN_POOL:
        if v and v not in cands:
            cands.append(v)
    cands = cands[:7]                       # 控制请求量（自带种子优先，其后才是版本池）

    modes = [True, False] if seed.get("isfull", True) else [False, True]
    last = ""
    for isfull in modes:
        seed["isfull"] = isfull
        for v in cands:
            try:
                r = query_once(seed, v)
            except Exception as e:
                r = {"ok": False, "error": f"{type(e).__name__}: {e}"}
            if r.get("ok"):
                r["used_base"] = v
                r["is_full"] = isfull
                return r
            last = r.get("error", "")
            time.sleep(0.5)
    seed["isfull"] = True
    return {"ok": False, "error": last or "无可用种子版本"}


# --------------------------------------------------------------------------- 主流程
def load_rows(path):
    if not os.path.exists(path):
        return []
    try:
        with io.open(path, encoding="utf-8-sig") as f:
            data = json.load(f)
        return data.get("结果", data) if isinstance(data, dict) else data
    except Exception:
        return []


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    if AES is None:
        print("缺少 pycryptodome：pip install pycryptodome")
        return 1

    ap = argparse.ArgumentParser()
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--limit", type=int, default=0, help="只跑前 N 个种子（调试用）")
    args = ap.parse_args()

    if not os.path.exists(SEEDS):
        print("缺少种子文件:", SEEDS)
        return 1
    with io.open(SEEDS, encoding="utf-8-sig") as f:
        seed_doc = json.load(f)
    seeds = seed_doc.get("设备", [])
    if args.limit:
        seeds = seeds[: args.limit]
    print(f"vivo/iQOO 种子 {len(seeds)} 个，线程 {args.threads}")

    rows = load_rows(OUT)
    have = {(str(r.get("型号")), str(r.get("版本"))) for r in rows}
    # 版本池：把库里已确认的真实版本也拿去给别的机型试
    pool = []
    for r in rows:
        v = str(r.get("版本") or "").strip()
        if v and v not in pool:
            pool.append(v)
    added, updated, failed = 0, 0, []

    with futures.ThreadPoolExecutor(max_workers=max(1, args.threads)) as ex:
        futs = {ex.submit(query_seed, s, pool): s for s in seeds}
        for fut in futures.as_completed(futs):
            seed = futs[fut]
            name = f"{seed.get('market') or seed.get('device')}"
            try:
                r = fut.result()
            except Exception as e:
                r = {"ok": False, "error": str(e)}
            if not r.get("ok"):
                err = str(r.get("error") or "")
                if "210" in err:
                    # retcode 210 = 服务器没有可推送的更新（该机型当前没有待升级版本）
                    print(f"  [已最新] {name}：服务器无更新推送（库里已有最新包）")
                else:
                    print(f"  [跳过] {name}：{err[:100]}")
                failed.append(name)
                continue
            ver = r["version"]
            short = ver
            for suffix in (".V000L1", ".V000", ".V001"):
                if short.endswith(suffix):
                    short = short[: -len(suffix)]
                    break
            rec = {
                "品牌": seed.get("brand") or "vivo",
                "机型": seed.get("market") or "",
                "型号": seed.get("device") or "",
                "类型": "卡刷包" if r.get("is_full") else "OTA增量包",
                "版本": short,
                "版本名": ver,
                "OTA版本": ver,
                "安全补丁": r.get("sec_patch") or "",
                "地区": "CN",
                "系统": r.get("os_ver") or "",
                "Android版本": r.get("ard_ver") or "",
                "包类型": r.get("ota_type") or "",
                "文件名": r.get("pk_name") or "",
                "大小(字节)": r.get("size") or "",
                "SHA256": r.get("sha256") or "",
                "链接": r.get("url") or "",
                "更新说明": r.get("h5") or "",
                "来源": "vivo官方OTA接口",
                "基础版本": "" if r.get("is_full") else r.get("used_base", ""),
                "状态": "ok",
                "错误": "",
            }
            key = (rec["型号"], rec["版本"])
            if key in have:
                for i, old in enumerate(rows):
                    if (str(old.get("型号")), str(old.get("版本"))) == key:
                        if str(old.get("OTA版本")) != ver:
                            rows[i] = rec
                            updated += 1
                        break
            else:
                rows.append(rec)
                have.add(key)
                added += 1
            print(f"  [成功] {name} {seed.get('device')}：{short} "
                  f"（{int(r['size']) // 1048576 if str(r.get('size', '')).isdigit() else '?'} MB）"
                  f" ← 种子 {r.get('used_base')}")
            # 自动接续：把这次查到的版本写成下次的种子
            seed["base_versions"] = [short]
            seed["base"] = short
            seed["last_ok"] = time.strftime("%Y-%m-%d %H:%M:%S")

    payload = {
        "生成时间": time.strftime("%Y-%m-%d %H:%M:%S"),
        "说明": "vivo / iQOO 国行 OTA 全量包（官方 sysupgrade.vivo.com.cn 接口）",
        "结果": rows,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with io.open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    with io.open(SEEDS, "w", encoding="utf-8") as f:
        json.dump(seed_doc, f, ensure_ascii=False, indent=1)
    print(f"完成：新增 {added} 条 / 更新 {updated} 条 / 失败 {len(failed)} 个机型 -> {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
