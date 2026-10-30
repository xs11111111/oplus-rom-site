import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ota'))
from sync_daniel import normalize_catalog, merge_catalog


def release(device='OP 13', model='PJZ110', region='CN', version='PJZ110_17.0.0.103(CN01)'):
    return {'device': device, 'model': model, 'region': region, 'version': version,
            'ota_version': model + '_11.C.01_0010_202610010000',
            'source_url': 'https://component-ota-cn.allawntech.com/downloadCheck?id=1',
            'security_patch': '2026-10-01'}


class DanielImportTests(unittest.TestCase):
    def test_exclude_entire_xiaomi_family_and_keep_regions(self):
        source = [release(), release(region='GLO'), release(region='IN')]
        source += [release(device=name) for name in ('Xiaomi 17', 'REDMI Note 17', 'POCO F7')]
        rows, seeds, cache = normalize_catalog({'count': 6, 'releases': source}, {})
        self.assertEqual(len(rows), 3)
        self.assertEqual({r['地区'] for r in rows}, {'CN', 'GL', 'IN'})
        self.assertEqual(len(cache), 3)
        self.assertEqual(len(seeds), 3)
        self.assertEqual(rows[0]['机型'], '一加 13')

    def test_preserve_special_model_names_for_site_filter(self):
        known = {('OPPO', 'PKU110'): 'OPPO Find X8 Ultra 卫星通信版'}
        rows, _, _ = normalize_catalog({'releases': [release('OPPO FIND X8 ULTRA', 'PKU110')]}, known)
        self.assertIn('卫星通信版', rows[0]['机型'])

    def test_rerun_does_not_duplicate_versions_and_enriches_original_link(self):
        incoming, _, _ = normalize_catalog({'releases': [release()]}, {})
        old = {**incoming[0], '安全补丁': '', '链接': 'https://official.example/file.zip?Expires=1'}
        merged, added, enriched = merge_catalog([old], incoming)
        self.assertEqual((len(merged), added, enriched), (1, 0, 1))
        self.assertIn('downloadCheck', merged[0]['链接'])
        self.assertEqual(merge_catalog(merged, incoming)[1:], (0, 0))

    def test_reject_incomplete_catalog_and_nonofficial_downloads(self):
        with self.assertRaises(ValueError):
            normalize_catalog({'count': 2, 'releases': [release()]}, {})
        bad = release()
        bad['source_url'] = 'http://127.0.0.1/private'
        with self.assertRaises(ValueError):
            normalize_catalog({'releases': [bad]}, {})

    def test_ota_fallback_matches_package_type_and_retains_corrected_version(self):
        incoming, _, _ = normalize_catalog({'releases': [release()]}, {})
        card = {**incoming[0], '版本': 'corrected-version', '安全补丁': '', '链接': 'https://official.example/card.zip'}
        flash = {**card, '类型': '线刷包', '链接': 'https://official.example/flash.zip'}
        merged, added, enriched = merge_catalog([card, flash], incoming)
        self.assertEqual((len(merged), added, enriched), (2, 0, 1))
        self.assertEqual(merged[0]['版本'], 'corrected-version')
        self.assertIn('downloadCheck', merged[0]['链接'])
        self.assertEqual(merged[1]['链接'], 'https://official.example/flash.zip')
        merged, added, _ = merge_catalog([flash], incoming)
        self.assertEqual((len(merged), added), (2, 1))


if __name__ == '__main__':
    unittest.main()
