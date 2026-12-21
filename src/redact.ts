// Removes secrets AND customer personal data from any text before it is
// logged, stored or thrown. Two layers: (1) the exact values this process
// has seen (keys, tokens, and the personal parts of every delivery
// address Amazon sent: name, company, address lines, full postcode,
// phone), (2) patterns that look like Amazon / database credentials or a
// full UK postcode even if we never saw the exact value (a full postcode
// is cut down to its district, e.g. "M14 5AB" -> "M14 [postcode removed]").

const PATTERNS: Array<[RegExp, string]> = [
  // Login with Amazon tokens: refresh tokens start "Atzr|", access tokens "Atza|"
  [/Atz[ar]\|[A-Za-z0-9\-_.~+/=|%]+/g, '[REDACTED]'],
  // LWA client secrets
  [/amzn1\.oa2-cs\.v1\.[A-Za-z0-9]+/g, '[REDACTED]'],
  // form / query / JSON style key=value or "key":"value"
  [/((?:client_secret|refresh_token|access_token|client_id|x-amz-access-token)["']?\s*[:=]\s*["']?)[^"'&\s,}]+/gi, '$1[REDACTED]'],
  // passwords inside connection strings
  [/(postgres(?:ql)?:\/\/[^:/\s@]+:)[^@\s]+@/gi, '$1[REDACTED]@'],
  // full UK postcodes (spec 04): keep only the district
  [/\b([A-Z]{1,2}[0-9][A-Z0-9]?) ?[0-9][A-Z]{2}\b/gi, '$1 [postcode removed]'],
];

/** Personal parts of a delivery address (everything except town, county and country), for the redactor. */
const PERSONAL_ADDRESS_KEYS = ['name', 'companyName', 'addressLine1', 'addressLine2', 'addressLine3', 'postalCode', 'phone'];
export function personalAddressValues(address: unknown): string[] {
  if (!address || typeof address !== 'object') return [];
  const a = address as Record<string, unknown>;
  return PERSONAL_ADDRESS_KEYS.map((k) => a[k]).filter((v): v is string => typeof v === 'string');
}

export class Redactor {
  private readonly secrets = new Set<string>();

  /** Remember values that must never appear in output. */
  add(...values: Array<string | null | undefined>): void {
    for (const v of values) {
      if (typeof v === 'string' && v.trim().length >= 4) {
        this.secrets.add(v);
        const t = v.trim();
        if (t !== v) this.secrets.add(t);
      }
    }
  }

  scrub(input: unknown): string {
    let text = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input);
    // longest first, so a secret containing another is fully removed
    const sorted = [...this.secrets].sort((a, b) => b.length - a.length);
    for (const s of sorted) {
      text = text.split(s).join('[REDACTED]');
    }
    for (const [re, rep] of PATTERNS) {
      text = text.replace(re, rep);
    }
    return text;
  }
}

/** One redactor for the whole process. */
export const redactor = new Redactor();

export type LogFn = (line: string) => void;

/** A logger that always scrubs. */
export function makeLogger(sink: LogFn = (l) => console.log(l)): LogFn {
  return (line: string) => sink(redactor.scrub(line));
}
