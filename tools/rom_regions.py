"""Public catalog policy shared by both database builders."""
import re
import json
from pathlib import Path

def model_key(model):
    return re.sub(r"^(?:ONEPLUS|ONE)\s+", "", str(model or "").strip().upper())


EXCLUDED_MODELS = frozenset(model_key(model) for model in json.loads(
    (Path(__file__).resolve().parents[1] / "config/site-model-policy.json").read_text(encoding="utf-8")
)["excludedModels"])


def is_domestic(row):
    region = str(row.get("地区") or "CN").strip().upper()
    if region not in ("CN", "CHINA", "国行"):
        return False
    text = " ".join(str(row.get(k) or "") for k in ("机型", "版本", "型号"))
    return not re.search(r"\bCPH\d+|\b(?:GLO|GLOBAL|EU|IN|RU)\b|\(EX\d+\)|国际版|海外版|印度版|欧洲版|北美版|North America", text, re.I)


def is_site_visible(row):
    """Archive all originals in Git, publish standard domestic devices only."""
    if model_key(row.get("型号")) in EXCLUDED_MODELS:
        return False
    name = str(row.get("机型") or "")
    excluded = re.search(
        r"卫星|卫通|satellite|手表|手环|\bwatch\b|\bband\b|运营商|移动版|联通版|电信版|"
        r"移动定制|联通定制|电信定制|电信合作版|China Mobile|China Unicom|China Telecom",
        name, re.I,
    )
    return is_domestic(row) and not excluded
