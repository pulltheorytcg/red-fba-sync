// Minimal, READ-ONLY Selling Partner API client.
//
// * Login with Amazon (LWA) token exchange: a POST to
//   https://api.amazon.com/auth/o2/token (refresh_token grant).
// * Two SP-API POSTs, both read-only: Product Pricing getCompetitiveSummary
//   (who has the Buy Box) and Reports API createReport, only for the two
//   report types in ALLOWED_REPORT_TYPES. It asks Amazon to prepare a
//   read-only report and changes nothing on the account (see API_NOTES).
// * SP-API calls are plain HTTPS GETs with the x-amz-access-token header
//   (no AWS Signature v4: Amazon's "Connecting to the SP-API" guide shows
//   requests with "a URI and headers but no signing information").
// * Only the GET operations in ALLOWED_GET_PATHS can be called. Anything
//   else (any write, any other path) is refused before a request is made.
// * 429 (throttled) and 5xx responses are retried with backoff.
// * Error messages never contain keys or tokens.

import type { CompetitiveSummaryResponse, HttpRequest, HttpResponse, HttpTransport, LwaTokenResponse } from './types.ts';
import { redactor } from '../redact.ts';

export const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';

export const SPAPI_HOSTS: Record<string, string> = {
  eu: 'https://sellingpartnerapi-eu.amazon.com',   // Europe, includes the UK
  na: 'https://sellingpartnerapi-na.amazon.com',
  fe: 'https://sellingpartnerapi-fe.amazon.com',
};

/** The only SP-API operations this sync is allowed to call (all GET, all read-only). */
export const ALLOWED_GET_PATHS: ReadonlyArray<RegExp> = [
  /^\/orders\/2026-01-01\/orders$/,          // Orders API v2026-01-01 searchOrders
  /^\/fba\/inventory\/v1\/summaries$/,       // FBA Inventory API v1 getInventorySummaries
  /^\/finances\/2024-06-19\/transactions$/,  // Finances API v2024-06-19 listTransactions
  /^\/finances\/v0\/financialEventGroups$/,  // Finances API v0 listFinancialEventGroups (payouts)
  /^\/reports\/2021-06-30\/reports\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,    // Reports API getReport (status of a report WE asked for)
  /^\/reports\/2021-06-30\/documents\/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/,  // Reports API getReportDocument (where to download it)
];

/**
 * Reports API createReport is a POST. It asks
 * Amazon to PREPARE a read-only report; it changes no listing, price,
 * stock, order or setting on the account. Only these two report types may
 * be requested (both "can only be requested, not scheduled" per Amazon):
 */
export const CREATE_REPORT_PATH = '/reports/2021-06-30/reports';
export const ALLOWED_REPORT_TYPES: ReadonlyArray<string> = [
  'GET_V2_SELLER_PERFORMANCE_REPORT',   // Account Health (role: Selling Partner Insights)
  'GET_SELLER_FEEDBACK_DATA',           // negative / neutral feedback (roles: Selling Partner Insights, Amazon Fulfillment)
];

/**
 * Product Pricing API getCompetitiveSummary: a POST because it carries a list
 * of products to look up. It only reads; prices are never sent.
 */
export const COMPETITIVE_SUMMARY_PATH = '/batches/products/pricing/2022-05-01/items/competitiveSummary';
const COMPETITIVE_SUMMARY_URI = '/products/pricing/2022-05-01/items/competitiveSummary';

/** Is this exact request body an allowed getCompetitiveSummary? (1-20 products, the featured offer only, nothing else) */
export function isAllowedCompetitiveSummaryBody(body: string | undefined): boolean {
  if (!body) return false;
  try {
    const j = JSON.parse(body) as { requests?: Array<Record<string, unknown>> };
    return Object.keys(j).join() === 'requests' && Array.isArray(j.requests) && j.requests.length >= 1 && j.requests.length <= 20
      && j.requests.every((r) => Object.keys(r).sort().join() === 'asin,includedData,marketplaceId,method,uri'
        && typeof r.asin === 'string' && /^[A-Z0-9]{10}$/.test(r.asin) && typeof r.marketplaceId === 'string'
        && r.method === 'GET' && r.uri === COMPETITIVE_SUMMARY_URI
        && Array.isArray(r.includedData) && r.includedData.join() === 'featuredBuyingOptions');
  } catch {
    return false;
  }
}

