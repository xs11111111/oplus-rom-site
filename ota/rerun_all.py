"""Resumable full-seed OTA query journal. Databases are changed only by --apply.

Run CN and overseas separately; --known-only permits overlap with extraction.
A later run skips completed inputs and queries newly extracted seeds. Synthetic
model-derived candidates remain query inputs, never confirmed seed records.
"""
import argparse
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import Counter

from sync_upstream import BASE, read_json, write_json, merge_rows, merge_seeds, valid_link
from discover_pending import candidate_versions, MARKER
from oplus_query import REGIONS, get_request_stats

sys.path.insert(0, str(BASE / 'tools'))
from rom_regions import is_domestic, is_site_visible


def device_key(row):
    return str(row.get('地区') or 'CN').upper() + ':' + str(row.get('型号') or '').strip().upper()


def build_devices(seeds, rows, catalog, overseas, known_only):
    devices = {}
    for seed in seeds:
        region = str(seed.get('地区') or 'CN').upper()
        if (region != 'CN') != overseas:
            continue
        if not any(seed.get('OTA版本') or []):
            continue
        key = device_key(seed)
        dev = devices.setdefault(key, {**seed, '型号': str(seed['型号']).strip().upper(), '地区': region, '版本': [], '候选': []})
        for version in seed.get('OTA版本') or []:
            if version and version not in dev['版本']:
                dev['版本'].append(version)
    if not known_only:
        for row in list(rows) + list(catalog):
            region = str(row.get('地区') or 'CN').upper()
            if (region != 'CN') != overseas or row.get('品牌') not in ('OPPO', '一加', '真我'):
                continue
            if not overseas and not is_site_visible(row):
                continue
            key = device_key(row)
            if key not in devices:
                candidates = candidate_versions(row['型号'])
                if candidates:
                    devices[key] = {**row, '地区': region, '版本': candidates, '候选': candidates}
    return devices


