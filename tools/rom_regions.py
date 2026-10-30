"""Public catalog policy shared by both database builders."""
import re


def is_domestic(row):
    region = str(row.get("地区") or "CN").strip().upper()
    if region not in ("CN", "CHINA", "国行"):
        return False
    text = " ".join(str(row.get(k) or "") for k in ("机型", "版本", "型号"))
    return not re.search(r"\bCPH\d+|\b(?:GLO|GLOBAL|EU|IN|RU)\b|\(EX\d+\)", text, re.I)
