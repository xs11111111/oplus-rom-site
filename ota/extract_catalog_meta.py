"""Resumable, Range-only OTA metadata cache for independent local catalogs.

Run: py -B ota/extract_catalog_meta.py first.json second.json --workers 8 --timeout 10
Only --cache is written. Sources, databases, seed files and queries are read-only.
Cache entries are keyed by the exact official HTTPS URL. Source SHA256s identify
inputs without storing machine paths. ``trusted_ota_map(cache)`` supplies the
(model code, region, package type, display version) -> actual OTA list mapping
accepted by import_local_catalogs.normalize_catalog(..., trusted_ota=...).
No model/version/URL-derived identifier is ever accepted as extracted metadata.
"""

import argparse
import hashlib
import json
import re
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from cloud_extract import extract_ota_meta


BASE = Path(__file__).resolve().parents[1]
SCHEMA_VERSION = 1
OFFICIAL_DOMAINS = (
    "allawntech.com", "allawnos.com", "allawnfs.com", "allawnofs.com",
    "coloros.com", "h2os.com", "realme.com", "realmemobile.com",
)
SECRET_KEYS = frozenset((
    "token", "access_token", "refresh_token", "authorization", "password",
    "passwd", "secret", "api_key", "apikey", "credential", "signature",
    "x-amz-credential", "x-amz-security-token", "x-amz-signature",
))
DOWNLOAD_SIGNATURE_KEYS = frozenset((
    "sign", "signature", "awsaccesskeyid", "x-amz-credential", "x-amz-security-token",
    "x-amz-signature", "x-oss-signature", "x-oss-access-key-id",
))
META_FIELDS = ("version_name", "security_patch", "ota_target_version", "persist_bluetooth_sar")
SUCCESS = frozenset(("success", "reused"))
PROVENANCE = frozenset(("cloud_range", "database_exact_url", "database_md5_identity"))


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def text(value):
    return value.strip() if isinstance(value, str) else ""


def official_url(value, *, allow_download_signature=False):
    """Validate authority boundaries; reject credentials, fragments and controls."""
    if not isinstance(value, str) or re.search(r"[\s\\\x00-\x1f\x7f]", value):
        return False
    try:
        parsed = urlsplit(value)
        host = (parsed.hostname or "").lower()
        labels = host.split(".")
        return bool(
            parsed.scheme.lower() == "https" and parsed.port in (None, 443)
            and parsed.username is None and parsed.password is None and not parsed.fragment
            and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", label) for label in labels)
            and any(host == domain or host.endswith("." + domain) for domain in OFFICIAL_DOMAINS)
            and not any(
                key.lower() in SECRET_KEYS.union(DOWNLOAD_SIGNATURE_KEYS)
                and not (allow_download_signature and key.lower() in DOWNLOAD_SIGNATURE_KEYS)
                for key, _ in parse_qsl(parsed.query))
        )
    except ValueError:
        return False


def official_redirect_url(value):
    # CN downloadCheck uses AWS-style Signature, overseas uses x-oss-signature.
    # These official, short-lived addresses are consumed only in memory; cache
    # identity always remains the original credential-free catalog URL.
    return official_url(value, allow_download_signature=True)


def region(value):
    value = text(value).upper()
    return "GL" if value == "GLO" else value


def identity(row):
    return {
        "codename": text(row.get("codename")).upper(),
        "region": region(row.get("region")),
        "type": "卡刷包",
        "version": text(row.get("version")),
        "md5": text(row.get("md5")).lower(),
    }


def md5_key(row):
    code, place = text(row.get("codename")).upper(), region(row.get("region"))
    version, md5 = text(row.get("version")), text(row.get("md5")).lower()
    if code and place and version and re.fullmatch(r"[a-f0-9]{32}", md5):
        return md5, code, place, version
    return None


def actual_ota(value):
    # Legacy OnePlus packages use a 10-digit timestamp; modern ones use 12/14.
    if not isinstance(value, str) or not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9 .-]*_[A-Za-z0-9._-]+_(?:\d{10}|\d{12}|\d{14})", value):
        return False
    timestamp = value.rsplit("_", 1)[-1]
    # Query candidates deliberately use these sentinel timestamps. A plausible
    # identifier shape or claimed provenance can never make them real metadata.
    return bool(timestamp.strip("0")) and not timestamp.startswith(("197001010000", "100001010000"))


