// Exact money handling: amounts are converted to whole pence (integers)
// from their decimal text, never added as floating point.

/** Decimal string or number -> integer pence, rounded half away from zero. null if absent/invalid. */
export function toPence(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null;
  const s = typeof v === 'number' ? (Number.isFinite(v) ? v.toFixed(6) : '') : String(v).trim();
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const whole = Number(m[2] || '0');
  const frac = (m[3] ?? '').padEnd(3, '0');
  let pence = whole * 100 + Number(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) pence += 1;     // half away from zero (applied before the sign)
  return sign * pence;
}

/** Integer pence -> "12.34" / "-0.05" (exact, for numeric(12,2) columns). */
export function penceToString(p: number): string {
  const sign = p < 0 ? '-' : '';
  const a = Math.abs(p);
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

/** Europe/London calendar date (YYYY-MM-DD) of an instant. */
export function londonDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function iso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
