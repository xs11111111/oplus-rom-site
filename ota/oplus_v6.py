"""Current public OTA query protocol.

Based on chlink2025/Oplusupdater-android, OplusUpdater/pkg/updater (GPL-3.0).
No device-bound preview credentials or restricted beta channels are requested.
"""
import json
import secrets
import time

import requests
from realme_ota.utils import crypto, data


def query_v6(model, ota_version, nv, region, timeout=30, proxy=None, model_override=None):
    host = {0: "component-ota-sg.allawnos.com", 1: "component-ota-cn.allawntech.com",
            2: "component-ota-in.allawnos.com", 3: "component-ota-eu.allawnos.com"}[region]
    device = secrets.token_hex(32)
    payload = {"mode": "0", "time": int(time.time() * 1000), "isRooted": "0",
               "isLocked": True, "type": "0", "deviceId": device, "opex": {"check": True}}
    cipher, key, iv = crypto.encrypt_ctr_v2(json.dumps(payload))
    params = data.server_params[region]
    headers = {"language": {0: "en-US", 1: "zh-CN", 2: "en-IN", 3: "en-GB"}[region],
               "androidVersion": "unknown", "colorOSVersion": "unknown", "otaVersion": ota_version,
               "model": model_override or model + ("IN" if region == 2 and not model.endswith("IN") else "EEA" if region == 3 and not model.endswith("EEA") else ""),
               "mode": "manual", "nvCarrier": nv, "version": "2", "deviceId": device,
               "Content-Type": "application/json; charset=utf-8",
               "protectedKey": json.dumps({"SCENE_1": {
                   "protectedKey": crypto.generate_protectedKey(key, params["pubKey"]),
                   "version": str(int(time.time() * 1000) + 86400000),
                   "negotiationVersion": "1615897067573" if region == 3 else params["negotiationVersion"]}})}
    response = requests.post("https://" + host + "/update/v6", headers=headers,
        json={"params": json.dumps({"cipher": cipher, "iv": iv})},
        timeout=timeout, proxies={"http": proxy, "https": proxy} if proxy else None)
    response.raise_for_status()
    result = response.json()
    status = result.get("responseCode", 200)
    if status != 200:
        raise RuntimeError(f"v6 response {status}: {result.get('errMsg', '')}")
    body = result.get("body")
    encrypted = json.loads(body) if isinstance(body, str) else body
    if not encrypted or not encrypted.get("cipher"):
        raise RuntimeError("v6 empty body")
    content = json.loads(crypto.decrypt_ctr_v2(encrypted["cipher"], key, encrypted["iv"]))
    if content.get("checkFailReason"):
        raise RuntimeError("v6 checkFailReason: " + str(content["checkFailReason"]))
    return content
