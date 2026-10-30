// Overseas firmware is archived in Git only, never exposed in the site catalog.
export function isDomestic(row) {
  const region = String(row['地区'] || 'CN').trim().toUpperCase();
  if (!['CN', 'CHINA', '国行'].includes(region)) return false;
  const text = ['机型', '版本', '型号'].map(k => row[k] || '').join(' ');
  return !/\bCPH\d+|\b(?:GLO|GLOBAL|EU|IN|RU)\b|\(EX\d+\)|国际版|海外版|印度版|欧洲版|北美版|North America/i.test(text);
}

export function isSiteVisible(row) {
  const name = String(row['机型'] || '');
  return isDomestic(row) && !/卫星|卫通|satellite|手表|\bwatch\b|运营商|移动版|联通版|电信版|移动定制|联通定制|电信定制|电信合作版|China Mobile|China Unicom|China Telecom/i.test(name);
}
