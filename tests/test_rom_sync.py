import io
import sys
import unittest
import zipfile
import tempfile
import json
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "ota"), str(ROOT / "tools")]
from sync_upstream import merge_rows, merge_seeds, parse_snapshot, region_of, write_json
from rom_regions import is_domestic, is_site_visible, EXCLUDED_MODELS
from sync_model_catalog import parse_models, domestic_oneplus_names


class RomSyncTests(unittest.TestCase):
    def test_query_journal_retries_a_temporary_windows_file_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'journal.json'
            original = Path.replace
            calls = []
            def replace(source, target):
                calls.append(target)
                if len(calls) == 1:
                    raise PermissionError('destination is temporarily being read')
                return original(source, target)
            with patch.object(Path, 'replace', replace), patch('sync_upstream.time.sleep'):
                write_json(path, {'completed': 100})
            self.assertEqual(json.loads(path.read_text()), {'completed': 100})
            self.assertEqual(len(calls), 2)

    def test_explicit_user_exclusions_survive_upstream_names_and_new_firmware(self):
        self.assertEqual(len(EXCLUDED_MODELS), 29)
        for model in EXCLUDED_MODELS:
            self.assertFalse(is_site_visible({'机型': 'Changed upstream name', '型号': model.lower(), '地区': 'CN', '版本': '17.0.0.100'}))
        self.assertFalse(is_site_visible({'机型': 'OPPO Band new', '型号': 'NEW110', '地区': 'CN'}))
        self.assertTrue(is_site_visible({'机型': 'OPPO A8 全网通版', '型号': 'PDBM00', '地区': 'CN'}))

    def test_publish_policy_removes_special_variants_without_deleting_archive(self):
        for name in ('OPPO Find X7 Ultra 卫星通信版', 'OPPO A11 移动版',
                     '一加手机 X 移动版 / 联通版', '真我 V3 运营商定制版',
                     '小新Pad 2022（电信版）', '真我 X50t 电信合作版', '一加手表 2', 'OPPO Watch X'):
            row = {'机型': name, '型号': 'TEST110', '地区': 'CN'}
            self.assertTrue(is_domestic(row))
            self.assertFalse(is_site_visible(row), name)
        for name in ('OPPO Find X7 Ultra', 'OPPO Pad 3', '一加 Ace 3 原神刻晴定制机'):
            self.assertTrue(is_site_visible({'机型': name, '型号': 'TEST110', '地区': 'CN'}))

    def test_chinese_oneplus_labels_do_not_show_shared_overseas_names(self):
        source = '\n'.join([
            '`ONE E1001`: 一加手机 X 移动版 / 联通版',
            '`ONE A0001`: 一加手机 全网通版 / 移动版 / 国际版',
            '`ONE A2003`: 一加手机 2 国际版',
            '`GM1915`: 一加 7 Pro 北美版 / 国际版',
        ])
        names = domestic_oneplus_names(source)
        self.assertEqual(names['ONE E1001'], '一加手机 X 移动版 / 联通版')
        self.assertEqual(names['ONE A0001'], '一加手机 全网通版 / 移动版')
        self.assertNotIn('ONE A2003', names)
        self.assertNotIn('GM1915', names)

    def test_inventory_includes_models_without_inventing_firmware(self):
        models = parse_models('`RMX1` `RMX2`: realme test', '真我', 'GL')
        self.assertEqual(len(models), 2)
        self.assertTrue(all(r['地区'] == 'GL' and r['状态'] == '待取得OTA种子' for r in models))
        self.assertTrue(all('链接' not in r and 'OTA版本' not in r for r in models))
        both = parse_models('`GM1900`: OnePlus test China / Global', '一加', None)
        self.assertEqual({r['地区'] for r in both}, {'CN', 'GL'})

    def test_catalog_rejects_overseas_even_when_mislabeled(self):
        self.assertTrue(is_domestic({"地区": "CN", "型号": "PLK110"}))
        for row in ({"地区": "IN", "型号": "RMX5200"},
                    {"地区": "CN", "型号": "CPH2769"},
                    {"版本": "17.0.0.106(EX01)"},
                    {"机型": "OnePlus 15 (GLO)"}):
            self.assertFalse(is_domestic(row), row)

    def test_region_alias_and_unknown_region(self):
        self.assertEqual(region_of("OnePlus 15 (GLO)", ""), "GL")
        self.assertEqual(region_of("一加15", ""), "CN")
        self.assertEqual(region_of("OnePlus (MX)", ""), "MX")
        self.assertEqual(region_of("OnePlus (APC)", "APC"), "APC")
        with self.assertRaises(ValueError):
            region_of("unknown", "not-a-region")

    def test_parse_full_history_and_keep_region_identity(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("snapshot/models/一加15/ota-version.txt", "PLK110_11.C.1_0010_202610010000 # ColorOS: PLK110_17.0.0.100(CN01)\n")
            z.writestr("snapshot/links/一加15/PLK110_17.0.0.100(CN01).txt", "https://component-ota-cn.allawntech.com/downloadCheck?id=1")
            z.writestr("snapshot/models/OnePlus 15 (IN)/region.txt", "IN")
            z.writestr("snapshot/models/OnePlus 15 (IN)/ota-version.txt", "CPH2745_11.C.1_0010_202610010000 # ColorOS: CPH2745_17.0.0.102(EX01)\n")
            z.writestr("snapshot/links/OnePlus 15 (IN)/CPH2745_17.0.0.102(EX01).txt", "https://component-ota-in.allawnos.com/downloadCheck?id=2")
            z.writestr("snapshot/links/OnePlus 15 (IN)/bad.txt", "https://attacker.example/package.zip")
        with zipfile.ZipFile(buf) as z:
            rows, seeds = parse_snapshot(z, {"PLK110": ("一加", "一加 15")})
        self.assertEqual(len(rows), 2)
        self.assertEqual(len(seeds), 2)
        self.assertEqual(sum(is_domestic(r) for r in rows), 1)
        self.assertEqual({s["地区"] for s in seeds}, {"CN", "IN"})
        self.assertTrue(all(r["OTA版本"] for r in rows))

    def test_merge_does_not_mix_regions_or_duplicate_on_rerun(self):
        old = {"型号": "RMX1", "机型": "Friendly name", "地区": "CN", "类型": "卡刷包", "版本": "17", "链接": "old", "OTA版本": "seed"}
        incoming = [{**old, "机型": "other name", "链接": "new", "OTA版本": ""}, {**old, "地区": "IN"}]
        merged, added = merge_rows([old], incoming)
        self.assertEqual(added, 1)
        self.assertEqual(len(merge_rows(merged, incoming)[0]), 2)
        self.assertEqual(merged[0]["OTA版本"], "seed")
        self.assertEqual(merged[0]["机型"], "Friendly name")
        devices = merge_seeds([], [{"型号": "RMX1", "品牌": "真我", "机型": "GT", "地区": region, "OTA版本": ["a"]} for region in ("CN", "IN")])
        self.assertEqual(len(devices), 2)


if __name__ == "__main__":
    unittest.main()
