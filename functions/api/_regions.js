// Overseas firmware is archived in Git only, never exposed in the site catalog.
export function isDomestic(row) {
  const region = String(row['地区'] || 'CN').trim().toUpperCase();
  if (!['CN', 'CHINA', '国行'].includes(region)) return false;
  const text = ['机型', '版本', '型号'].map(k => row[k] || '').join(' ');
  return !/\bCPH\d+|\b(?:GLO|GLOBAL|EU|IN|RU)\b|\(EX\d+\)/i.test(text);
}