def apply_report(report, scope):
    path = BASE / f'database/OPLUS全部版本信息_{scope}_标准格式.json'
    rows, added = merge_rows(read_json(path, '结果'), report['rows'])
    write_json(path, {'生成时间': time.strftime('%Y-%m-%d %H:%M:%S'), '说明': f'OPLUS {scope} OTA 归档', '结果': rows})
    seed_path = BASE / ('ota/ota_seeds.json' if scope == 'CN' else 'ota/ota_seeds_overseas.json')
    seeds = merge_seeds(read_json(seed_path, '机型'), [
        {**{k: r[k] for k in ('品牌', '机型', '型号', '地区')},
         **({'查询型号': r['查询型号']} if r.get('查询型号') else {}), 'OTA版本': [r['OTA版本']]} for r in report['rows']])
    write_json(seed_path, {'生成时间': time.strftime('%Y-%m-%d %H:%M:%S'),
        '统计': {'机型数': len(seeds), 'OTA版本总数': sum(len(x['OTA版本']) for x in seeds)}, '机型': seeds})
    return added


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scope', choices=('CN', 'overseas'), required=True)
    parser.add_argument('--workers', type=int, default=8)
    parser.add_argument('--timeout', type=float, default=8)
    parser.add_argument('--known-only', action='store_true')
    parser.add_argument('--apply', action='store_true', help='merge all journal results, including previous passes')
    args = parser.parse_args()
    overseas = args.scope == 'overseas'
    scope = '海外' if overseas else 'CN'
    report_path = BASE / f'ota/full_query_{args.scope}.json'
    report = json.loads(report_path.read_text(encoding='utf-8')) if report_path.exists() else {
        'schema': 1, 'scope': args.scope, 'devices': {}, 'rows': [], 'runs': []}
    assert report['schema'] == 1 and report['scope'] == args.scope
    seeds = read_json(BASE / ('ota/ota_seeds_overseas.json' if overseas else 'ota/ota_seeds.json'), '机型')
    rows = read_json(BASE / f'database/OPLUS全部版本信息_{scope}_标准格式.json', '结果')
    catalog = read_json(BASE / f'database/OPLUS机型目录_{scope}.json', '机型')
    devices = build_devices(seeds, rows, catalog, overseas, args.known_only)
    tasks = []
    for key, device in devices.items():
        previous = report['devices'].get(key, {})
        completed = set(previous.get('queried_inputs') or [])
        remaining = [v for v in device['版本'] if v not in completed]
        if remaining:
            tasks.append((key, {**device, '版本': remaining}))
    # Reuse the daily chain algorithm with no seed/time cutoff for this request.
    import update_daily as daily
    daily.MAX_SEEDS, daily.MAX_EMPTY, daily.MAX_ROUNDS = 0, 1, 15
    daily.TIMEOUT, daily.DEADLINE = (3.05, args.timeout), float('inf')
    started = time.monotonic()
    existing = {(r['型号'], r['地区'], r['OTA版本'], r['链接']) for r in report['rows']}
    run = {'started_at': time.strftime('%Y-%m-%d %H:%M:%S'), 'known_only': args.known_only,
           'requested_devices': len(tasks), 'requested_inputs': sum(len(d['版本']) for _, d in tasks), 'completed_devices': 0}
    report['runs'].append(run)

    def save():
        report['updated_at'] = time.strftime('%Y-%m-%d %H:%M:%S')
        run['elapsed_seconds'] = round(time.monotonic() - started)
        run['requests'] = get_request_stats()
        report['status_counts'] = dict(Counter(x['status'] for x in report['devices'].values()))
        write_json(report_path, report)

    save()
    print(f"Full {args.scope}: {run['requested_devices']} devices, {run['requested_inputs']} inputs", flush=True)
    with ThreadPoolExecutor(max_workers=max(1, min(args.workers, 8))) as pool:
        futures = {}
        for key, dev in tasks:
            if dev['地区'] in REGIONS:
                trace = []
                futures[pool.submit(daily.chain_query, dev, trace)] = (key, dev, trace)
        for key, dev in tasks:
            if dev['地区'] not in REGIONS:
                report['devices'][key] = {'status': 'unsupported_region', 'queried_inputs': [], 'region': dev['地区']}
                run['completed_devices'] += 1
        for future in as_completed(futures):
            key, dev, trace = futures[future]
            prior = report['devices'].get(key, {})
            try:
                found = future.result()
                for ota, version, link, md5, size, security in found:
                    identity = (dev['型号'], dev['地区'], ota, link)
                    if MARKER in ota or not valid_link(link) or identity in existing:
                        continue
                    row = {**{k: dev[k] for k in ('品牌', '机型', '型号', '地区')}, '类型': '卡刷包',
                           '版本': version or ota, 'OTA版本': ota, '链接': link, 'MD5': md5, '大小': size,
                           '安全补丁': security, '来源': 'OTA 全种子重新查询', '状态': 'ok', '错误': ''}
                    if not overseas and not is_domestic(row):
                        continue
                    if dev.get('查询型号'):
                        row['查询型号'] = dev['查询型号']
                    report['rows'].append(row)
                    existing.add(identity)
                completed = list(dict.fromkeys(prior.get('queried_inputs', []) + trace))
                report['devices'][key] = {'status': 'queried', 'queried_inputs': completed,
                    'generated_inputs': list(dict.fromkeys(prior.get('generated_inputs', []) + dev.get('候选', []))), 'region': dev['地区']}
            except Exception as error:
                report['devices'][key] = {**prior, 'status': 'failed', 'error': str(error)[:200], 'region': dev['地区']}
            run['completed_devices'] += 1
            try:
                save()
            except PermissionError:
                # Keep consuming completed futures while a Windows reader has
                # the journal open. The next completion/final save persists the
                # complete in-memory state instead of discarding later results.
                print('Progress file temporarily locked; retaining results for next save', flush=True)
            if run['completed_devices'] % 10 == 0 or run['completed_devices'] == len(tasks):
                print(f"PROGRESS {args.scope} {run['completed_devices']}/{len(tasks)} records={len(report['rows'])} requests={run['requests']}", flush=True)
    run['complete'] = run['completed_devices'] == len(tasks)
    if args.apply:
        run['added_to_archive'] = apply_report(report, scope)
    save()
    print(json.dumps(run, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
