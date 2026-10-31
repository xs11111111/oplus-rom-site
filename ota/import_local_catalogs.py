"""Merge local OTA JSON lists without deriving OTA identifiers from versions.

Preview (no writes)::
    py -B ota/import_local_catalogs.py first.json second.json
    py -B ota/import_local_catalogs.py first.json --metadata ota/catalog_metadata.json

Add --apply to archive the exact input bytes and merge databases/seeds. Archives
are content-addressed, so equal basenames and repeated imports are safe. This
module never downloads packages or builds/publishes site data; the existing
tools/rom_regions.py and config/site-model-policy.json remain authoritative.

normalize_catalog returns (rows, explicit_seeds, rejected_entries).
merge_catalog returns (copied_rows, added_count, enriched_count). Its identity is
strictly model code + region + package type + display version, with no OTA-based
fallback. trusted_ota, when supplied by a metadata extractor, maps that same
identity to an actual OTA identifier (or list of identifiers).
--metadata reads the extractor's cache only; it never starts extraction. Cache
references must match the source SHA, row, URL and identity. Security patches
fill blanks, while visible display versions and rich existing metadata survive.
"""

import argparse
import copy
import hashlib
import importlib.util
import json
import math
import os
import re
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit


BASE = Path(__file__).resolve().parents[1]
ARCHIVE = Path("ota/sources/local_catalogs")
REGIONS = frozenset("CN IN EU ID TH MY SA PH TW MEA VN SG LATAM APC LK EG BR KZ OCA MX RU GL TR NA".split())
FOREIGN_LABEL = re.compile(r"[\[(]\s*(?:" + "|".join(sorted((REGIONS - {"CN"}) | {"GLO"})) + r")\s*[\])]", re.I)
OFFICIAL_DOMAINS = (
    "allawntech.com", "allawnos.com", "allawnfs.com", "allawnofs.com",
    "realme.com", "realmemobile.com", "coloros.com", "h2os.com",
)
DB_FILES = {scope: f"database/OPLUS全部版本信息_{scope}_标准格式.json" for scope in ("CN", "海外")}
SEED_FILES = {"CN": "ota/ota_seeds.json", "海外": "ota/ota_seeds_overseas.json"}


def normalize_region(value):
    """GLO is the only alias. Missing/unknown regions never default to CN."""
    region = _text(value, "region", required=True).upper()
    region = "GL" if region == "GLO" else region
    if region not in REGIONS:
        raise ValueError("unsupported region")
    return region


def brand_of(name):
    if re.search(r"\b(?:xiaomi|redmi|poco)\b|小米|红米", name, re.I):
        return None
    for pattern, brand in ((r"^(?:OnePlus\b|OP\b|一加)", "一加"),
                           (r"^OPPO\b", "OPPO"), (r"^(?:realme\b|真我)", "真我")):
        if re.search(pattern, name, re.I):
            return brand
    return None


def valid_link(value):
    """Validate the authority, not a substring in an attacker-controlled URL."""
    if not isinstance(value, str) or re.search(r"[\s\\\x00-\x1f\x7f]", value):
        return False
    try:
        url = urlsplit(value)
        host = (url.hostname or "").lower()
        return bool(
            url.scheme.lower() == "https" and url.username is None and url.password is None
            and url.port in (None, 443) and not url.fragment
            and re.fullmatch(r"[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?", host)
            and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", part) for part in host.split("."))
            and any(host == domain or host.endswith("." + domain) for domain in OFFICIAL_DOMAINS)
        )
    except ValueError:
        return False


