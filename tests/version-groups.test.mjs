import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = (await readFile(new URL('../src/app.js', import.meta.url), 'utf8'))
  .replace('  initBrands();', '  globalThis.versions = { groupVersions, displayVer };');
const context = vm.createContext({ document: {
  getElementById: () => ({ addEventListener() {} }), addEventListener() {},
} });
vm.runInContext(source, context);
const { groupVersions, displayVer } = context.versions;
const row = (version, type = '卡刷包', ota = '') => ({ 型号: 'RMX3708', 版本: version, 类型: type, OTA版本: ota });

test('same release merges UI/repeated-model aliases and both package types without losing original lookup strings', () => {
  const records = [row('RMX3708_16.0.3.501(CN01)_260325', '线刷包'),
    row('RMX3708_UI RMX3708_16.0.3.501(CN01)'), row('16.0.3.501(CN01)')];
  const originals = records.map(r => r['版本']);
  const groups = groupVersions(records);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 3);
  assert.deepEqual(new Set(groups[0].map(r => r['类型'])), new Set(['卡刷包', '线刷包']));
  assert.deepEqual(records.map(r => r['版本']), originals);
  for (const r of records) assert.equal(displayVer(r['版本']), '16.0.3.501(CN01)');
});

test('different firmware builds, variants and patch/channel labels remain separate', () => {
  assert.equal(groupVersions([row('16.0.3.501(CN01)'), row('16.0.3.503(CN01)')]).length, 2);
  assert.equal(groupVersions([row('16.0.3.501(CN01)'), row('16.0.3.501(CN02)')]).length, 2);
  assert.equal(groupVersions([row('16.0.3.501(CN01)'), row('16.0.3.501(SP01CN01)')]).length, 2);
  assert.equal(groupVersions([row('16.0.3.501(CN01)'), row('16.0.3.501(CN01M001)')]).length, 2);
  assert.equal(groupVersions([row('PJD110_16.0.3.501(CN01)'), row('PJD110Ovt_16.0.3.501(CN01)')]).length, 2);
  assert.equal(groupVersions([row('PEEM00_16.0.3.501(CN01)'), row('PEEM00FLU_16.0.3.501(CN01)')]).length, 2);
});

test('formatting-only label, case and timestamp differences merge for legacy and current records', () => {
  assert.equal(groupVersions([row('RMX3708_realme UI RMX3708_16.0.3.501（CN01）_20260325192700'), row('16.0.3.501(CN01)')]).length, 1);
  assert.equal(groupVersions([row('RMX3708_11_H.42_260325'), row('RMX3708_11.H.42')]).length, 1);
  assert.equal(displayVer(' rmx3708_UI RMX3708_16.0.3.501(CN01) '), '16.0.3.501(CN01)');
});

test('real RMX3708 catalog shows each screenshot release once, keeping both download types', async () => {
  const data = JSON.parse(await readFile(new URL('../public/data/realme.json', import.meta.url), 'utf8'));
  const records = data['版本'].filter(r => r['型号'] === 'RMX3708');
  const groups = groupVersions(records);
  for (const version of ['16.0.3.503', '16.0.3.501', '16.0.2.400', '16.0.1.304']) {
    const matching = groups.filter(g => displayVer(g[0]['版本']).startsWith(version + '(CN01)'));
    assert.equal(matching.length, 1, version);
    if (['16.0.3.501', '16.0.2.400'].includes(version)) {
      assert.deepEqual(new Set(matching[0].map(r => r['类型'])), new Set(['线刷包', '卡刷包']));
    }
  }
});