/** Report documents are downloaded from Amazon's presigned URL: https on an amazonaws.com host only (UNVERIFIED host, see API_NOTES). */
export function isAllowedDocumentUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /(^|\.)amazonaws\.com$/i.test(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Is this exact request body an allowed createReport? (reportType on the list, nothing but the documented fields) */
export function isAllowedCreateReportBody(body: string | undefined): boolean {
  if (!body) return false;
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const keys = Object.keys(j);
    const known = ['reportType', 'marketplaceIds', 'dataStartTime', 'dataEndTime'];
    return typeof j.reportType === 'string' && ALLOWED_REPORT_TYPES.includes(j.reportType)
      && Array.isArray(j.marketplaceIds) && keys.every((k) => known.includes(k));
  } catch {
    return false;
  }
}

const USER_AGENT = 'fba-tracker-sync/0.1 (Language=TypeScript; Platform=Node.js)';

export class AuthError extends Error {
  constructor(message: string) { super(message); this.name = 'AuthError'; }
}

export class SpApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'SpApiError'; }
}

export interface Credentials { clientId: string; clientSecret: string; refreshToken: string }

export interface ClientOptions {
  transport: HttpTransport;
  credentials: Credentials;
  region: string;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  log?: (line: string) => void;
  maxThrottleRetries?: number;
  maxServerErrorRetries?: number;
}

export type QueryValue = string | number | boolean | string[] | undefined;

/** Pick a safe, short error code out of an Amazon error body (never the free text). */
function safeErrorCode(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: unknown; errors?: Array<{ code?: unknown }> };
    const code = typeof j.error === 'string' ? j.error : j.errors?.[0]?.code;
    if (typeof code === 'string' && /^[A-Za-z_]{1,40}$/.test(code)) return code;
  } catch { /* not JSON */ }
  return '';
}

/** Delay before retry number `attempt` (0-based). Honours x-amzn-RateLimit-Limit (requests/second). */
export function backoffMs(attempt: number, rateLimitHeader?: string): number {
  const exp = 1000 * 2 ** attempt;                 // 1s, 2s, 4s, 8s ...
  const rate = rateLimitHeader ? Number(rateLimitHeader) : NaN;
  const perRequest = Number.isFinite(rate) && rate > 0 ? Math.ceil(1000 / rate) : 0;
  return Math.min(300_000, Math.max(exp, perRequest));
}

export function buildUrl(base: string, path: string, query: Record<string, QueryValue>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    params.set(k, Array.isArray(v) ? v.join(',') : String(v));   // SP-API arrays are comma separated
  }
  const qs = params.toString();
  return `${base}${path}${qs ? `?${qs}` : ''}`;
}

export class SpApiClient {
  private readonly transport: HttpTransport;
  private readonly creds: Credentials;
  private readonly host: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nowMs: () => number;
  private readonly log: (line: string) => void;
  private readonly maxThrottle: number;
  private readonly maxServer: number;
  private token?: { value: string; expiresAt: number };

  constructor(opts: ClientOptions) {
    const host = SPAPI_HOSTS[opts.region];
    if (!host) throw new Error(`Unknown SP-API region "${opts.region}"`);
    this.transport = opts.transport;
    this.creds = opts.credentials;
    this.host = host;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.log = opts.log ?? (() => {});
    this.maxThrottle = opts.maxThrottleRetries ?? 6;
    this.maxServer = opts.maxServerErrorRetries ?? 3;
    redactor.add(this.creds.clientId, this.creds.clientSecret, this.creds.refreshToken);
  }

