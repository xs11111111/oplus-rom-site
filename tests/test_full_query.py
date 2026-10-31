import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ota'))
from rerun_all import build_devices


class FullQueryTests(unittest.TestCase):
    def test_real_seed_regions_and_working_model_do_not_mix(self):
        seeds = [{'品牌': 'OPPO', '机型': 'phone', '型号': 'RMX1234', '地区': r,
                  'OTA版本': [r + '-real-seed'], '查询型号': 'RMX1234EEA' if r == 'EU' else 'RMX1234'} for r in ('CN', 'EU')]
        cn = build_devices(seeds, [], [], False, True)
        overseas = build_devices(seeds, [], [], True, True)
        self.assertEqual(set(cn), {'CN:RMX1234'})
        self.assertEqual(set(overseas), {'EU:RMX1234'})
        self.assertEqual(overseas['EU:RMX1234']['查询型号'], 'RMX1234EEA')

    def test_no_version_candidates_stay_inputs_and_removed_models_remain_hidden(self):
        rows = [{'品牌': 'OPPO', '机型': 'phone', '型号': code, '地区': 'CN'} for code in ('NEW110', 'PMS110')]
        self.assertFalse(build_devices([], rows, [], False, True))
        devices = build_devices([], rows, [], False, False)
        self.assertEqual(set(devices), {'CN:NEW110'})
        self.assertEqual(len(devices['CN:NEW110']['候选']), 5)
        self.assertNotIn('OTA版本', devices['CN:NEW110'])
        devices = build_devices([{**rows[0], 'OTA版本': []}], rows, [], False, False)
        self.assertEqual(len(devices['CN:NEW110']['候选']), 5)


if __name__ == '__main__':
    unittest.main()
