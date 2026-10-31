import io
import json
import sys
import tempfile
import unittest
import urllib.request
import zipfile
from collections import Counter
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ota"))
import cloud_extract as cloud
import extract_catalog_meta as catalog

URL = "https://component-ota-cn.allawntech.com/package.zip"
URL2 = "https://gauss-componentotamanual.allawnofs.com/other.zip"
OTA = "PJZ110_11.A.01_0010_202610201230"


def row(**kwargs):
    return {"codename": "PJZ110", "region": "cn", "version": "PJZ110_17.0.0.103(CN01)",
            "md5": "a" * 32, "model": "OnePlus 13", "url": URL, **kwargs}


def dbrow(**kwargs):
    return {"型号": "PJZ110", "地区": "CN", "版本": "PJZ110_17.0.0.103(CN01)",
            "MD5": "a" * 32, "OTA版本": OTA, "安全补丁": "2026-10-05", "链接": URL,
            "来源": "卡刷包 metadata/payload_properties", "状态": "ok", **kwargs}


def extracted(**kwargs):
    return {"status": "ok", "ota_target_version": OTA, "security_patch": "2026-10-05",
            "ota_field": "payload_properties.txt:ota_target_version", **kwargs}


def spec(*rows):
    return {"identities": [catalog.identity(r) for r in (rows or (row(),))], "references": []}


def input_catalog(urls=None):
    return {"sources": [{"sha256": "a" * 64, "rows": 1}], "input_counts": {"source_rows": 1},
            "urls": urls or {URL: spec()}, "rejected": {}}


class MemorySource:
    def __init__(self, files):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, value in files.items():
                archive.writestr(name, value)
        self.data = buf.getvalue()
        self.size = len(self.data)
        self.closed = False

    def read_at(self, offset, length):
        return self.data[offset:offset + length]

    def close(self):
        self.closed = True


class Response(io.BytesIO):
    def __init__(self, data=b"", status=206, content_range="bytes 0-0/1000"):
        super().__init__(data)
        self.status = status
        self.headers = {"Content-Range": content_range}


class CloudTests(unittest.TestCase):
    def extract_files(self, files):
        source = MemorySource(files)
        with patch.object(cloud, "_MetadataHttpSource", return_value=source):
            result = cloud.extract_ota_meta(URL, timeout=10, url_validator=catalog.official_url)
        self.assertTrue(source.closed)
        return result

    def test_payload_properties_are_real_ota_evidence(self):
        result = self.extract_files({"payload_properties.txt": f"ota_target_version={OTA}\nsecurity_patch=2026-10-05"})
        self.assertEqual(result["ota_target_version"], OTA)
        self.assertEqual(result["ota_field"], "payload_properties.txt:ota_target_version")
        self.assertEqual(result["security_patch"], "2026-10-05")

    def test_android_metadata_both_explicit_ota_fields(self):
        for key in ("ota_version", "ota_target_version"):
            result = self.extract_files({"META-INF/com/android/metadata":
                                         f"{key}={OTA}\npost-security-patch-level=2026-10-05"})
            self.assertEqual(result["ota_target_version"], OTA)
            self.assertTrue(result["ota_field"].endswith(":" + key))

    def test_build_fingerprint_and_display_version_are_never_promoted(self):
        result = self.extract_files({"META-INF/com/android/metadata":
                                     "version_name=PJZ110_17.0.0.103(CN01)\npost-build=fake\npost-timestamp=1792499400"})
        self.assertEqual(result["ota_target_version"], "")

    def test_timeout_reaches_http_source_and_retries_is_one_attempt(self):
        with patch.object(cloud.cc.HttpSource, "__init__", return_value=None) as init:
            with patch.object(cloud.cc, "parse_zip_entries", return_value={}):
                cloud.extract_ota_meta(URL, timeout=10)
        init.assert_called_once_with(URL, timeout=10, retries=1)

    def test_range_probe_never_reads_a_full_200_response(self):
        response = Response(b"firmware", status=200)
        with patch.object(response, "read", side_effect=AssertionError("Full download")):
            with patch.object(urllib.request, "build_opener") as opener:
                opener.return_value.open.return_value = response
                with self.assertRaisesRegex(cloud.cc.SourceError, "Range"):
                    cloud._MetadataHttpSource(URL, 10, catalog.official_url)

    def test_range_reads_have_exact_bounds_and_timeout(self):
        with patch.object(urllib.request, "build_opener") as opener:
            opener.return_value.open.side_effect = [Response(), Response(b"abc", content_range="bytes 100-102/1000")]
            source = cloud._MetadataHttpSource(URL, 10, catalog.official_url)
            self.assertEqual(source.read_at(100, 3), b"abc")
            calls = opener.return_value.open.call_args_list
            self.assertEqual([c.kwargs["timeout"] for c in calls], [10, 10])
            self.assertEqual(calls[-1].args[0].get_header("Range"), "bytes=100-102")
            with self.assertRaises(cloud.cc.SourceError):
                source.read_at(0, 2 * 1024 * 1024 + 1)

    def test_redirect_authority_is_validated(self):
        real_build = urllib.request.build_opener
        handlers = []

        def build(handler):
            handlers.append(handler)
            opener = Mock()
            opener.open.return_value = Response()
            return opener

        with patch.object(urllib.request, "build_opener", side_effect=build):
            cloud._MetadataHttpSource(URL, 10, catalog.official_url)
        handler = handlers[0]
        with self.assertRaisesRegex(cloud.cc.SourceError, "Unapproved"):
            handler.redirect_request(urllib.request.Request(URL), None, 302, "", {}, "https://evil.example/pkg.zip")
        self.assertIsNotNone(real_build(handler))

    def test_swallowed_metadata_network_errors_are_explicit(self):
        source = MemorySource({"payload_properties.txt": "a=b"})
        original = source.read_at

        def read(offset, length):
            if length == 30:
                raise TimeoutError("timed out")
            return original(offset, length)

        source.read_at = read
        with patch.object(cloud, "_MetadataHttpSource", return_value=source):
            result = cloud.extract_ota_meta(URL, timeout=10)
        self.assertEqual(result["status"], "失败")
        self.assertIn("TimeoutError", result["error"])