def load_site_policy(base=BASE):
    # Execute the shared, local policy rather than maintain a second filter list.
    spec = importlib.util.spec_from_file_location("local_catalog_site_policy", Path(base) / "tools/rom_regions.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _text(value, field, required=False):
    if value is None and not required:
        return ""
    if not isinstance(value, str) or re.search(r"[\x00-\x1f\x7f]", value):
        raise ValueError(f"invalid {field}: expected text")
    value = value.strip()
    if required and not value:
        raise ValueError(f"missing {field}")
    return value


def row_key(row):
    code = str(row.get("型号") or "").strip().upper()
    region = str(row.get("地区") or "").strip().upper()
    return code, "GL" if region == "GLO" else region, str(row.get("类型") or "").strip(), str(row.get("版本") or "").strip()


def known_cn_names(catalog, database):
    """Catalog labels take precedence; lookup never crosses brand/code pairs."""
    known = {}
    for row in list(catalog) + list(database):
        brand = row.get("品牌")
        if brand not in ("OPPO", "一加", "真我") or str(row.get("地区") or "CN").upper() != "CN":
            continue
        code, name = str(row.get("型号") or "").strip().upper(), str(row.get("机型") or "").strip()
        if code and name:
            known.setdefault((brand, code), name)
    return known


def _ota_values(value):
    if value is None or value == "":
        return []
    values = value if isinstance(value, list) else [value]
    result = []
    for ota in values:
        ota = _text(ota, "OTA identifier", required=True)
        # A display version (e.g. CODE_17.0.0.100(CN01)) is not a seed.
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 .-]*_[A-Za-z0-9._-]+_(?:\d{10}|\d{12}|\d{14})", ota):
            raise ValueError("invalid explicit OTA identifier")
        if ota not in result:
            result.append(ota)
    return result


def _seed_sort_key(ota):
    match = re.search(r"_(\d{10}|\d{12}|\d{14})$", ota)
    stamp = match[1] if match else ""
    # Legacy OnePlus timestamps use YYMMDDHHMM; modern ones use YYYYMMDDHHMM.
    if len(stamp) == 10:
        stamp = "20" + stamp
    return stamp.ljust(14, "0") if stamp else "", ota


def _sort_otas(values):
    return sorted(dict.fromkeys(values), key=_seed_sort_key, reverse=True)


def _security_patch(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value.strip()):
        return ""
    try:
        datetime.strptime(value.strip(), "%Y-%m-%d")
    except ValueError:
        return ""
    return value.strip()


def trusted_metadata_maps(cache, source_sha256, records):
    """Return OTA/patch maps verified against one source's exact references.

    The extractor owns status/provenance/official-URL/actual-OTA validation.
    References additionally bind its identities to the supplied catalog bytes,
    so stale caches, unrelated URLs and false candidates cannot enrich a row.
    Malformed entries are ignored; unsupported top-level cache schemas fail
    before any writes. No metadata version_name ever becomes a display version.
    """
    from extract_catalog_meta import trusted_ota_map

    if (not isinstance(cache, dict) or cache.get("schema_version") != 1
            or not isinstance(cache.get("entries"), dict)):
        raise ValueError("invalid metadata cache schema")
    if not isinstance(records, list):
        raise ValueError("local catalog must be a JSON list")
    ota_map, metadata_map = {}, {}
    for url, entry in cache["entries"].items():
        if (not isinstance(entry, dict) or entry.get("error")
                or entry.get("status") not in ("success", "reused")
                or not isinstance(entry.get("metadata"), dict)
                or not isinstance(entry.get("provenance"), dict)
                or not isinstance(entry["provenance"].get("kind"), str)
                or not isinstance(entry.get("identities"), list)
                or not isinstance(entry.get("references"), list)):
            continue
        referenced = []
        for reference in entry["references"]:
            if not isinstance(reference, dict) or reference.get("source_sha256") != source_sha256:
                continue
            index = reference.get("row")
            if type(index) is not int or not 1 <= index <= len(records):
                continue
            row = records[index - 1]
            if isinstance(row, dict) and row.get("url") == url and str(row.get("rom_type", "")).upper() == "OTA":
                referenced.append(row)
        identities = []
        for identity in entry["identities"]:
            if not isinstance(identity, dict):
                continue
            try:
                code = _text(identity.get("codename"), "codename", required=True).upper()
                region = normalize_region(identity.get("region"))
                package = _text(identity.get("type"), "type", required=True)
                version = _text(identity.get("version"), "version", required=True)
                md5 = _text(identity.get("md5"), "md5").lower()
            except ValueError:
                continue
            key = code, region, package, version
            if package != "卡刷包":
                continue
            for row in referenced:
                original = row_key({"型号": row.get("codename"), "地区": row.get("region"),
                                    "类型": "卡刷包", "版本": row.get("version")})
                if original == key and (not md5 or md5 == str(row.get("md5") or "").strip().lower()):
                    identities.append({"codename": code, "region": region, "type": package, "version": version})
                    break
        if not identities:
            continue
        verified = trusted_ota_map({"entries": {url: {**entry, "identities": identities}}})
        patch = _security_patch(entry["metadata"].get("security_patch"))
        for key, values in verified.items():
            ota_map[key] = _sort_otas([*ota_map.get(key, []), *values])
            if patch:
                metadata_map.setdefault(key, {"security_patch": patch})
    return ota_map, metadata_map