def collect_sources(paths):
    by_url, rejected, sources, raw_records = {}, {}, [], set()
    for path in paths:
        raw = Path(path).read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        rows = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(rows, list):
            raise ValueError("Catalog must contain a JSON list")
        sources.append({"sha256": digest, "rows": len(rows)})
        for index, row in enumerate(rows, 1):
            canonical = json.dumps(row, sort_keys=True, ensure_ascii=False)
            raw_records.add(hashlib.sha256(canonical.encode()).hexdigest())
            url = row.get("url") if isinstance(row, dict) else None
            if not official_url(url):
                fingerprint = hashlib.sha256(canonical.encode()).hexdigest()
                rejected.setdefault(fingerprint, {"status": "invalid_url", "error": {
                    "code": "invalid_url", "message": "Expected an official HTTPS URL without credentials"},
                    "references": []})["references"].append({"source_sha256": digest, "row": index})
                continue
            item = by_url.setdefault(url, {"identities": [], "references": []})
            key = identity(row)
            if key not in item["identities"]:
                item["identities"].append(key)
            item["references"].append({"source_sha256": digest, "row": index})
    return {"sources": sources, "urls": by_url, "rejected": rejected,
            "input_counts": {"source_rows": sum(s["rows"] for s in sources),
                             "unique_records": len(raw_records), "official_urls": len(by_url),
                             "invalid_records": len(rejected)}}


def verified_database_row(row):
    if row.get("状态") != "ok" or not actual_ota(row.get("OTA版本")):
        return False
    source = text(row.get("来源")) + " " + text(row.get("补充来源"))
    if re.search(r"generated|synthetic|placeholder|推测|猜测|构造", source, re.I):
        return False
    return any(marker in source for marker in (
        "metadata/payload_properties", "build.prop/version_info", "云提取", "OTA查询",
        "OTA每日查询", "官方响应", "roms.danielspringer.at/api/ota.php", "chlink2025/oplusrom"))


def database_indexes(databases):
    by_url, by_md5 = {}, {}
    for label, rows in databases:
        for row in rows:
            if not isinstance(row, dict) or not verified_database_row(row):
                continue
            metadata = {
                "version_name": text(row.get("版本")),
                "security_patch": text(row.get("安全补丁")),
                "ota_target_version": text(row.get("OTA版本")),
                "persist_bluetooth_sar": text(row.get("persist.bluetooth.support.sar")),
            }
            candidate = {"metadata": metadata, "database": label}
            url = row.get("链接")
            if official_url(url):
                by_url.setdefault(url, []).append(candidate)
            key = md5_key({"codename": row.get("型号"), "region": row.get("地区"),
                           "version": row.get("版本"), "md5": row.get("MD5")})
            if key:
                by_md5.setdefault(key, []).append(candidate)
    return by_url, by_md5


def consensus(candidates):
    if not candidates or len({c["metadata"]["ota_target_version"] for c in candidates}) != 1:
        return None
    # Prefer the candidate carrying the most verified optional metadata.
    return max(candidates, key=lambda c: sum(bool(v) for v in c["metadata"].values()))


def reusable_metadata(url, spec, indexes):
    by_url, by_md5 = indexes
    candidate = consensus(by_url.get(url, []))
    kind = "database_exact_url"
    if not candidate:
        candidates = []
        for key in spec["identities"]:
            matched = by_md5.get(md5_key(key), [])
            candidates.extend(matched)
        candidate = consensus(candidates)
        kind = "database_md5_identity"
    if not candidate:
        return None
    return {"status": "reused", "metadata": dict(candidate["metadata"]),
            "provenance": {"kind": kind, "database": candidate["database"], "field": "OTA版本"},
            "attempts": 0, "retryable": False, "error": None, "updated_at": now()}


def failure(code, message, retryable=False, metadata=None):
    return {"status": "failed", "metadata": metadata or {k: "" for k in META_FIELDS},
            "provenance": {"kind": "cloud_range"}, "retryable": retryable,
            "error": {"code": code, "message": message}, "updated_at": now()}