class CatalogTests(unittest.TestCase):
    def test_official_authorities_and_credential_rejection(self):
        for domain in catalog.OFFICIAL_DOMAINS:
            self.assertTrue(catalog.official_url(f"https://ota.{domain}/package.zip?id=1"))
        for url in ("http://ota.coloros.com/a.zip", "https://coloros.com.evil.org/a.zip",
                    "https://evil-coloros.com/a.zip", "https://evil.org/coloros.com/a.zip",
                    "https://name:secret@ota.coloros.com/a.zip", "https://ota.coloros.com:444/a.zip",
                    "https://ota.coloros.com/a.zip?access_token=secret", "https://ota.coloros.com/a.zip#x",
                    "https://ota.coloros.com\\@evil.org/a.zip", "file:///C:/firmware.zip"):
            self.assertFalse(catalog.official_url(url), url)

    def test_download_signatures_are_ephemeral_redirects_only(self):
        for query in ("Signature=temporary&AWSAccessKeyId=download-id&Expires=10",
                      "x-oss-signature=temporary&x-oss-access-key-id=download-id", "sign=temporary"):
            url = "https://gauss-compota-c-cn.allawnfs.com/package.zip?" + query
            self.assertFalse(catalog.official_url(url))
            self.assertTrue(catalog.official_redirect_url(url))
        for url in ("https://evil.example/package.zip?Signature=x",
                    "https://ota.allawnfs.com/package.zip?password=x",
                    "https://user:password@ota.allawnfs.com/package.zip?Signature=x"):
            self.assertFalse(catalog.official_redirect_url(url))

    def test_collect_deduplicates_urls_and_keeps_all_identities_without_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            first, second = Path(directory) / "a.json", Path(directory) / "b.json"
            first.write_text(json.dumps([row(), row(region="eu")]), encoding="utf-8")
            second.write_text(json.dumps([row(), row(url="https://name:secret@ota.coloros.com/a.zip")]), encoding="utf-8")
            result = catalog.collect_sources([first, second])
        self.assertEqual(result["input_counts"], {"source_rows": 4, "unique_records": 3,
                                                "official_urls": 1, "invalid_records": 1})
        self.assertEqual(len(result["urls"][URL]["identities"]), 2)
        self.assertNotIn("secret", json.dumps(result))
        self.assertNotIn(directory, json.dumps(result))

    def test_reuse_exact_url_even_if_url_changed_model_labels(self):
        indexes = catalog.database_indexes([("CN", [dbrow(型号="other")])])
        result = catalog.reusable_metadata(URL, spec(), indexes)
        self.assertEqual(result["status"], "reused")
        self.assertEqual(result["provenance"]["kind"], "database_exact_url")

    def test_md5_reuse_requires_model_region_and_display_version(self):
        indexes = catalog.database_indexes([("CN", [dbrow(链接=URL2)])])
        self.assertEqual(catalog.reusable_metadata(URL, spec(), indexes)["provenance"]["kind"],
                         "database_md5_identity")
        for changed in ({"codename": "other"}, {"region": "in"}, {"version": "other"}, {"md5": "b" * 32}):
            self.assertIsNone(catalog.reusable_metadata(URL, spec(row(**changed)), indexes))

    def test_no_unverified_generated_failed_or_conflicting_db_metadata(self):
        for changes in ({"来源": "generated candidate"}, {"来源": "全网检索/all_links"},
                        {"状态": "失败"}, {"OTA版本": "PJZ110_17.0.0.103(CN01)"}):
            indexes = catalog.database_indexes([("CN", [dbrow(**changes)])])
            self.assertIsNone(catalog.reusable_metadata(URL, spec(), indexes))
        conflicting = [dbrow(), dbrow(OTA版本=OTA.replace("0010", "0020"))]
        self.assertIsNone(catalog.reusable_metadata(URL, spec(), catalog.database_indexes([("CN", conflicting)])))

    def test_missing_ota_is_failure_even_when_security_patch_is_present(self):
        for ota in ("", "PJZ110_17.0.0.103(CN01)"):
            result = catalog.extract_one(URL, 10, lambda *a, **kw: extracted(ota_target_version=ota))
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["error"]["code"], "missing_ota")
            self.assertFalse(result["retryable"])

    def test_candidate_timestamps_never_become_real_ota(self):
        for timestamp in ("197001010000", "100001010000", "0000000000", "000000000000",
                          "00000000000000", "19700101000000", "10000101000000"):
            candidate = OTA.rsplit("_", 1)[0] + "_" + timestamp
            with self.subTest(timestamp=timestamp):
                self.assertFalse(catalog.actual_ota(candidate))
                extracted_result = catalog.extract_one(URL, 10, lambda *a, **kw: extracted(ota_target_version=candidate))
                self.assertEqual(extracted_result["status"], "failed")
                indexes = catalog.database_indexes([("CN", [dbrow(OTA版本=candidate)])])
                self.assertIsNone(catalog.reusable_metadata(URL, spec(), indexes))
                entry = {**spec(), "status": "success", "metadata": {"ota_target_version": candidate},
                         "provenance": {"kind": "cloud_range"}}
                self.assertEqual(catalog.trusted_ota_map({"entries": {URL: entry}}), {})

    def test_failure_report_never_caches_raw_exception_secrets_or_paths(self):
        def broken(*a, **kw):
            raise RuntimeError("password=private C:/Users/Administrator proxy://secret")
        result = catalog.extract_one(URL, 10, broken)
        self.assertEqual(result["error"]["code"], "extract_exception")
        self.assertNotIn("private", json.dumps(result))
        self.assertNotIn("Administrator", json.dumps(result))

    def test_error_classes_and_retry_policy(self):
        for error, code, retry in (("HTTP 403", "http_403", False), ("HTTP 404", "http_404", False),
                                   ("HTTP 503", "http_503", True), ("timed out", "timeout", True),
                                   ("域名解析失败", "dns", True), ("Server ignored Range", "range_error", False),
                                   ("Unapproved download redirect", "unapproved_redirect", False)):
            result = catalog.extract_one(URL, 10, lambda *a, **kw: {"status": "失败", "error": error})
            self.assertEqual((result["error"]["code"], result["retryable"]), (code, retry))

    def test_resume_saves_every_url_retries_once_and_never_redownloads_success(self):
        calls = Counter()

        def extract(url, **kwargs):
            calls[url] += 1
            self.assertEqual(kwargs["timeout"], 10)
            self.assertIs(kwargs["url_validator"], catalog.official_redirect_url)
            if url == URL2 and calls[url] == 1:
                return {"status": "失败", "error": "timed out"}
            return extracted()

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cache.json"
            urls = {URL: spec(), URL2: spec()}
            with patch.object(catalog, "save_cache", wraps=catalog.save_cache) as save:
                result = catalog.run(input_catalog(urls), [], path, extract=extract, log=None)
                self.assertGreaterEqual(save.call_count, 5)
            self.assertEqual(result["counts"]["success"], 2)
            self.assertTrue(result["complete"])
            self.assertEqual(result["entries"][URL2]["attempts"], 2)
            catalog.run(input_catalog(urls), [], path, extract=extract, log=None)
            self.assertEqual(calls, {URL: 1, URL2: 2})
            self.assertFalse(path.with_name("cache.json.tmp").exists())

    def test_failures_have_final_outcomes_and_exhausted_retries_resume(self):
        extract = Mock(return_value={"status": "失败", "error": "timed out"})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cache.json"
            result = catalog.run(input_catalog(), [], path, extract=extract, log=None)
            self.assertEqual(result["counts"]["failed"], 1)
            self.assertEqual(result["counts"]["attempts"], 2)
            self.assertTrue(result["complete"])
            catalog.run(input_catalog(), [], path, extract=extract, log=None)
            self.assertEqual(extract.call_count, 2)

    def test_report_is_not_complete_while_retryable_failures_remain(self):
        entry = {**spec(), **catalog.failure("timeout", "Timed out", True), "attempts": 1}
        result = {"entries": {URL: entry}, "sources": [], "rejected": {}, "settings": {"max_attempts": 2}}
        catalog.refresh_report(result)
        self.assertFalse(result["complete"])
        entry["attempts"] = 2
        catalog.refresh_report(result)
        self.assertTrue(result["complete"])

    def test_manual_failure_retry_still_obeys_two_attempt_budget(self):
        extract = Mock(return_value={"status": "失败", "error": "Unapproved download redirect"})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cache.json"
            catalog.run(input_catalog(), [], path, extract=extract, log=None)
            self.assertEqual(extract.call_count, 1)
            extract.return_value = extracted()
            result = catalog.run(input_catalog(), [], path, retry_failed=True, extract=extract, log=None)
            self.assertEqual(result["counts"]["success"], 1)
            self.assertEqual(result["counts"]["attempts"], 2)
            catalog.run(input_catalog(), [], path, retry_failed=True, extract=extract, log=None)
            self.assertEqual(extract.call_count, 2)

    def test_database_reuse_does_not_send_network_requests(self):
        extract = Mock(side_effect=AssertionError("network not needed"))
        with tempfile.TemporaryDirectory() as directory:
            result = catalog.run(input_catalog(), [("CN", [dbrow()])], Path(directory) / "cache.json",
                                 extract=extract, log=None)
        self.assertEqual(result["counts"]["reused"], 1)
        extract.assert_not_called()
        self.assertEqual(catalog.trusted_ota_map(result), {("PJZ110", "CN", "卡刷包", row()["version"]): [OTA]})

    def test_later_database_reuse_preserves_previous_attempt_count(self):
        extract = Mock(return_value={"status": "失败", "error": "HTTP 404"})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cache.json"
            catalog.run(input_catalog(), [], path, extract=extract, log=None)
            result = catalog.run(input_catalog(), [("CN", [dbrow()])], path, extract=extract, log=None)
        self.assertEqual(result["counts"]["reused"], 1)
        self.assertEqual(result["counts"]["attempts"], 1)
        self.assertEqual(extract.call_count, 1)

    def test_trusted_mapping_filters_unverified_values_and_preserves_regions(self):
        entry = {**spec(row(region="glo"), row(region="in")), "status": "success",
                 "metadata": {"ota_target_version": OTA}, "provenance": {"kind": "cloud_range"}}
        result = catalog.trusted_ota_map({"entries": {URL: entry}})
        self.assertEqual({key[1] for key in result}, {"GL", "IN"})
        for replacement in ({"status": "failed"}, {"provenance": {"kind": "generated"}},
                            {"metadata": {"ota_target_version": row()["version"]}}):
            self.assertEqual(catalog.trusted_ota_map({"entries": {URL: {**entry, **replacement}}}), {})


if __name__ == "__main__":
    unittest.main()
