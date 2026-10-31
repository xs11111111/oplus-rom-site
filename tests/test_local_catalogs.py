import contextlib
import copy
import hashlib
import io
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ota"))
import import_local_catalogs as local


def release(**fields):
    return {"model": "OnePlus 13", "codename": "PJZ110", "region": "cn",
            "rom_type": "OTA", "version": "PJZ110_17.0.0.103(CN01)",
            "url": "https://component-ota-cn.allawntech.com/downloadCheck?id=1",
            "size": "8000 MB", "md5": "a" * 32, **fields}


def normalize(*entries, **kwargs):
    return local.normalize_catalog(list(entries), **kwargs)


def metadata_entry(row, source_sha, *, index=1, ota="PJZ110_11.C.01_0010_202610010000", status="success"):
    return {"status": status, "error": None, "provenance": {"kind": "cloud_range"},
            "metadata": {"ota_target_version": ota, "security_patch": "2026-10-05",
                         "version_name": "metadata corrected display name must never replace source"},
            "identities": [{"codename": row["codename"].upper(), "region": local.normalize_region(row["region"]),
                            "type": "卡刷包", "version": row["version"], "md5": row["md5"]}],
            "references": [{"source_sha256": source_sha, "row": index}]}


class LocalCatalogTests(unittest.TestCase):
    def test_dedupe_across_inputs_and_reruns_without_mutating_callers(self):
        rows, _, rejected = normalize(release(), release())
        original = copy.deepcopy(rows)
        merged, added, enriched = local.merge_catalog([], rows)
        self.assertEqual((len(merged), added, enriched), (1, 1, 0))
        self.assertEqual(local.merge_catalog(merged, rows)[1:], (0, 0))
        self.assertEqual(rows, original)
        merged[0]["目录来源"].append("another")
        self.assertEqual(rows, original)
        self.assertEqual(rejected, [])

    def test_all_source_regions_stay_distinct_and_only_glo_aliases_gl(self):
        regions = "cn in eu id th my sa ph tw mea vn sg latam apc lk eg br kz oca mx ru glo tr na".split()
        rows, _, errors = normalize(*(release(region=region) for region in regions))
        rows += normalize(release(region="GL"))[0]
        merged, added, _ = local.merge_catalog([], rows)
        self.assertEqual((len(merged), added), (24, 24))
        self.assertEqual({row["地区"] for row in merged}, local.REGIONS)
        self.assertFalse(errors)
        for region in ("GLOBAL", "EEA", "", None, "unknown"):
            with self.assertRaises(ValueError):
                local.normalize_region(region)

    def test_package_type_and_display_version_are_part_of_identity(self):
        row = normalize(release())[0][0]
        rows, added, _ = local.merge_catalog([row], [
            {**row, "类型": "线刷包"}, {**row, "版本": "another version"}])
        self.assertEqual((len(rows), added), (3, 2))

    def test_preserve_all_rich_metadata_and_prefer_downloadcheck(self):
        new = normalize(release(working_model_string="PJZ110NEW"))[0][0]
        old = {**new, "机型": "一加 13 卫星通信版", "OTA版本": "actual-original-ota",
               "安全补丁": "2026-10-05", "MD5": "b" * 32, "大小": "rich size",
               "更新日志": {"text": "rich changelog"}, "unknown_metadata": ["keep"],
               "working_model_string": "PJZ110OLD", "来源": "original metadata",
               "查询型号": "PJZ110OLD",
               "链接": "https://ota.coloros.com/package.zip?Expires=1"}
        snapshot = copy.deepcopy(old)
        merged, added, enriched = local.merge_catalog([old], [new])
        self.assertEqual((added, enriched), (0, 1))
        self.assertEqual(old, snapshot)
        for key in ("机型", "OTA版本", "安全补丁", "MD5", "大小", "更新日志", "unknown_metadata", "来源", "查询型号"):
            self.assertEqual(merged[0][key], old[key])
        self.assertEqual(merged[0]["链接"], new["链接"])
        self.assertEqual(merged[0]["working_model_string"], "PJZ110OLD")
        self.assertEqual(merged[0]["working_model_strings"], ["PJZ110OLD", "PJZ110NEW"])
        self.assertEqual(local.merge_catalog(merged, [new])[1:], (0, 0))
        self.assertEqual(local.merge_catalog(merged, [old])[0][0]["链接"], new["链接"])

    def test_fill_blank_fields_and_dedupe_existing_rows(self):
        row = normalize(release())[0][0]
        first = {**row, "MD5": "", "大小": None, "custom": {"retained": True}}
        second = {**row, "安全补丁": "2026-10-05"}
        rows, added, _ = local.merge_catalog([first, second], [row])
        self.assertEqual((len(rows), added), (1, 0))
        self.assertEqual(rows[0]["MD5"], "a" * 32)
        self.assertEqual(rows[0]["安全补丁"], "2026-10-05")
        self.assertEqual(rows[0]["custom"], first["custom"])

    def test_allowed_brands_and_explicit_exclusions_are_reported(self):
        allowed = ("OPPO Find X8", "OP 13", "OnePlus 13", "一加 13", "realme GT7", "真我 GT7")
        denied = ("Xiaomi 17", "REDMI Note 17", "POCO F7", "Samsung Galaxy", "OPPO Xiaomi special")
        rows, _, errors = normalize(*(release(model=name) for name in allowed + denied))
        self.assertEqual(len(rows), len(allowed))
        self.assertEqual({row["品牌"] for row in rows}, {"OPPO", "一加", "真我"})
        self.assertEqual([error["index"] for error in errors], list(range(7, 12)))
        self.assertTrue(all("brand" in error["reason"] for error in errors))

    def test_exact_brand_code_chinese_lookup_and_friendly_fallback(self):
        known = local.known_cn_names(
            [{"品牌": "一加", "型号": "PJZ110", "机型": "一加 13 卫星通信版", "地区": "CN"}],
            [{"品牌": "一加", "型号": "PJZ110", "机型": "database fallback", "地区": "CN"},
             {"品牌": "OPPO", "型号": "OTHER110", "机型": "OPPO 国内名", "地区": "CN"}])
        rows, _, _ = normalize(release(), release(region="in"),
                                release(codename="OTHER110"), known=known)
        self.assertEqual(rows[0]["机型"], "一加 13 卫星通信版")
        self.assertEqual(rows[1]["机型"], "OnePlus 13")
        self.assertEqual(rows[2]["机型"], "OnePlus 13")
        self.assertFalse(local.load_site_policy().is_site_visible(rows[0]))

    def test_site_exclusions_remain_archived_and_foreign_cn_is_rejected(self):
        rows, _, errors = normalize(release(codename="PMS110"),
            release(model="OPPO Find X8 卫星通信版", codename="PKU110"),
            release(codename="CPH2653"), release(version="17.0.0.1(EX01)"),
            release(model="OnePlus 13 (GLO)"), release(model="OnePlus 13 (NA)"))
        self.assertEqual((len(rows), len(errors)), (2, 4))
        self.assertTrue(all(not local.load_site_policy().is_site_visible(row) for row in rows))
        self.assertTrue(all("CN" in error["reason"] for error in errors))

    def test_chinese_lookup_cannot_hide_source_special_variant_labels(self):
        for name in ("OPPO Find X8 satellite", "OPPO Find X8 卫星通信版", "OPPO Find X8 移动定制版"):
            rows, _, errors = normalize(release(model=name, codename="PKU110"),
                known={("OPPO", "PKU110"): "OPPO Find X8"})
            self.assertFalse(errors)
            self.assertIn(name, rows[0]["机型"])
            self.assertFalse(SITE_POLICY.is_site_visible(rows[0]))
            old = {**rows[0], "机型": "OPPO Find X8"}
            merged, _, _ = local.merge_catalog([old], rows)
            self.assertTrue(merged[0]["机型"].startswith(old["机型"]))
            self.assertIn(name, merged[0]["机型"])
            self.assertFalse(SITE_POLICY.is_site_visible(merged[0]))

    def test_validate_official_url_boundaries(self):
        for domain in local.OFFICIAL_DOMAINS:
            self.assertTrue(local.valid_link(f"https://ota.{domain}/package.zip?a=1"))
        bad = ("http://ota.allawntech.com/a", "https://allawntech.com.evil.test/a",
               "https://evilallawntech.com/a", "https://allawntech.com@evil.test/a",
               "https://evil.test/a?url=https://allawntech.com", "https://u:p@allawntech.com/a",
               "https://@allawntech.com/a",
               "https://allawntech.com:bad/a", "https://allawntech.com:444/a",
               "https://allawntech.com\\@evil.test/a", "https://allawntech.com/a\n",
               "https://127.0.0.1/a", "https://-bad.allawntech.com/a", None)
        for link in bad:
            self.assertFalse(local.valid_link(link), link)

    def test_source_invalid_data_is_reported_without_losing_good_rows(self):
        invalid = [None, [], "text", release(model=12), release(codename=""),
                   release(version=None), release(region=""), release(region="EEA"),
                   release(url="https://attacker.example/a"), release(md5="bad"),
                   release(size={}), release(size=-1), release(size=float("nan")),
                   release(working_model_string=[]), release(rom_type="fastboot")]
        rows, seeds, errors = normalize(release(), *invalid)
        self.assertEqual((len(rows), len(seeds), len(errors)), (1, 0, len(invalid)))
        self.assertTrue(all(error["reason"] for error in errors))
        for data in ({"count": 1, "releases": [release()]}, None, "bad"):
            with self.assertRaises(ValueError):
                local.normalize_catalog(data)

    def test_no_fake_ota_from_version_url_or_working_model(self):
        ota = "PJZ110_11.C.01_0010_202610010000"
        rows, seeds, errors = normalize(release(version=ota, working_model_string=ota,
            url="https://ota.coloros.com/" + ota + ".zip"))
        self.assertEqual(rows[0]["OTA版本"], "")
        self.assertEqual(rows[0]["working_model_string"], ota)
        self.assertEqual(rows[0]["查询型号"], ota)
        self.assertEqual((seeds, errors), ([], []))

    def test_only_explicit_or_trusted_actual_ota_values_create_seeds(self):
        ota = "PJZ110_11.C.01_0010_202610010000"
        second = "PJZ110_11.C.02_0010_202610020000"
        rows, seeds, errors = normalize(release(ota_version=ota, working_model_string="PJZ110CN"),
            release(region="in", working_model_string="PJZ110IN", **{"OTA版本": [ota, second]}))
        self.assertEqual(errors, [])
        self.assertEqual(rows[0]["OTA版本"], ota)
        self.assertEqual(seeds[1]["OTA版本"], [second, ota])
        self.assertEqual(rows[0]["查询型号"], "PJZ110CN")
        self.assertEqual(seeds[0]["查询型号"], "PJZ110CN")
        self.assertEqual(seeds[1]["查询型号"], "PJZ110IN")
        self.assertEqual(seeds[1]["working_model_string"], "PJZ110IN")
        self.assertEqual(len(local.merge_seed_catalog([], seeds)), 2)
        normal = normalize(release())[0][0]
        trusted = {local.row_key(normal): second}
        self.assertEqual(normalize(release(), trusted_ota=trusted)[1][0]["OTA版本"], [second])
        self.assertEqual(len(normalize(release(ota_version=release()["version"]))[2]), 1)

    def _run_main(self, payloads, argv=None, initial=None, writes=None):
        # A small in-memory filesystem verifies writes without touching repo or
        # creating any files outside this task's two-file ownership.
        files = dict(initial or {})
        files.update({Path(path): raw for path, raw in payloads.items()})
        writes = [] if writes is None else writes

        def write(path, raw):
            files[Path(path)] = raw
            writes.append((Path(path), raw))

        with patch.object(Path, "exists", lambda path: path in files), \
             patch.object(Path, "read_bytes", lambda path: files[path]), \
             patch.object(Path, "read_text", lambda path, encoding="utf-8": files[path].decode(encoding)), \
             patch.object(local, "_atomic_write", side_effect=write), \
             patch.object(local, "load_site_policy", return_value=SITE_POLICY), \
             contextlib.redirect_stdout(io.StringIO()):
            summary = local.main(argv or list(payloads), base=Path("virtual-repository"))
        return summary, files, writes

    def test_cli_default_dry_run_returns_scope_summary_and_does_not_write(self):
        raw = json.dumps([release(), release(region="in"), release(model="POCO F7")]).encode()
        summary, _, writes = self._run_main({"first.json": raw})
        self.assertTrue(summary["dry_run"])
        self.assertEqual(writes, [])
        self.assertEqual(summary["scopes"]["CN"]["added_versions"], 1)
        self.assertEqual(summary["scopes"]["海外"]["regions"], {"IN": 1})
        self.assertEqual(len(summary["rejected_entries"]), 1)
        self.assertEqual(summary["scopes"]["CN"]["explicit_seed_devices"], 0)

    def test_apply_archives_exact_bytes_sha_count_no_paths_and_no_fake_seed_file(self):
        first = b"\xef\xbb\xbf" + json.dumps([release(codename="PMS110")], indent=1).encode()
        second = json.dumps([release(region="in")]).encode()
        inputs = {"elsewhere/oneplus_ota_final.json": first, "downloads/oneplus_ota_final.json": second}
        summary, files, writes = self._run_main(inputs, [*inputs, "--apply"])
        archive_dir = Path("virtual-repository") / local.ARCHIVE
        manifest = json.loads(files[archive_dir / "manifest.json"])
        self.assertEqual(len(manifest["sources"]), 2)
        for source in manifest["sources"]:
            raw = files[archive_dir / source["file"]]
            self.assertEqual(hashlib.sha256(raw).hexdigest(), source["sha256"])
            self.assertEqual(source["count"], 1)
            self.assertIn(raw, (first, second))
        self.assertNotIn("elsewhere", json.dumps(summary))
        self.assertNotIn("downloads", json.dumps(manifest))
        self.assertFalse(any("ota_seeds" in str(path) for path, _ in writes))
        self.assertEqual(summary["scopes"]["CN"]["site_visible_versions"], 0)
        rerun, _, second_writes = self._run_main(inputs, [*inputs, "--apply"], files)
        self.assertEqual(rerun["scopes"]["CN"]["added_versions"], 0)
        self.assertFalse(any("database" in str(path) for path, _ in second_writes))

    def test_bad_second_json_aborts_before_any_output_write(self):
        writes = []
        with self.assertRaises(ValueError):
            self._run_main({"good.json": json.dumps([release()]).encode(), "bad.json": b"{"},
                           ["good.json", "bad.json", "--apply"], writes=writes)
        self.assertEqual(writes, [])

    def test_prior_manifest_drops_paths_and_rejects_nonportable_filenames(self):
        digest = "a" * 64
        source = {"file": f"catalog-{digest}.json", "sha256": digest,
                  "count": 1, "accepted": 1, "rejected": 0, "path": "C:/Downloads/private.json"}
        manifest = {"schema_version": 1, "sources": [source]}
        self.assertNotIn("path", local._manifest_sources(manifest)[digest])
        source["file"] = "C:/Downloads/private.json"
        with self.assertRaises(ValueError):
            local._manifest_sources(manifest)

    def test_apply_merges_only_explicit_seeds_and_preserves_existing_wrappers(self):
        ota = "PJZ110_11.C.01_0010_202610010000"
        old_seed = {"品牌": "一加", "型号": "PJZ110", "地区": "IN", "机型": "Original overseas name",
                    "OTA版本": ["PJZ110_11.A.01_0010_202510010000"], "extra": "keep"}
        seed_path = Path("virtual-repository") / local.SEED_FILES["海外"]
        initial = {seed_path: json.dumps({"custom_wrapper": True, "机型": [old_seed]}).encode()}
        raw = json.dumps([release(region="in", ota_version=ota, working_model_string="PJZ110IN"), release()]).encode()
        _, files, _ = self._run_main({"source.json": raw}, ["source.json", "--apply"], initial)
        payload = json.loads(files[seed_path])
        self.assertTrue(payload["custom_wrapper"])
        self.assertEqual(payload["机型"][0]["extra"], "keep")
        self.assertEqual(payload["机型"][0]["机型"], old_seed["机型"])
        self.assertEqual(payload["机型"][0]["OTA版本"], [ota] + old_seed["OTA版本"])
        self.assertEqual(payload["机型"][0]["查询型号"], "PJZ110IN")
        self.assertNotIn(Path("virtual-repository") / local.SEED_FILES["CN"], files)

    def test_cli_metadata_integration_is_read_only_preserves_display_and_rich_metadata(self):
        first = release(working_model_string="PJZ110CN")
        second = release(version="PJZ110_17.0.0.104(CN01)", working_model_string="PJZ110CN",
                         url="https://component-ota-cn.allawntech.com/downloadCheck?id=2")
        foreign = release(region="in", working_model_string="PJZ110IN",
                          url="https://component-ota-in.allawnos.com/downloadCheck?id=3")
        raw = json.dumps([first, second, foreign]).encode()
        sha = hashlib.sha256(raw).hexdigest()
        newer = "PJZ110_11.C.02_0020_202610020000"
        cache = {"schema_version": 1, "entries": {
            first["url"]: metadata_entry(first, sha),
            second["url"]: metadata_entry(second, sha, index=2, ota=newer, status="reused"),
            foreign["url"]: metadata_entry(foreign, sha, index=3)}}
        original = normalize(first)[0][0]
        original.update({"安全补丁": "2026-09-01", "OTA版本": "PJZ110_11.C.00_0010_202609010000", "extra": "keep"})
        root = Path("virtual-repository")
        db_path = root / local.DB_FILES["CN"]
        initial = {db_path: json.dumps({"wrapper": "keep", "结果": [original]}).encode()}
        plans = []
        serialize = local._json_bytes

        def capture(payload):
            plans.append(copy.deepcopy(payload))
            return serialize(payload)

        inputs = {"source.json": raw, "metadata.json": json.dumps(cache).encode()}
        with patch.object(local, "_json_bytes", side_effect=capture):
            summary, _, writes = self._run_main(inputs, ["source.json", "--metadata", "metadata.json"], initial)
        self.assertEqual(writes, [])
        self.assertEqual(summary["metadata"], {"matched_versions": 3, "security_patch_versions": 3})
        self.assertEqual(summary["scopes"]["CN"]["explicit_seed_devices"], 1)
        self.assertEqual(summary["scopes"]["海外"]["explicit_seed_devices"], 1)
        domestic = next(p for p in plans if "结果" in p and p["结果"][0]["地区"] == "CN")
        self.assertEqual(domestic["wrapper"], "keep")
        self.assertEqual(domestic["结果"][0]["安全补丁"], "2026-09-01")
        self.assertEqual(domestic["结果"][0]["OTA版本"], original["OTA版本"])
        self.assertEqual(domestic["结果"][0]["extra"], "keep")
        self.assertEqual(domestic["结果"][1]["安全补丁"], "2026-10-05")
        self.assertEqual([row["版本"] for row in domestic["结果"]], [first["version"], second["version"]])
        seeds = [p["机型"][0] for p in plans if "机型" in p]
        cn_seed = next(seed for seed in seeds if seed["地区"] == "CN")
        in_seed = next(seed for seed in seeds if seed["地区"] == "IN")
        self.assertEqual(cn_seed["查询型号"], "PJZ110CN")
        self.assertEqual(in_seed["查询型号"], "PJZ110IN")
        self.assertEqual(cn_seed["OTA版本"], [newer, cache["entries"][first["url"]]["metadata"]["ota_target_version"]])
        # A cache existing alongside inputs is ignored unless explicitly selected.
        default, _, default_writes = self._run_main(inputs, ["source.json"], initial)
        self.assertNotIn("metadata", default)
        self.assertEqual(default["scopes"]["CN"]["explicit_seed_devices"], 0)
        self.assertEqual(default_writes, [])

    def test_metadata_false_candidates_failures_and_stale_references_never_promote(self):
        row = release()
        raw = json.dumps([row]).encode()
        sha = hashlib.sha256(raw).hexdigest()
        base = metadata_entry(row, sha)
        false_entries = [
            {**base, "status": "failed"}, {**base, "status": "pending"},
            {**base, "error": {"code": "missing_ota"}},
            {**base, "provenance": {"kind": "generated"}},
            {**base, "provenance": {"kind": []}},
            {**base, "metadata": {"ota_target_version": row["version"], "ota_candidate": base["metadata"]["ota_target_version"],
                                    "security_patch": "2026-10-05"}},
            {**base, "metadata": {"ota_target_version": "", "security_patch": "2026-10-05"}},
            {**base, "metadata": None}, {**base, "identities": []}, {**base, "references": []},
            {**base, "references": [{"source_sha256": "other-source", "row": 1}]},
            {**base, "references": [{"source_sha256": sha, "row": 2}]},
            {**base, "references": [{"source_sha256": sha, "row": True}]},
        ]
        for field, value in (("codename", "OTHER110"), ("region", "IN"), ("type", "线刷包"),
                             ("version", "different-version"), ("md5", "b" * 32)):
            false_entries.append({**base, "identities": [{**base["identities"][0], field: value}]})
        for entry in false_entries:
            with self.subTest(entry=entry):
                cache = {"schema_version": 1, "entries": {row["url"]: entry}}
                maps = local.trusted_metadata_maps(cache, sha, [row])
                self.assertEqual(maps, ({}, {}))
                inputs = {"source.json": raw, "metadata.json": json.dumps(cache).encode()}
                summary, _, writes = self._run_main(inputs, ["source.json", "--metadata", "metadata.json"])
                self.assertEqual(summary["metadata"]["matched_versions"], 0)
                self.assertEqual(summary["scopes"]["CN"]["explicit_seed_devices"], 0)
                self.assertEqual(writes, [])
        # Same identity, different cache URL is not proof for this catalog row.
        cache = {"schema_version": 1, "entries": {"https://ota.coloros.com/other.zip": base}}
        self.assertEqual(local.trusted_metadata_maps(cache, sha, [row]), ({}, {}))

    def test_metadata_invalid_patch_does_not_block_a_verified_legacy_ota(self):
        row = release(region="glo")
        sha = "a" * 64
        legacy = "PJZ110_11.A.01_0010_2110010000"
        for patch_value in ("2026-02-30", "guess", 20261005):
            entry = metadata_entry(row, sha, ota=legacy, status="reused")
            entry["metadata"]["security_patch"] = patch_value
            entry["provenance"]["kind"] = "database_exact_url"
            cache = {"schema_version": 1, "entries": {row["url"]: entry}}
            otas, metadata = local.trusted_metadata_maps(cache, sha, [row])
            self.assertEqual(metadata, {})
            rows, seeds, errors = normalize(row, trusted_ota=otas, trusted_metadata=metadata)
            self.assertFalse(errors)
            self.assertEqual(rows[0]["地区"], "GL")
            self.assertEqual(rows[0]["安全补丁"], "")
            self.assertEqual(seeds[0]["OTA版本"], [legacy])

    def test_metadata_unsupported_schema_aborts_before_writes(self):
        for cache in (None, [], {"schema_version": 2, "entries": {}}, {"schema_version": 1, "entries": []}):
            writes = []
            inputs = {"source.json": json.dumps([release()]).encode(), "metadata.json": json.dumps(cache).encode()}
            with self.assertRaises(ValueError):
                self._run_main(inputs, ["source.json", "--metadata", "metadata.json"], writes=writes)
            self.assertEqual(writes, [])

    def test_seed_merge_sorts_newest_first_three_preserves_query_and_regions(self):
        legacy = "PJZ110_11.A.01_0010_2110010000"
        old = "PJZ110_11.A.01_0010_202509010000"
        middle = "PJZ110_11.B.01_0010_202610010000"
        recent = "PJZ110_11.B.02_0010_202610010001"
        newest = "PJZ110_11.B.03_0010_20261001000101"
        existing = [{"型号": "PJZ110", "地区": "CN", "查询型号": "original-query", "OTA版本": [legacy, middle, old]}]
        snapshot = copy.deepcopy(existing)
        incoming = [{"型号": "PJZ110", "地区": "CN", "查询型号": "new-query", "OTA版本": [middle, newest, recent]},
                    {"型号": "PJZ110", "地区": "IN", "查询型号": "PJZ110IN", "OTA版本": [legacy, recent]}]
        merged = local.merge_seed_catalog(existing, incoming)
        self.assertEqual(merged[0]["OTA版本"][:3], [newest, recent, middle])
        self.assertEqual(merged[0]["OTA版本"][3:], [old, legacy])
        self.assertEqual(merged[0]["查询型号"], "original-query")
        self.assertEqual(merged[1]["查询型号"], "PJZ110IN")
        self.assertEqual(existing, snapshot)
        self.assertEqual(local.merge_seed_catalog(merged, incoming), merged)


SITE_POLICY = local.load_site_policy()


if __name__ == "__main__":
    unittest.main()