  /** Login with Amazon: exchange the refresh token for a short-lived access token. */
  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > this.nowMs()) return this.token.value;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.creds.refreshToken,
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
    }).toString();
    const req: HttpRequest = {
      method: 'POST',
      url: LWA_TOKEN_URL,
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'user-agent': USER_AGENT },
      body,
    };
    let res: HttpResponse | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.transport.request(req);
      } catch (e) {
        throw new AuthError(`Amazon login (token exchange) failed: could not reach Amazon (${redactor.scrub(e instanceof Error ? e.name : 'network error')}).`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < this.maxServer) {
        const wait = backoffMs(attempt);
        this.log(`Amazon login returned HTTP ${res.status}; retrying in ${Math.round(wait / 1000)}s`);
        await this.sleep(wait);
        continue;
      }
      break;
    }
    if (res.status !== 200) {
      const code = safeErrorCode(res.body);
      throw new AuthError(
        `Amazon login (token exchange) failed: HTTP ${res.status}${code ? ` (${code})` : ''}. ` +
        'The stored keys were refused; reconnect this account with fresh keys.');
    }
    let parsed: LwaTokenResponse;
    try {
      parsed = JSON.parse(res.body) as LwaTokenResponse;
    } catch {
      throw new AuthError('Amazon login (token exchange) failed: the reply was not valid JSON.');
    }
    if (!parsed.access_token) throw new AuthError('Amazon login (token exchange) failed: no access token in the reply.');
    redactor.add(parsed.access_token, parsed.refresh_token);
    this.token = { value: parsed.access_token, expiresAt: this.nowMs() + (Number(parsed.expires_in) || 3600) * 1000 };
    return this.token.value;
  }

  /** A read-only SP-API GET. Refuses any path not in ALLOWED_GET_PATHS. */
  async get<T>(path: string, query: Record<string, QueryValue>): Promise<T> {
    if (!ALLOWED_GET_PATHS.some((re) => re.test(path))) {
      throw new Error(`Refusing to call ${path}: not one of the read-only operations this sync allows.`);
    }
    const url = buildUrl(this.host, path, query);
    let throttled = 0;
    let serverErrors = 0;
    let reauthed = false;
    for (;;) {
      const token = await this.accessToken();
      let res: HttpResponse;
      try {
        res = await this.transport.request({
          method: 'GET',
          url,
          headers: { 'x-amz-access-token': token, accept: 'application/json', 'user-agent': USER_AGENT },
        });
      } catch (e) {
        if (serverErrors < this.maxServer) {
          await this.sleep(backoffMs(serverErrors++));
          continue;
        }
        throw new SpApiError(`Could not reach Amazon for ${path} (${redactor.scrub(e instanceof Error ? e.name : 'network error')}).`, 0);
      }
      if (res.status === 200) {
        try {
          return JSON.parse(res.body) as T;
        } catch {
          throw new SpApiError(`Amazon ${path} returned a reply that is not valid JSON.`, 200);
        }
      }
      if (res.status === 429 && throttled < this.maxThrottle) {
        const wait = backoffMs(throttled++, res.headers['x-amzn-ratelimit-limit']);
        this.log(`Amazon throttled ${path} (HTTP 429); waiting ${Math.round(wait / 1000)}s then retrying`);
        await this.sleep(wait);
        continue;
      }
      if (res.status >= 500 && serverErrors < this.maxServer) {
        const wait = backoffMs(serverErrors++);
        this.log(`Amazon ${path} returned HTTP ${res.status}; retrying in ${Math.round(wait / 1000)}s`);
        await this.sleep(wait);
        continue;
      }
      if ((res.status === 401 || res.status === 403) && !reauthed && safeErrorCode(res.body) === 'Unauthorized') {
        // access token may have expired early: get a fresh one once
        this.token = undefined;
        reauthed = true;
        continue;
      }
      const code = safeErrorCode(res.body);
      throw new SpApiError(`Amazon ${path} returned HTTP ${res.status}${code ? ` (${code})` : ''}.`, res.status);
    }
  }

  /**
   * Reports API createReport. Refuses any report type
   * not in ALLOWED_REPORT_TYPES before a request is made. Returns reportId.
   */
  async createReport(reportType: string, marketplaceIds: string[], dataStartTime?: string, dataEndTime?: string): Promise<string> {
    const spec: Record<string, unknown> = { reportType, marketplaceIds };
    if (dataStartTime) spec.dataStartTime = dataStartTime;
    if (dataEndTime) spec.dataEndTime = dataEndTime;
    const body = JSON.stringify(spec);
    if (!isAllowedCreateReportBody(body)) {
      throw new Error(`Refusing to request report "${reportType}": not one of the read-only reports this sync allows.`);
    }
    const res = await this.send(CREATE_REPORT_PATH, () => ({
      method: 'POST', url: `${this.host}${CREATE_REPORT_PATH}`, body,
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
    }), [200, 202]);
    let parsed: { reportId?: unknown };
    try { parsed = JSON.parse(res.body) as { reportId?: unknown }; } catch { parsed = {}; }
    if (typeof parsed.reportId !== 'string' || !parsed.reportId) {
      throw new SpApiError('Amazon accepted the report request but returned no report id.', res.status);
    }
    return parsed.reportId;
  }

  /** Who has the Buy Box on up to 20 products (Product Pricing API getCompetitiveSummary). Reads only. */
  async competitiveSummary(asins: string[], marketplaceId: string): Promise<CompetitiveSummaryResponse[]> {
    const body = JSON.stringify({
      requests: asins.map((asin) => ({ asin, marketplaceId, includedData: ['featuredBuyingOptions'], method: 'GET', uri: COMPETITIVE_SUMMARY_URI })),
    });
    if (!isAllowedCompetitiveSummaryBody(body)) throw new Error('Refusing this Buy Box request: it must be 1 to 20 valid ASINs.');
    const res = await this.send(COMPETITIVE_SUMMARY_PATH, () => ({
      method: 'POST', url: `${this.host}${COMPETITIVE_SUMMARY_PATH}`, body,
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
    }), [200]);
    let parsed: { responses?: unknown };
    try { parsed = JSON.parse(res.body) as { responses?: unknown }; } catch { parsed = {}; }
    if (!Array.isArray(parsed.responses)) throw new SpApiError('Amazon answered the Buy Box check without any results.', res.status);
    return parsed.responses as CompetitiveSummaryResponse[];
  }

  /** Download a report document from Amazon's presigned URL (no access token is sent). Raw bytes. */
  async downloadDocument(url: string): Promise<Uint8Array> {
    if (!isAllowedDocumentUrl(url)) {
      throw new Error('Refusing to download the report: the address Amazon gave is not an https amazonaws.com address.');
    }
    let res: HttpResponse;
    try {
      res = await this.transport.request({ method: 'GET', url, binary: true, headers: { 'user-agent': USER_AGENT } });
    } catch (e) {
      throw new SpApiError(`Could not download the report from Amazon (${redactor.scrub(e instanceof Error ? e.name : 'network error')}).`, 0);
    }
    if (res.status !== 200) throw new SpApiError(`Downloading the report from Amazon returned HTTP ${res.status}.`, res.status);
    return res.bytes ?? new TextEncoder().encode(res.body);
  }

  /** One SP-API call with the same retry rules as get(). */
  private async send(path: string, build: () => Omit<HttpRequest, 'headers'> & { headers: Record<string, string> },
                     okStatuses: number[]): Promise<HttpResponse> {
    let throttled = 0;
    let serverErrors = 0;
    let reauthed = false;
    for (;;) {
      const token = await this.accessToken();
      const req = build();
      let res: HttpResponse;
      try {
        res = await this.transport.request({ ...req, headers: { ...req.headers, 'x-amz-access-token': token } });
      } catch (e) {
        if (serverErrors < this.maxServer) { await this.sleep(backoffMs(serverErrors++)); continue; }
        throw new SpApiError(`Could not reach Amazon for ${path} (${redactor.scrub(e instanceof Error ? e.name : 'network error')}).`, 0);
      }
      if (okStatuses.includes(res.status)) return res;
      if (res.status === 429 && throttled < this.maxThrottle) {
        const wait = backoffMs(throttled++, res.headers['x-amzn-ratelimit-limit']);
        this.log(`Amazon throttled ${path} (HTTP 429); waiting ${Math.round(wait / 1000)}s then retrying`);
        await this.sleep(wait);
        continue;
      }
      if (res.status >= 500 && serverErrors < this.maxServer) {
        await this.sleep(backoffMs(serverErrors++));
        continue;
      }
      if ((res.status === 401 || res.status === 403) && !reauthed && safeErrorCode(res.body) === 'Unauthorized') {
        this.token = undefined;
        reauthed = true;
        continue;
      }
      const code = safeErrorCode(res.body);
      throw new SpApiError(`Amazon ${path} returned HTTP ${res.status}${code ? ` (${code})` : ''}.`, res.status);
    }
  }

  /**
   * Follow Amazon's pagination: calls `path` with `query`, then again with
   * the next-page token in `tokenParam` until no token comes back.
   */
  async *pages<T>(
    path: string,
    query: Record<string, QueryValue>,
    tokenParam: string,
    nextToken: (page: T) => string | undefined,
    maxPages = 10_000,
  ): AsyncGenerator<T> {
    let token: string | undefined;
    for (let n = 0; n < maxPages; n++) {
      const page: T = await this.get<T>(path, token ? { ...query, [tokenParam]: token } : query);
      yield page;
      token = nextToken(page);
      if (!token) return;
    }
    throw new SpApiError(`Stopped after ${maxPages} pages of ${path}; something is wrong with pagination.`, 0);
  }
}

/** Real network transport (built-in fetch). */
export class FetchTransport implements HttpTransport {
  constructor(private readonly timeoutMs = 60_000) {}

  async request(req: HttpRequest): Promise<HttpResponse> {
    const isCreateReport = req.method === 'POST'
      && Object.values(SPAPI_HOSTS).some((h) => req.url === `${h}${CREATE_REPORT_PATH}`)
      && isAllowedCreateReportBody(req.body);
    const isCompetitiveSummary = req.method === 'POST'
      && Object.values(SPAPI_HOSTS).some((h) => req.url === `${h}${COMPETITIVE_SUMMARY_PATH}`)
      && isAllowedCompetitiveSummaryBody(req.body);
    if (req.method !== 'GET' && !(req.method === 'POST' && req.url === LWA_TOKEN_URL) && !isCreateReport && !isCompetitiveSummary) {
      throw new Error('FetchTransport only sends GETs, the Login-with-Amazon token POST, createReport for the two allowed read-only reports and the read-only Buy Box check.');
    }
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    if (req.binary) return { status: res.status, headers, body: '', bytes: new Uint8Array(await res.arrayBuffer()) };
    return { status: res.status, headers, body: await res.text() };
  }
}