def normalize_catalog(data, known=None, *, source="local_catalogs", trusted_ota=None,
                      trusted_metadata=None, domestic_check=None, site_check=None):
    """Normalize a JSON list; report every skipped entry with a 1-based index.

    Only explicit ota_version/OTA版本 or trusted_ota values can create seeds.
    Neither version, URL, model name nor working_model_string is a seed source.
    working_model_string is retained and mapped to the runtime's 查询型号 field.
    trusted_metadata is an identity -> {security_patch: ISO date} map; it never
    supplies or rewrites the display version. Seed timestamps sort newest first.
    Known Chinese names are applied to explicit CN rows only. Contradictory CN
    rows are rejected with the shared domestic policy, never relabelled as GL.
    """
    if not isinstance(data, list):
        raise ValueError("local catalog must be a JSON list")
    if not re.fullmatch(r"[A-Za-z0-9_./-]+", source) or ":" in source or ".." in source or source.startswith("/"):
        raise ValueError("source must be a portable archive label")
    known, trusted_ota = known or {}, trusted_ota or {}
    trusted_metadata = trusted_metadata or {}
    if domestic_check is None or site_check is None:
        policy = load_site_policy()
        domestic_check = domestic_check or policy.is_domestic
        site_check = site_check or policy.is_site_visible
    rows, seeds, rejected = [], [], []
    for index, entry in enumerate(data, 1):
        try:
            if not isinstance(entry, dict):
                raise ValueError("entry must be an object")
            name = _text(entry.get("model"), "model", required=True)
            brand = brand_of(name)
            if not brand:
                raise ValueError("excluded or unsupported brand")
            code = _text(entry.get("codename"), "codename", required=True).upper()
            if not re.fullmatch(r"[A-Z0-9][A-Z0-9 ._-]*", code):
                raise ValueError("invalid codename")
            region = normalize_region(entry.get("region"))
            version = _text(entry.get("version"), "version", required=True)
            if _text(entry.get("rom_type"), "rom_type", required=True).upper() != "OTA":
                raise ValueError("unsupported rom_type (expected OTA)")
            link = _text(entry.get("url"), "url", required=True)
            if not valid_link(link):
                raise ValueError("url must use an official HTTPS download authority")
            md5 = _text(entry.get("md5"), "md5")
            if md5 and not re.fullmatch(r"[0-9a-fA-F]{32}", md5):
                raise ValueError("invalid md5")
            size = entry.get("size")
            if isinstance(size, (int, float)) and not isinstance(size, bool):
                if (isinstance(size, float) and not math.isfinite(size)) or size < 0:
                    raise ValueError("invalid size")
            else:
                size = _text(size, "size")
            working = _text(entry.get("working_model_string"), "working_model_string")
            query_model = _text(entry.get("查询型号"), "查询型号") or working
            row = {"品牌": brand, "机型": name, "型号": code, "地区": region,
                   "类型": "卡刷包", "版本": version, "OTA版本": "", "安全补丁": "",
                   "大小": size, "MD5": md5.lower(), "链接": link,
                   "来源": source, "目录来源": [source], "状态": "ok", "错误": ""}
            # Check the source name before a CN lookup can hide an overseas
            # qualifier. Retain special-variant labels used by site policy.
            if region == "CN" and (FOREIGN_LABEL.search(name) or not domestic_check(row)):
                raise ValueError("CN region conflicts with overseas model/version/name")
            if region == "CN":
                source_visible = site_check(row)
                row["机型"] = known.get((brand, code)) or name
                if not domestic_check(row):
                    raise ValueError("CN name lookup conflicts with domestic policy")
                if not source_visible and site_check(row):
                    row["机型"] += " / " + name
            if working:
                row["working_model_string"] = working
            if query_model:
                row["查询型号"] = query_model
            metadata = trusted_metadata.get(row_key(row), {})
            if isinstance(metadata, dict):
                row["安全补丁"] = _security_patch(metadata.get("security_patch"))
            otas = []
            for value in (entry.get("ota_version"), entry.get("OTA版本"), trusted_ota.get(row_key(row))):
                for ota in _ota_values(value):
                    if ota not in otas:
                        otas.append(ota)
            if otas:
                otas = _sort_otas(otas)
                row["OTA版本"] = otas[0]
                seed = {k: row[k] for k in ("品牌", "机型", "型号", "地区")}
                seed.update({k: row[k] for k in ("working_model_string", "查询型号") if row.get(k)})
                seeds.append({**seed, "OTA版本": otas})
            rows.append(row)
        except ValueError as exc:
            rejected.append({"index": index, "reason": str(exc)})
    return rows, seeds, rejected