def extract_one(url, timeout, extract=extract_ota_meta):
    if not official_url(url):
        return failure("invalid_url", "Expected an official HTTPS catalog URL")
    try:
        result = extract(url, timeout=timeout, url_validator=official_redirect_url)
    except Exception as exc:
        # Never persist exception text (may contain URLs, proxy credentials or paths).
        return failure("extract_exception", "Metadata extraction raised " + type(exc).__name__, True)
    metadata = {key: text(result.get(key)) for key in META_FIELDS}
    if result.get("status") == "ok" and actual_ota(metadata["ota_target_version"]):
        return {"status": "success", "metadata": metadata, "error": None, "retryable": False,
                "provenance": {"kind": "cloud_range", "field": result.get("ota_field") or "package_metadata"},
                "updated_at": now()}
    error = text(result.get("error"))
    http = re.search(r"HTTP\s+(\d{3})", error, re.I)
    if http:
        code = int(http.group(1))
        return failure(f"http_{code}", f"Official server returned HTTP {code}",
                       code in (408, 429, 500, 502, 503, 504), metadata)
    if re.search(r"timeout|timed out|超时", error, re.I):
        return failure("timeout", "HTTP metadata request timed out", True, metadata)
    if re.search(r"getaddrinfo|域名解析|name resolution", error, re.I):
        return failure("dns", "Official download host could not be resolved", True, metadata)
    if "Unapproved" in error:
        return failure("unapproved_redirect", "Redirect did not pass official HTTPS validation", False, metadata)
    if re.search(r"Range|分段|budget", error, re.I):
        return failure("range_error", "Server could not provide bounded metadata ranges", False, metadata)
    if result.get("status") in ("ok", "无字段"):
        return failure("missing_ota", "Package has no explicit valid OTA identifier", False, metadata)
    if re.search(r"ZIP|zip|中央目录", error):
        return failure("invalid_zip", "Official URL did not provide a readable ZIP directory", False, metadata)
    return failure("metadata_read_failed", "Package metadata could not be read", True, metadata)


def trusted_ota_map(cache):
    """Only explicit verified values; never use display versions or candidates."""
    result = {}
    for url, entry in cache.get("entries", {}).items():
        ota = entry.get("metadata", {}).get("ota_target_version")
        if (not official_url(url) or entry.get("status") not in SUCCESS or not actual_ota(ota)
                or entry.get("provenance", {}).get("kind") not in PROVENANCE):
            continue
        for item in entry.get("identities", []):
            key = (item["codename"], item["region"], item["type"], item["version"])
            values = result.setdefault(key, [])
            if ota not in values:
                values.append(ota)
    return result


def refresh_report(cache):
    entries = cache["entries"]
    status = Counter(entry["status"] for entry in entries.values())
    cache["counts"] = {key: status[key] for key in ("pending", "success", "reused", "failed")}
    cache["counts"].update(
        invalid_records=len(cache["rejected"]), completed=len(entries) - status["pending"],
        total_urls=len(entries), with_ota=sum(e["status"] in SUCCESS for e in entries.values()),
        attempts=sum(e.get("attempts", 0) for e in entries.values()))
    cache["failures_by_code"] = dict(sorted(Counter(
        entry["error"]["code"] for entry in entries.values() if entry.get("error")).items()))
    cache["complete"] = status["pending"] == 0 and not any(
        entry["status"] == "failed" and entry.get("retryable")
        and entry.get("attempts", 0) < cache["settings"]["max_attempts"] for entry in entries.values())
    cache["source_reports"] = []
    for source in cache["sources"]:
        source_entries = [entry for entry in entries.values() if any(
            ref["source_sha256"] == source["sha256"] for ref in entry["references"])]
        counts = Counter(entry["status"] for entry in source_entries)
        cache["source_reports"].append({**source, "unique_urls": len(source_entries),
            "counts": {key: counts[key] for key in ("pending", "success", "reused", "failed")}})
    cache["updated_at"] = now()


