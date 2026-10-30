"""Upload domestic-only server database to KV using GitHub Actions secrets."""
import base64
import hashlib
import json
import os
from pathlib import Path

import requests
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from rom_regions import is_site_visible


BUCKET_COUNT = 32
BUCKET_TTL = 604800
NAMESPACE_ID = "8f8892fd9545436c9c7b04f965c91db3"
# Match JavaScript String.trim(), including BOM but excluding Python-only spaces.
MODEL_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def normalize_model(model):
    return str(model or "").strip(MODEL_WHITESPACE).upper()


def model_bucket(model):
    return hashlib.sha256(normalize_model(model).encode("utf-8")).digest()[0] % BUCKET_COUNT


def encrypt_payload(plain, cipher):
    nonce = os.urandom(12)
    return base64.b64encode(nonce + cipher.encrypt(nonce, plain, None)).decode("ascii")


def build_uploads(plain, key):
    """Prepare all values before any writes, preserving the full JSON bytes."""
    rows = json.loads(plain.decode("utf-8-sig"))["结果"]
    if not isinstance(rows, list) or not rows or any(
        not isinstance(row, dict) or not is_site_visible(row) for row in rows
    ):
        raise RuntimeError("Refusing to publish empty or overseas-contaminated site database")
    if len(key) != 32:
        raise ValueError("DB_ENC_KEY must contain exactly 32 bytes")
    cipher = AESGCM(key)
    revision = hashlib.sha256(plain).hexdigest()[:24]
    grouped = [[] for _ in range(BUCKET_COUNT)]
    for row in rows:
        grouped[model_bucket(row.get("型号"))].append(row)
    buckets = []
    for bucket, bucket_rows in enumerate(grouped):
        payload = json.dumps({"revision": revision, "rows": bucket_rows},
                             ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        buckets.append({
            "key": f"xsroot_link_v2:{revision}:{bucket:02x}",
            "value": encrypt_payload(payload, cipher),
            "expiration_ttl": BUCKET_TTL,
        })
    manifest = {"schema": 2, "revision": revision, "buckets": BUCKET_COUNT}
    return encrypt_payload(plain, cipher), buckets, manifest, len(rows)


def confirm_upload(result):
    result.raise_for_status()
    body = result.json()
    if not isinstance(body, dict) or body.get("success") is not True:
        raise RuntimeError("Cloudflare did not confirm KV upload")
    return body.get("result")


def upload_database(plain, key, account, token):
    full_value, buckets, manifest, row_count = build_uploads(plain, key)
    bulk_body = json.dumps(buckets, separators=(",", ":")).encode("utf-8")
    if len(bulk_body) >= 100_000_000:
        raise RuntimeError("Encrypted link buckets exceed the KV bulk request limit")
    url = f"https://api.cloudflare.com/client/v4/accounts/{account}/storage/kv/namespaces/{NAMESPACE_ID}"
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    result = confirm_upload(requests.put(url + "/bulk", data=bulk_body,
                                         timeout=180, headers=headers))
    if isinstance(result, dict) and (result.get("unsuccessful_keys") or
            ("successful_key_count" in result and result["successful_key_count"] != BUCKET_COUNT)):
        raise RuntimeError("Cloudflare did not confirm all link buckets")
    # Retain the original full encrypted key for ROOT tools and API fallback.
    text_headers = {**headers, "Content-Type": "text/plain"}
    confirm_upload(requests.put(url + "/values/xsroot_db_v1_enc", data=full_value,
                                timeout=180, headers=text_headers))
    # Publish last: failures above must never advertise an incomplete revision.
    confirm_upload(requests.put(url + "/values/xsroot_link_index_v2",
                                data=json.dumps(manifest, separators=(",", ":")),
                                timeout=180, headers=text_headers))
    print(f"Encrypted domestic-only KV upload confirmed: {row_count} records, "
          f"{BUCKET_COUNT} link buckets, revision {manifest['revision']}")


def main():
    path = Path(__file__).resolve().parents[1] / "database/_server_db.json"
    upload_database(path.read_bytes(), bytes.fromhex(os.environ["DB_ENC_KEY"]),
                    os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["CLOUDFLARE_API_TOKEN"])


if __name__ == "__main__":
    main()
