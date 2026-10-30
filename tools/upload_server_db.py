"""Upload domestic-only server database to KV using GitHub Actions secrets."""
import base64
import json
import os
from pathlib import Path

import requests
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from rom_regions import is_site_visible


def main():
    path = Path(__file__).resolve().parents[1] / "database/_server_db.json"
    plain = path.read_bytes()
    rows = json.loads(plain.decode("utf-8-sig"))["结果"]
    if not rows or any(not is_site_visible(row) for row in rows):
        raise RuntimeError("Refusing to publish empty or overseas-contaminated site database")
    nonce = os.urandom(12)
    key = bytes.fromhex(os.environ["DB_ENC_KEY"])
    data = base64.b64encode(nonce + AESGCM(key).encrypt(nonce, plain, None))
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    url = f"https://api.cloudflare.com/client/v4/accounts/{account}/storage/kv/namespaces/8f8892fd9545436c9c7b04f965c91db3/values/xsroot_db_v1_enc"
    result = requests.put(url, data=data, timeout=180, headers={
        "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"],
        "Content-Type": "text/plain"})
    result.raise_for_status()
    if result.json().get("success") is not True:
        raise RuntimeError("Cloudflare did not confirm KV upload")
    print(f"Encrypted domestic-only KV upload confirmed: {len(rows)} records")


if __name__ == "__main__":
    main()