def _present(value):
    return value is not None and value != "" and value != [] and value != {} and not (isinstance(value, str) and not value.strip())


def _link_rank(link):
    if not valid_link(link):
        return 0
    url = urlsplit(link)
    if url.path.rstrip("/").rsplit("/", 1)[-1].lower() == "downloadcheck":
        return 3
    if any(re.search(r"expire|signature|token|^sign$", key, re.I) for key, _ in parse_qsl(url.query)):
        return 1
    return 2


def _enrich(old, new, site_check=None):
    before = copy.deepcopy(old)
    for key, value in new.items():
        if _present(value) and not _present(old.get(key)):
            old[key] = copy.deepcopy(value)
    if _link_rank(new.get("链接")) > _link_rank(old.get("链接")):
        old["链接"] = new["链接"]
    if site_check and old.get("机型") and new.get("机型") and site_check(old) and not site_check(new):
        # Keep the original label while retaining a newly discovered variant
        # qualifier that the shared publication policy needs to see.
        old["机型"] += " / " + new["机型"]
    for scalar, plural in (("working_model_string", "working_model_strings"), (None, "目录来源")):
        values = []
        for row in (before, new):
            candidates = ([row[scalar]] if scalar and row.get(scalar) else []) + list(row.get(plural) or [])
            for value in candidates:
                if value not in values:
                    values.append(value)
        if values and (not scalar or len(values) > 1 or plural in old):
            old[plural] = values
    return old != before


def merge_catalog(existing, incoming, *, site_check=None):
    """Deduplicate by version identity, fill blanks and retain rich originals.

    Inputs are never mutated. Existing duplicates are consolidated as well.
    Conflicting nonempty metadata always keeps the first value, except that a
    validated downloadCheck URL outranks an expiring/static download URL.
    """
    site_check = site_check or load_site_policy().is_site_visible
    result, indexed = [], {}
    existing_keys, added_keys, enriched_keys = set(), set(), set()
    for is_incoming, rows in ((False, existing), (True, incoming)):
        for row in rows:
            key = row_key(row)
            if not is_incoming:
                existing_keys.add(key)
            if key not in indexed:
                copied = copy.deepcopy(row)
                indexed[key] = copied
                result.append(copied)
                if is_incoming:
                    added_keys.add(key)
            elif _enrich(indexed[key], row, site_check) and is_incoming and key in existing_keys:
                enriched_keys.add(key)
    return result, len(added_keys), len(enriched_keys)