def save_cache(path, cache):
    refresh_report(cache)
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    try:
        temporary.write_text(json.dumps(cache, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def run(catalog, databases, cache_path, *, workers=8, timeout=10, progress_every=25,
        max_attempts=2, retry_failed=False, extract=extract_ota_meta, log=print):
    if workers < 1 or timeout <= 0 or progress_every < 1 or max_attempts not in (1, 2, 3):
        raise ValueError("Invalid extraction settings")
    previous = {}
    if Path(cache_path).exists():
        previous = json.loads(Path(cache_path).read_text(encoding="utf-8"))
        if previous.get("schema_version") != SCHEMA_VERSION:
            raise ValueError("Unsupported metadata cache schema")
    cache = {"schema_version": SCHEMA_VERSION, "sources": catalog["sources"],
             "input_counts": catalog["input_counts"], "rejected": catalog["rejected"],
             "settings": {"workers": workers, "request_timeout_seconds": timeout,
                          "max_attempts": max_attempts}, "entries": {}}
    indexes = database_indexes(databases)
    for url, spec in catalog["urls"].items():
        entry = previous.get("entries", {}).get(url, {})
        valid = (entry.get("status") in SUCCESS and actual_ota(entry.get("metadata", {}).get("ota_target_version"))
                 and entry.get("provenance", {}).get("kind") in PROVENANCE)
        if not valid:
            reused = reusable_metadata(url, spec, indexes)
            if reused:
                reused["attempts"] = entry.get("attempts", 0)
                entry = reused
            elif entry.get("status") != "failed":
                entry = {"status": "pending", "attempts": entry.get("attempts", 0)}
        if retry_failed and entry.get("status") == "failed" and entry.get("attempts", 0) < max_attempts:
            entry = {**entry, "retryable": True}
        # Reconstruct rather than retaining unknown cache fields or machine paths.
        clean = {key: entry[key] for key in ("status", "metadata", "provenance", "attempts",
                                            "retryable", "error", "updated_at") if key in entry}
        clean.update(spec)
        cache["entries"][url] = clean
    save_cache(cache_path, cache)

    def progress(phase):
        if log:
            log(json.dumps({"phase": phase, **cache["counts"],
                            "failures_by_code": cache["failures_by_code"]}, ensure_ascii=False), flush=True)

    progress("resume")
    try:
        for attempt in range(1, max_attempts + 1):
            todo = [url for url, entry in cache["entries"].items()
                    if entry["status"] == "pending" or (
                        entry["status"] == "failed" and entry.get("retryable")
                        and entry.get("attempts", 0) < attempt)]
            if not todo:
                continue
            with ThreadPoolExecutor(max_workers=workers) as executor:
                futures = {executor.submit(extract_one, url, timeout, extract): url for url in todo}
                for completed, future in enumerate(as_completed(futures), 1):
                    url = futures[future]
                    entry = cache["entries"][url]
                    result = future.result()
                    result["attempts"] = entry.get("attempts", 0) + 1
                    entry.update(result)
                    # Persist each completed URL; progress every 25 (configurable).
                    save_cache(cache_path, cache)
                    if completed % progress_every == 0 or completed == len(todo):
                        progress(f"attempt_{attempt}")
    finally:
        save_cache(cache_path, cache)
    progress("complete")
    return cache


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", nargs="+", type=Path)
    parser.add_argument("--cache", type=Path, default=BASE / "ota/catalog_metadata.json")
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--timeout", type=float, default=10)
    parser.add_argument("--progress-every", type=int, default=25)
    parser.add_argument("--max-attempts", type=int, choices=(1, 2, 3), default=2)
    parser.add_argument("--retry-failed", action="store_true",
                        help="Retry terminal failures within the existing max-attempts budget")
    args = parser.parse_args(argv)
    databases = []
    for scope, label in (("CN", "CN"), ("海外", "overseas")):
        path = BASE / f"database/OPLUS全部版本信息_{scope}_标准格式.json"
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            databases.append((label, data.get("结果", []) if isinstance(data, dict) else data))
    run(collect_sources(args.sources), databases, args.cache, workers=args.workers,
        timeout=args.timeout, progress_every=args.progress_every, max_attempts=args.max_attempts,
        retry_failed=args.retry_failed)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
