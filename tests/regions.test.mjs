import test from 'node:test';
import assert from 'node:assert/strict';
import { isDomestic, isSiteVisible } from '../functions/api/_regions.js';
import policy from '../config/site-model-policy.json' with { type: 'json' };

test('all user-listed models stay hidden even after upstream name changes or firmware discovery', () => {
  assert.equal(policy.excludedModels.length, 29);
  for (const model of policy.excludedModels) {
    assert.equal(isSiteVisible({ 型号: model.toLowerCase(), 机型: 'New source name', 地区: 'CN', 版本: '17.0.0.100' }), false);
  }
  for (const model of ['A6000', 'A6010', 'A2001', 'A3000', 'A3010', 'E1000']) {
    assert.equal(isSiteVisible({ 型号: model, 地区: 'CN' }), false);
  }
  assert.equal(isSiteVisible({ 型号: 'NEW110', 机型: 'OPPO Band new', 地区: 'CN' }), false);
  assert.equal(isSiteVisible({ 型号: 'PDBM00', 机型: 'OPPO A8 全网通版', 地区: 'CN' }), true);
});

test('old KV snapshots cannot expose overseas devices in site APIs', () => {
  assert.equal(isDomestic({ 型号: 'PLK110', 地区: 'CN' }), true);
  for (const row of [
    { 型号: 'CPH2769', 地区: 'CN' },
    { 型号: 'RMX5200', 地区: 'IN' },
    { 版本: '17.0.0.106(EX01)' },
    { 机型: 'OnePlus 15 (GLO)' },
    { 机型: 'OPPO Band 运动版 (国际版)', 地区: 'CN' },
  ]) assert.equal(isDomestic(row), false);
});

test('site excludes satellite, carrier variants and watches, retaining Git archives', () => {
  for (const name of ['OPPO Find X8 Ultra 卫星通信版', 'OPPO Find N6 卫星版',
    'OPPO A11 移动版', '一加手机 X 移动版 / 联通版', '真我 V5 运营商定制版',
    '小新Pad 2022（电信版）', '真我 X50t 电信合作版', '一加手表 2 国行版',
    'OPPO Watch 3 Pro', 'OPPO Find X8 Satellite']) {
    const row = { 机型: name, 型号: 'TEST110', 地区: 'CN' };
    assert.equal(isDomestic(row), true);
    assert.equal(isSiteVisible(row), false, name);
  }
  for (const name of ['OPPO Find X8 Ultra', '一加 Ace 3 原神刻晴定制机', '真我 GT8 Pro', 'OPPO Pad 3']) {
    assert.equal(isSiteVisible({ 机型: name, 型号: 'TEST110', 地区: 'CN' }), true);
  }
});