def merge_seed_catalog(existing, incoming):
    """Keep regions distinct, preserve query models and sort OTA IDs newest first."""
    result, indexed = [], {}
    for rows in (existing, incoming):
        for row in rows:
            key = row_key(row)[:2]
            if key not in indexed:
                copied = copy.deepcopy(row)
                indexed[key] = copied
                result.append(copied)
                continue
            old = indexed[key]
            versions = list(old.get("OTA版本") or [])
            for ota in row.get("OTA版本") or []:
                if ota not in versions:
                    versions.append(ota)
            _enrich(old, row)
            old["OTA版本"] = versions
    for row in result:
        row["OTA版本"] = _sort_otas(row.get("OTA版本") or [])
    return result


def _load_document(path, key):
    if not path.exists():
        return {key: []}, []
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    rows = data.get(key) if isinstance(data, dict) else data
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError(f"invalid existing {path.name}: expected {key} list")
    return data, rows


def _replace_rows(document, key, rows, now):
    payload = copy.deepcopy(document) if isinstance(document, dict) else {}
    payload.update({key: rows, "生成时间": now})
    if key == "机型":
        payload["统计"] = {**payload.get("统计", {}), "机型数": len(rows),
                         "OTA版本总数": sum(len(row.get("OTA版本") or []) for row in rows)}
    return payload


def _atomic_write(path, raw):
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(handle, "wb") as output:
            output.write(raw)
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def _json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


def _manifest_sources(manifest):
    """Validate prior manifests and discard any nonportable provenance fields."""
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1 or not isinstance(manifest.get("sources"), list):
        raise ValueError("invalid local catalog manifest")
    sources = {}
    for item in manifest["sources"]:
        if not isinstance(item, dict) or not re.fullmatch(r"[a-f0-9]{64}", str(item.get("sha256", ""))):
            raise ValueError("invalid local catalog manifest checksum")
        digest = item["sha256"]
        counts = {key: item.get(key) for key in ("count", "accepted", "rejected")}
        if any(type(value) is not int or value < 0 for value in counts.values()) or counts["accepted"] + counts["rejected"] != counts["count"]:
            raise ValueError("invalid local catalog manifest counts")
        if item.get("file") != f"catalog-{digest}.json":
            raise ValueError("invalid local catalog manifest filename")
        sources[digest] = {"file": item["file"], "sha256": digest, **counts}
    return sources


