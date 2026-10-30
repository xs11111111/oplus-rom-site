import test from 'node:test';
import assert from 'node:assert/strict';
import { isDomestic } from '../functions/api/_regions.js';

test('old KV snapshots cannot expose overseas devices in site APIs', () => {
  assert.equal(isDomestic({ 型号: 'PLK110', 地区: 'CN' }), true);
  for (const row of [
    { 型号: 'CPH2769', 地区: 'CN' },
    { 型号: 'RMX5200', 地区: 'IN' },
    { 版本: '17.0.0.106(EX01)' },
    { 机型: 'OnePlus 15 (GLO)' },
  ]) assert.equal(isDomestic(row), false);
});
