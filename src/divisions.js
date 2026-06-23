// ════════════════════════════════════════════════════════════════════
// divisions.js — division rules, vest standards, age brackets, units, and
// the display-name profanity filter (Spec §8.1, §4.6, E16, E17).
// Pure functions; unit-tested.
// ════════════════════════════════════════════════════════════════════

export const KG_TO_LB = 2.2046226218;

export const VEST_RX_MEN_LB = 20;
export const VEST_RX_WOMEN_LB = 14;

export const AGE_BRACKETS = ['open', '35-39', '40-44', '45-49', '50-54', '55+'];

export function kgToLb(kg) { return kg * KG_TO_LB; }

// Normalise a vest-weight input to pounds (E16: kg accepted, stored as lb).
export function vestWeightToLb(value, unit = 'lb') {
  const v = Number(value);
  if (!isFinite(v)) return null;
  return unit === 'kg' ? v * KG_TO_LB : v;
}

// Effective vest standard: declared sex, or the explicitly-chosen standard
// when sex is "prefer not" (E17). Returns 'M' | 'F' | null.
export function effectiveVestStandard({ sex, vestStandard } = {}) {
  if (sex === 'M' || sex === 'F') return sex;
  if (vestStandard === 'M' || vestStandard === 'F') return vestStandard;
  return null;
}

export function vestRxThresholdLb(standard) {
  return standard === 'F' ? VEST_RX_WOMEN_LB : VEST_RX_MEN_LB;
}

// Primary division: 'rx' | 'light' | 'none' (Spec §8.1).
export function vestDivision({ vest, weightLb, sex, vestStandard } = {}) {
  if (!vest) return 'none';
  const standard = effectiveVestStandard({ sex, vestStandard });
  const threshold = vestRxThresholdLb(standard);
  return (weightLb != null && weightLb >= threshold) ? 'rx' : 'light';
}

// E17: a "prefer not" athlete must pick a vest standard to enter a vest
// division. Returns an error string or null.
export function validateVestDeclaration({ vest, sex, vestStandard } = {}) {
  if (!vest) return null;
  if (sex !== 'M' && sex !== 'F' && vestStandard !== 'M' && vestStandard !== 'F') {
    return 'Choose which vest standard (men’s 20 lb / women’s 14 lb) you’re lifting to.';
  }
  return null;
}

// ── Age brackets (frozen at submission from locked DOB) ───────────────
export function computeAge(birthdate, asOf = new Date()) {
  const b = new Date(birthdate);
  const a = new Date(asOf);
  if (isNaN(b.getTime()) || isNaN(a.getTime())) return null;
  let age = a.getFullYear() - b.getFullYear();
  const m = a.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && a.getDate() < b.getDate())) age -= 1;
  return age;
}

export function ageBracket(birthdate, asOf = new Date()) {
  const age = computeAge(birthdate, asOf);
  if (age == null || age < 0) return null;
  if (age < 35) return 'open';
  if (age <= 39) return '35-39';
  if (age <= 44) return '40-44';
  if (age <= 49) return '45-49';
  if (age <= 54) return '50-54';
  return '55+';
}

// 18+ age gate (Spec §9.1).
export function isAdult(birthdate, asOf = new Date()) {
  const age = computeAge(birthdate, asOf);
  return age != null && age >= 18;
}

// ── Units (display only; storage is metric) ───────────────────────────
export function formatDistance(meters, units = 'mi') {
  if (meters == null) return '--';
  if (units === 'km') return `${(meters / 1000).toFixed(2)} km`;
  return `${(meters / 1609.34).toFixed(2)} mi`;
}

export function formatPace(secondsPerMile, units = 'mi') {
  if (secondsPerMile == null) return '--';
  const perUnit = units === 'km' ? secondsPerMile / 1.609344 : secondsPerMile;
  const m = Math.floor(perUnit / 60);
  const s = Math.round(perUnit % 60);
  return `${m}:${String(s).padStart(2, '0')}/${units}`;
}

// ── Display-name profanity filter (Spec §8.6, wordlist on write) ──────
// MVP: normalise (lowercase + basic leetspeak) and substring-match a small
// wordlist. Known limitation: the "Scunthorpe problem" (substring false
// positives) — acceptable for an MVP filter; report → admin is the backstop.
const PROFANITY = [
  'fuck', 'shit', 'bitch', 'cunt', 'nigger', 'nigga', 'faggot', 'retard',
  'asshole', 'dick', 'pussy', 'whore', 'slut', 'rape', 'nazi',
];

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };

export function normalizeForProfanity(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[01345 7@$]/g, (c) => LEET[c] ?? c)
    .replace(/[^a-z]/g, '');
}

export function isProfane(name) {
  const n = normalizeForProfanity(name);
  return PROFANITY.some((w) => n.includes(w));
}

// Returns { ok, reason }. Uniqueness is NOT enforced (Spec §4.6).
export function validateDisplayName(name) {
  const trimmed = String(name || '').trim();
  if (trimmed.length < 2) return { ok: false, reason: 'Display name must be at least 2 characters.' };
  if (trimmed.length > 40) return { ok: false, reason: 'Display name must be 40 characters or fewer.' };
  if (isProfane(trimmed)) return { ok: false, reason: 'Please choose a different display name.' };
  return { ok: true, reason: null };
}