def main(argv=None, *, base=BASE):
    """Return and print a path-free summary per scope. Default is read-only."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("paths", nargs="+", type=Path, help="local JSON list(s), in metadata preference order")
    parser.add_argument("--metadata", type=Path, help="optional extract_catalog_meta.py JSON cache; read only")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="write archives, databases and explicit OTA seeds")
    mode.add_argument("--dry-run", action="store_true", help="preview only (the default)")
    args = parser.parse_args(argv)
    base = Path(base)
    policy = load_site_policy(base)
    _, catalog = _load_document(base / "database/OPLUS机型目录_CN.json", "机型")
    databases = {scope: _load_document(base / path, "结果") for scope, path in DB_FILES.items()}
    seed_docs = {scope: _load_document(base / path, "机型") for scope, path in SEED_FILES.items()}
    known = known_cn_names(catalog, databases["CN"][1])
    cache = None
    metadata_keys, patch_keys = set(), set()
    if args.metadata is not None:
        cache = json.loads(args.metadata.read_text(encoding="utf-8-sig"))
    incoming, seed_rows, sources, rejected, archives = [], [], [], [], {}
    # Validate every input before permitting any output, including raw archives.
    for path in args.paths:
        raw = path.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        filename = f"catalog-{digest}.json"
        if filename in archives:
            continue
        try:
            data = json.loads(raw.decode("utf-8-sig"))
            label = "local_catalogs/" + filename
            trusted_ota, trusted_metadata = trusted_metadata_maps(cache, digest, data) if args.metadata is not None else ({}, {})
            metadata_keys.update(trusted_ota)
            patch_keys.update(trusted_metadata)
            rows, seeds, errors = normalize_catalog(data, known, source=label,
                trusted_ota=trusted_ota, trusted_metadata=trusted_metadata,
                domestic_check=policy.is_domestic, site_check=policy.is_site_visible)
        except (ValueError, UnicodeError) as exc:
            raise ValueError(f"invalid source {filename}: {exc}") from exc
        archives[filename] = raw
        incoming.extend(rows)
        seed_rows.extend(seeds)
        rejected.extend({"source": filename, **error} for error in errors)
        sources.append({"file": filename, "sha256": digest, "count": len(data),
                        "accepted": len(rows), "rejected": len(errors)})
    summary = {"dry_run": not args.apply, "sources": sources,
               "input_records": sum(source["count"] for source in sources),
               "accepted_records": len(incoming), "rejected_entries": rejected, "scopes": {}}
    if args.metadata is not None:
        summary["metadata"] = {"matched_versions": len(metadata_keys), "security_patch_versions": len(patch_keys)}
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    writes = {}
    for scope in DB_FILES:
        selected = [row for row in incoming if (row["地区"] == "CN") == (scope == "CN")]
        selected_seeds = [row for row in seed_rows if (row["地区"] == "CN") == (scope == "CN")]
        db_doc, old_rows = databases[scope]
        seed_doc, old_seeds = seed_docs[scope]
        rows, added, enriched = merge_catalog(old_rows, selected, site_check=policy.is_site_visible)
        seeds = merge_seed_catalog(old_seeds, selected_seeds)
        unique, _, _ = merge_catalog([], selected, site_check=policy.is_site_visible)
        summary["scopes"][scope] = {
            "source_records": len(selected), "unique_versions": len(unique),
            "added_versions": added, "enriched_versions": enriched, "total_versions": len(rows),
            "existing_duplicates_consolidated": len(old_rows) + added - len(rows),
            "model_regions": len({row_key(row)[:2] for row in unique}),
            "regions": dict(sorted(Counter(row["地区"] for row in unique).items())),
            "site_visible_versions": sum(bool(policy.is_site_visible(row)) for row in unique),
            "explicit_seed_devices": len(merge_seed_catalog([], selected_seeds)),
            "total_seed_devices": len(seeds),
        }
        # Empty source scopes must not rewrite unrelated databases or seeds.
        if selected and rows != old_rows:
            writes[base / DB_FILES[scope]] = _json_bytes(_replace_rows(db_doc, "结果", rows, now))
        if selected_seeds and seeds != old_seeds:
            writes[base / SEED_FILES[scope]] = _json_bytes(_replace_rows(seed_doc, "机型", seeds, now))
    if args.apply:
        archive_dir = base / ARCHIVE
        manifest_path = archive_dir / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {"schema_version": 1, "sources": []}
        previous = _manifest_sources(manifest)
        previous.update({source["sha256"]: source for source in sources})
        # Rebuild from whitelisted fields: never retain local paths in manifests.
        manifest = {"schema_version": 1, "sources": [
            {key: item[key] for key in ("file", "sha256", "count", "accepted", "rejected")}
            for _, item in sorted(previous.items())]}
        missing_archives = {}
        for filename, raw in archives.items():
            target = archive_dir / filename
            if target.exists():
                if target.read_bytes() != raw:
                    raise ValueError("content-addressed archive checksum mismatch")
            else:
                missing_archives[target] = raw
        for target, raw in missing_archives.items():
            _atomic_write(target, raw)
        _atomic_write(manifest_path, _json_bytes(manifest))
        for path, raw in writes.items():
            _atomic_write(path, raw)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


if __name__ == "__main__":
    main()
