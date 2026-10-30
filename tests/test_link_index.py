import base64
import hashlib
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import requests
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import upload_server_db as upload
from rom_regions import EXCLUDED_MODELS

KEY = bytes.fromhex("11" * 32)


def row(model="PLK110", **fields):
    return {"型号": model, "地区": "CN", "机型": "普通国行机型", "版本": "17.0.0.100",
            "链接": ["https://firmware.invalid/package.zip"], **fields}


def database(rows):
    return json.dumps({"结果": rows}, ensure_ascii=False).encode("utf-8")


def decrypt(value, key=KEY):
    raw = base64.b64decode(value, validate=True)
    return AESGCM(key).decrypt(raw[:12], raw[12:], None)


def response(body=None, error=None):
    result = Mock()
    result.raise_for_status.side_effect = error
    result.json.return_value = {"success": True} if body is None else body
    return result


class LinkIndexTests(unittest.TestCase):
    def test_all_buckets_encrypted_with_unique_nonces_and_full_bytes_preserved(self):
        rows = [row(" plk110 "), row("PLK110", 版本="17.0.0.101"), row("RMX5200")]
        plain = b"\xef\xbb\xbf" + database(rows)
        full, buckets, manifest, count = upload.build_uploads(plain, KEY)
        revision = hashlib.sha256(plain).hexdigest()[:24]
        self.assertEqual(manifest, {"schema": 2, "revision": revision, "buckets": 32})
        self.assertEqual(count, len(rows))
        self.assertEqual(decrypt(full), plain)
        self.assertEqual(len(buckets), 32)
        self.assertEqual(len({base64.b64decode(v)[:12] for v in [full] + [b["value"] for b in buckets]}), 33)
        found = []
        empty = 0
        for i, entry in enumerate(buckets):
            self.assertEqual(entry["key"], f"xsroot_link_v2:{revision}:{i:02x}")
            self.assertEqual(entry["expiration_ttl"], 604800)
            payload = json.loads(decrypt(entry["value"]))
            expected = [r for r in rows if upload.model_bucket(r["型号"]) == i]
            self.assertEqual(payload, {"revision": revision, "rows": expected})
            found.extend(payload["rows"])
            empty += not payload["rows"]
            with self.assertRaises(InvalidTag):
                decrypt(entry["value"], b"\x22" * 32)
        self.assertCountEqual(found, rows)
        self.assertEqual(empty, 30)

    def test_hash_normalization_matches_worker_utf8_vectors(self):
        for model, normalized, bucket in [("\tplk110\n", "PLK110", 6),
                                           ("\ufeff真我ß \u3000", "真我SS", 20),
                                           ("rmx5200", "RMX5200", 0)]:
            self.assertEqual(upload.normalize_model(model), normalized)
            self.assertEqual(upload.model_bucket(model), bucket)

    def test_revision_hashes_exact_full_json_including_metadata_and_whitespace(self):
        plain = database([row()])
        a = upload.build_uploads(plain, KEY)
        b = upload.build_uploads(plain + b"\n", KEY)
        self.assertNotEqual(a[2]["revision"], b[2]["revision"])
        self.assertEqual(json.loads(decrypt(a[1][6]["value"]))["rows"],
                         json.loads(decrypt(b[1][6]["value"]))["rows"])

    @patch.object(upload.requests, "put")
    def test_rejects_overseas_and_hidden_rows_before_any_write(self, put):
        invalid = [[], {}, None, [None], [row(地区="IN")], [row("CPH2769")],
                   [row(版本="17.0.0.100(EX01)")], [row(机型="OPPO Watch X")],
                   [row(机型="OPPO A11 移动版")], [row(next(iter(EXCLUDED_MODELS)))]]
        for rows in invalid:
            with self.subTest(rows=rows), self.assertRaises(RuntimeError):
                upload.upload_database(database([row()] + rows) if isinstance(rows, list) and rows else database(rows),
                                       KEY, "test-account", "test-token")
        put.assert_not_called()

    @patch.object(upload.requests, "put")
    def test_rejects_non_aes256_keys_before_any_write(self, put):
        for key in [b"", b"a" * 16, b"a" * 24, b"a" * 33]:
            with self.subTest(size=len(key)), self.assertRaises(ValueError):
                upload.upload_database(database([row()]), key, "test-account", "test-token")
        put.assert_not_called()

    @patch.object(upload.requests, "put")
    def test_uploads_bulk_then_original_full_key_then_manifest(self, put):
        put.side_effect = [response({"success": True, "result": {"successful_key_count": 32,
                                                                  "unsuccessful_keys": []}}),
                           response(), response()]
        plain = database([row()])
        upload.upload_database(plain, KEY, "test-account", "test-token")
        self.assertEqual(put.call_count, 3)
        bulk, full, index = put.call_args_list
        self.assertTrue(bulk.args[0].endswith("/bulk"))
        self.assertTrue(full.args[0].endswith("/values/xsroot_db_v1_enc"))
        self.assertTrue(index.args[0].endswith("/values/xsroot_link_index_v2"))
        buckets = json.loads(bulk.kwargs["data"])
        manifest = json.loads(index.kwargs["data"])
        self.assertEqual(len(buckets), 32)
        self.assertLess(len(bulk.kwargs["data"]), 100_000_000)
        self.assertEqual(decrypt(full.kwargs["data"]), plain)
        self.assertEqual(manifest, {"schema": 2, "buckets": 32,
                                    "revision": hashlib.sha256(plain).hexdigest()[:24]})
        for call in put.call_args_list:
            self.assertEqual(call.kwargs["headers"]["Authorization"], "Bearer test-token")
            self.assertEqual(call.kwargs["timeout"], 180)
        self.assertEqual(bulk.kwargs["headers"]["Content-Type"], "application/json")

    @patch.object(upload.requests, "put")
    def test_bulk_errors_never_upload_full_key_or_publish_manifest(self, put):
        errors = [response({"success": False}), response({"success": True, "result": {
            "successful_key_count": 31, "unsuccessful_keys": ["failed-key"]}}),
            response({"success": True, "result": {"successful_key_count": 31}}),
            response(error=requests.HTTPError("HTTP failure")), requests.Timeout("timeout")]
        for error in errors:
            with self.subTest(error=type(error).__name__):
                put.reset_mock()
                put.side_effect = [error]
                with self.assertRaises((RuntimeError, requests.RequestException)):
                    upload.upload_database(database([row()]), KEY, "test-account", "test-token")
                self.assertEqual(put.call_count, 1)
                self.assertTrue(put.call_args.args[0].endswith("/bulk"))

    @patch.object(upload.requests, "put")
    def test_full_upload_errors_never_publish_manifest(self, put):
        for error in [response({"success": False}), response(error=requests.HTTPError("HTTP failure")),
                      requests.Timeout("timeout")]:
            with self.subTest(error=type(error).__name__):
                put.reset_mock()
                put.side_effect = [response(), error]
                with self.assertRaises((RuntimeError, requests.RequestException)):
                    upload.upload_database(database([row()]), KEY, "test-account", "test-token")
                self.assertEqual(put.call_count, 2)
                self.assertTrue(put.call_args.args[0].endswith("/values/xsroot_db_v1_enc"))

    @patch.object(upload.requests, "put")
    def test_manifest_failure_is_not_reported_as_success(self, put):
        put.side_effect = [response(), response(), response({"success": False})]
        with self.assertRaises(RuntimeError):
            upload.upload_database(database([row()]), KEY, "test-account", "test-token")
        self.assertEqual(put.call_count, 3)

    def test_python_upload_payloads_can_be_read_by_the_actual_worker_helper(self):
        rows = [row(" plk110 "), row("PLK110", 版本="17.0.0.101"), row("\ufeff真我ß \u3000")]
        _, buckets, manifest, _ = upload.build_uploads(database(rows), KEY)
        script = """
import assert from 'node:assert/strict';
import { loadModelRows } from './functions/api/_link_db.js';
globalThis.fetch = () => { throw new Error('Network is forbidden'); };
let input = '';
for await (const chunk of process.stdin) input += chunk;
const { buckets, manifest, rows, key } = JSON.parse(input);
const values = new Map(buckets.map(b => [b.key, b.value]));
values.set('xsroot_link_index_v2', JSON.stringify(manifest));
const env = { DB_ENC_KEY: key, USERS_KV: { get: async key => values.get(key) ?? null } };
assert.deepEqual(await loadModelRows(env, 'PLK110'), rows.slice(0, 2));
assert.deepEqual(await loadModelRows(env, '真我ss'), rows.slice(2));
"""
        result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                                input=json.dumps({"buckets": buckets, "manifest": manifest,
                                                  "rows": rows, "key": KEY.hex()}),
                                text=True, capture_output=True, encoding="utf-8", timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
