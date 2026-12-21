// Where an order went, at the coarsest useful level (spec 04 privacy rule).
//
// From Amazon's recipient.deliveryAddress the sync keeps ONLY:
//   * the town / city      (trimmed, capitalised, at most 60 characters)
//   * the postcode DISTRICT (the outward code: "M14 5AB" -> "M14"), UK only
//   * the country code     (two capital letters; "UK" -> "GB")
// The full postcode, names, address lines, phone and email are never read
// into anything that is stored, logged or thrown: shipTo() returns the
// three values above and nothing else, and the caller drops the address.
// The same district rule is in web/src/lib/geo.ts and in the database
// check of migration 0006.

/** "sw1a 1aa" -> "SW1A", "M1 1AE" -> "M1", "BT7 1NN" -> "BT7", "GIR 0AA" -> "GIR"; a bare district is accepted; anything else -> null. */
export function outwardCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s === '') return null;
  if (s === 'GIR0AA' || s === 'GIR') return 'GIR';
  const full = /^([A-Z]{1,2}[0-9][A-Z0-9]?)([0-9][A-Z]{2})$/.exec(s);
  if (full) return full[1]!;
  if (/^[A-Z]{1,2}[0-9][A-Z0-9]?$/.test(s)) return s;
  return null;
}

/** "  greater  MANCHESTER " -> "Greater Manchester", "STOKE-ON-TRENT" -> "Stoke-on-Trent". Digits or "@" (a postcode, house number or email in the wrong box) -> null. */
export function cleanCity(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.replace(/\s+/g, ' ').trim();
  if (s === '' || /[0-9@]/.test(s)) return null;
  const titled = s.toLowerCase()
    .replace(/(^|[\s\-.(])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase())
    // "Stoke-on-Trent", "Newcastle upon Tyne", "Bishop's Stortford"
    .replace(/(?<=[\s-])(On|Upon|Under|In|By|The|Le|De|Of|And)(?=[\s-])/g, (w) => w.toLowerCase());
  const cut = titled.slice(0, 60).trim();
  return cut === '' ? null : cut;
}

/** "gb" -> "GB", "UK" -> "GB"; anything that is not two letters -> null. */
export function cleanCountry(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim().toUpperCase();
  if (s === 'UK') return 'GB';
  return /^[A-Z]{2}$/.test(s) ? s : null;
}

export interface ShipTo { city: string | null; district: string | null; country: string | null }

/**
 * The only function that looks at a delivery address. Reads city,
 * postalCode and countryCode; returns town, district (UK only) and
 * country. The full postcode is reduced to its district here and goes
 * no further.
 */
export function shipTo(address: { city?: unknown; postalCode?: unknown; countryCode?: unknown } | null | undefined): ShipTo {
  if (!address || typeof address !== 'object') return { city: null, district: null, country: null };
  const country = cleanCountry(address.countryCode);
  return {
    city: cleanCity(address.city),
    district: country === 'GB' ? outwardCode(address.postalCode) : null,
    country,
  };
}
