import sys
import time
import unittest
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ota'))
from discover_pending import candidate_versions, pending_models, firmware_row, discover
from oplus_query import query_with_retry
from oplus_query import REGIONS, SERVER_ORDER


DEVICE = {'品牌': 'OPPO', '机型': 'OPPO test', '型号': 'PNA110', '地区': 'CN'}


def response(ota='PNA110_11.A.10_0100_202610310000', url='https://component-ota-cn.allawntech.com/downloadCheck?id=test'):
    return {'realOtaVersion': ota, 'realVersionName': 'PNA110_17.0.0.100(CN01)',
            'components': [{'componentName': 'my_manifest', 'componentPackets': {'manualUrl': url, 'md5': 'test'}}]}


class PendingDiscoveryTests(unittest.TestCase):
    def test_every_local_catalog_region_has_an_explicit_carrier_and_server(self):
        for region in ('CN', 'IN', 'EU', 'ID', 'TH', 'MY', 'SA', 'PH', 'TW', 'MEA', 'VN', 'SG', 'LATAM', 'APC', 'LK', 'EG', 'BR', 'KZ', 'OCA', 'MX', 'RU', 'GL', 'TR', 'NA'):
            self.assertRegex(REGIONS[region][1], r'^[01]{8}$')
            self.assertTrue(SERVER_ORDER[region])
        self.assertEqual(REGIONS['SG'][1], '00101100')
        self.assertEqual(REGIONS['KZ'][1], '01011010')

    def test_full_seed_run_queries_every_seed_and_preserves_working_model(self):
        import update_daily as daily
        device = {**DEVICE, '地区': 'EU', '版本': ['seed1', 'seed2', 'seed3', 'seed4'], '查询型号': 'PNA110EUEX'}
        with patch.object(daily, 'MAX_SEEDS', 0), patch.object(daily, 'MAX_ROUNDS', 1), patch.object(daily, 'MAX_EMPTY', 1), patch.object(daily, 'DEADLINE', float('inf')), patch.object(daily, 'query_with_retry', return_value=(None, None)) as query:
            trace = []
            self.assertEqual(daily.chain_query(device, trace), [])
            self.assertEqual(query.call_count, 4)
            self.assertEqual(trace, device['版本'])
            self.assertTrue(all(call.kwargs['model_override'] == 'PNA110EUEX' for call in query.call_args_list))

    def test_daily_query_uses_same_region_v6_before_accepting_legacy_empty(self):
        with patch('oplus_query.query_ota', side_effect=RuntimeError('2004 artifactV1Result is empty')) as old, patch('oplus_v6.query_v6', return_value=response()) as modern:
            result, region = query_with_retry('PNA110', 'real-seed', '10010111', [1, 3, 0, 2])
            self.assertEqual(region, 1)
            self.assertEqual(result['realOtaVersion'], response()['realOtaVersion'])
            self.assertEqual(old.call_count, 1)
            self.assertEqual(modern.call_count, 1)
        with patch('oplus_query.query_ota', side_effect=RuntimeError('2004 empty')) as old, patch('oplus_v6.query_v6', side_effect=RuntimeError('v6 response 304')):
            self.assertEqual(query_with_retry('PNA110', 'real-seed', '10010111', [1, 3]), (None, None))
            self.assertEqual(old.call_count, 1)

    def test_candidates_only_for_eligible_zero_version_cn_models(self):
        devices = pending_models([DEVICE, DEVICE, {**DEVICE, '地区': 'IN'},
            {**DEVICE, '型号': 'PMS110'}, {**DEVICE, '型号': 'RMX1901'},
            {**DEVICE, '型号': 'KNOWN110'}], [{'型号': 'KNOWN110', '地区': 'CN'}])
        self.assertEqual({d['型号'] for d in devices}, {'PNA110', 'RMX1901'})
        self.assertEqual(len(candidate_versions('pna110')), 5)
        self.assertEqual(candidate_versions('ONEPLUS A6000'), [])

    def test_only_real_matching_official_package_can_be_imported(self):
        row = firmware_row(DEVICE, response())
        self.assertEqual(row['地区'], 'CN')
        self.assertIn('202610310000', row['OTA版本'])
        self.assertIsNone(firmware_row(DEVICE, response(candidate_versions('PNA110')[0])))
        self.assertIsNone(firmware_row(DEVICE, response('CPH2769_11.A.1_0010_202610310000')))
        self.assertIsNone(firmware_row(DEVICE, response(url='https://attacker.test/file.zip')))
        self.assertIsNone(firmware_row(DEVICE, response(url='https://component-ota-cn.allawntech.com/changelog.html')))

    def test_discovery_tracks_network_errors_and_does_not_count_candidates_as_releases(self):
        def empty(*args, **kwargs):
            raise RuntimeError('2004 artifactV1Result is empty')
        rows, report = discover(DEVICE, time.monotonic() + 10, 1, {'v3': empty})
        self.assertEqual(rows, [])
        self.assertEqual(len(report['查询']), 5)
        self.assertEqual(report['状态'], '暂未取得有效固件')
        def failure(*args, **kwargs):
            raise TimeoutError('network timeout')
        rows, report = discover(DEVICE, time.monotonic() + 10, 1, {'v3': failure})
        self.assertEqual(rows, [])
        self.assertEqual(report['状态'], '查询失败')
        def actual(*args, **kwargs):
            return response()
        rows, report = discover(DEVICE, time.monotonic() + 10, 1, {'v3': actual})
        self.assertEqual(len(rows), 5)
        self.assertEqual(report['状态'], '取得真实固件')
        self.assertTrue(all(row['OTA版本'] not in candidate_versions('PNA110') for row in rows))


if __name__ == '__main__':
    unittest.main()
