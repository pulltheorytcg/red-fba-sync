// A fake Amazon for tests and the --fixtures demo: answers from JSON
// files, never touches the network. It mimics the documented behaviour
// the sync relies on: LWA token exchange (including a refused token),
// x-amz-access-token, page tokens, and a 429 with x-amzn-RateLimit-Limit.
//
// Reports (spec 05): createReport (POST, 202 + reportId), getReport
// polling (IN_QUEUE / IN_PROGRESS -> DONE, CANCELLED or FATAL),
// getReportDocument (a fake presigned *.amazonaws.com address, optional
// GZIP) and the download (refused if an Amazon token is sent to it). Each
// account folder may hold reports.json saying how each report behaves:
//   { "<reportType>": { "outcome": "DONE"|"CANCELLED"|"FATAL"|"FORBIDDEN"|"NEVER_READY",
//                       "polls": 2, "file": "account_health.json", "gzip": true } }
// Buy Box (getCompetitiveSummary): buy_box.json maps an ASIN to its
// featuredBuyingOptions list, or to a number = that product's HTTP status.
// No file -> 403, as when the Pricing role is missing.
// No reports.json, or no entry for a type -> CANCELLED (Amazon's "no data").

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { HttpRequest, HttpResponse, HttpTransport } from './spapi/types.ts';
import { COMPETITIVE_SUMMARY_PATH, CREATE_REPORT_PATH, isAllowedCompetitiveSummaryBody, LWA_TOKEN_URL } from './spapi/client.ts';

interface FixtureConfig {
  refreshTokens: Record<string, { account: string; tokenError?: string }>;
  throttleOnce?: Record<string, string[]>;
}

const FILES: Record<string, { file: string; tokenParam: string; nextOf: (page: any) => string | undefined }> = {
  '/orders/2026-01-01/orders': { file: 'orders.json', tokenParam: 'paginationToken', nextOf: (p) => p.pagination?.nextToken },
  '/fba/inventory/v1/summaries': { file: 'inventory.json', tokenParam: 'nextToken', nextOf: (p) => p.pagination?.nextToken },
  '/finances/2024-06-19/transactions': { file: 'transactions.json', tokenParam: 'nextToken', nextOf: (p) => p.payload?.nextToken },
  '/finances/v0/financialEventGroups': { file: 'event_groups.json', tokenParam: 'NextToken', nextOf: (p) => p.payload?.NextToken },
};

export interface RecordedRequest { method: string; host: string; path: string; query: Record<string, string>; status: number; body?: string; sentToken?: boolean }

export interface FixtureReportSpec {
  outcome: 'DONE' | 'CANCELLED' | 'FATAL' | 'FORBIDDEN' | 'NEVER_READY';
  /** how many getReport calls answer IN_QUEUE / IN_PROGRESS first (default 0) */
  polls?: number;
  /** document file in the account folder (DONE only); "" means an empty document */
  file?: string;
  gzip?: boolean;
}
/** account folder -> report type -> behaviour; overrides reports.json (tests use it for one-off cases). */
export type ReportOverrides = Record<string, Record<string, FixtureReportSpec>>;

export const FAKE_REPORT_HOST = 'fake-reports.s3.eu-west-1.amazonaws.com';

interface FakeReport { account: string; type: string; spec: FixtureReportSpec; polls: number; created: string }

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse =>
  ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

export class FixtureTransport implements HttpTransport {
  readonly requests: RecordedRequest[] = [];
  private readonly config: FixtureConfig;
  private readonly throttled = new Set<string>();
  private readonly reports = new Map<string, FakeReport>();
  private reportSeq = 0;

  constructor(private readonly dir: string, private readonly reportOverrides: ReportOverrides = {}) {
    this.config = JSON.parse(readFileSync(join(dir, 'accounts.json'), 'utf8')) as FixtureConfig;
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    const res = this.answer(req, url, query);
    this.requests.push({
      method: req.method, host: url.host, path: url.pathname, query, status: res.status,
      ...(req.url === LWA_TOKEN_URL ? {} : { body: req.body }), sentToken: 'x-amz-access-token' in req.headers,
    });
    return res;
  }

  private answer(req: HttpRequest, url: URL, query: Record<string, string>): HttpResponse {
    if (req.url === LWA_TOKEN_URL) {
      if (req.method !== 'POST') return json(405, { error: 'invalid_request' });
      const form = new URLSearchParams(req.body ?? '');
      if (form.get('grant_type') !== 'refresh_token' || !form.get('client_id') || !form.get('client_secret')) {
        return json(400, { error: 'invalid_request', error_description: 'missing parameter' });
      }
      const entry = this.config.refreshTokens[form.get('refresh_token') ?? ''];
      if (!entry) return json(400, { error: 'invalid_grant', error_description: 'The request has an invalid grant parameter : refresh_token' });
      if (entry.tokenError) return json(400, { error: entry.tokenError, error_description: 'The request has an invalid grant parameter : refresh_token' });
      return json(200, { access_token: `FAKE-ACCESS-${entry.account}`, token_type: 'bearer', expires_in: 3600, refresh_token: form.get('refresh_token') });
    }

    if (url.host === FAKE_REPORT_HOST) return this.download(req, url);
    const isCreate = req.method === 'POST' && url.pathname === CREATE_REPORT_PATH;
    const isBuyBox = req.method === 'POST' && url.pathname === COMPETITIVE_SUMMARY_PATH;
    if (req.method !== 'GET' && !isCreate && !isBuyBox) return json(405, { errors: [{ code: 'MethodNotAllowed' }] });
    if (url.host !== 'sellingpartnerapi-eu.amazon.com') return json(404, { errors: [{ code: 'NotFound' }] });
    const token = req.headers['x-amz-access-token'] ?? '';
    if (!token.startsWith('FAKE-ACCESS-')) return json(403, { errors: [{ code: 'Unauthorized' }] });
    const account = token.slice('FAKE-ACCESS-'.length);

    if (isCreate) return this.createReport(req, account);
    if (isBuyBox) return this.competitiveSummary(req, account);
    const rep = /^\/reports\/2021-06-30\/reports\/([^/]+)$/.exec(url.pathname);
    if (rep) return this.getReport(decodeURIComponent(rep[1]!), account);
    const docm = /^\/reports\/2021-06-30\/documents\/([^/]+)$/.exec(url.pathname);
    if (docm) return this.getReportDocument(decodeURIComponent(docm[1]!), account);

    const route = FILES[url.pathname];
    if (!route) return json(404, { errors: [{ code: 'NotFound' }] });
    const bad = this.checkParams(url.pathname, query);
    if (bad) return json(400, { errors: [{ code: 'InvalidInput', message: bad }] });

    const throttleKey = `${account} ${url.pathname}`;
    if ((this.config.throttleOnce?.[account] ?? []).includes(url.pathname) && !this.throttled.has(throttleKey)) {
      this.throttled.add(throttleKey);
      return json(429, { errors: [{ code: 'QuotaExceeded', message: 'You exceeded your quota for the requested resource.' }] },
                  { 'x-amzn-ratelimit-limit': '0.5' });
    }

    let pages: unknown[];
    try {
      pages = JSON.parse(readFileSync(join(this.dir, account, route.file), 'utf8')) as unknown[];
    } catch {
      pages = [{}];
    }
    const pageToken = query[route.tokenParam];
    let index = 0;
    if (pageToken) {
      index = pages.findIndex((_, i) => i > 0 && route.nextOf(pages[i - 1]) === pageToken);
      if (index < 0) return json(400, { errors: [{ code: 'InvalidInput', message: 'unknown page token' }] });
    }
    return json(200, pages[index]);
  }

  private competitiveSummary(req: HttpRequest, account: string): HttpResponse {
    const file = join(this.dir, account, 'buy_box.json');
    if (!existsSync(file)) return json(403, { errors: [{ code: 'Unauthorized', message: 'Access to requested resource is denied.', details: '' }] });
    if (!isAllowedCompetitiveSummaryBody(req.body)) return json(400, { errors: [{ code: 'InvalidInput' }] });
    const answers = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const { requests } = JSON.parse(req.body!) as { requests: Array<{ asin: string; marketplaceId: string }> };
    return json(200, {
      responses: requests.map(({ asin, marketplaceId }) => {
        const a = answers[asin] ?? 404;
        return typeof a === 'number'
          ? { status: { statusCode: a, reasonPhrase: 'Error' }, body: { asin, marketplaceId, errors: [{ code: 'FAKE' }] } }
          : { status: { statusCode: 200, reasonPhrase: 'Success' }, body: { asin, marketplaceId, featuredBuyingOptions: a } };
      }),
    });
  }

  // ---------------- Reports API (fake) ----------------

  private reportSpec(account: string, type: string): FixtureReportSpec {
    const o = this.reportOverrides[account]?.[type];
    if (o) return o;
    const f = join(this.dir, account, 'reports.json');
    if (existsSync(f)) {
      const all = JSON.parse(readFileSync(f, 'utf8')) as Record<string, FixtureReportSpec>;
      if (all[type]) return all[type]!;
    }
    return { outcome: 'CANCELLED' };
  }

  private createReport(req: HttpRequest, account: string): HttpResponse {
    if (!/application\/json/.test(req.headers['content-type'] ?? '')) return json(415, { errors: [{ code: 'InvalidInput', message: 'content-type must be JSON' }] });
    let spec: Record<string, unknown>;
    try { spec = JSON.parse(req.body ?? '') as Record<string, unknown>; } catch { return json(400, { errors: [{ code: 'InvalidInput', message: 'body is not JSON' }] }); }
    const isIso = (v: unknown) => v === undefined || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v));
    if (typeof spec.reportType !== 'string' || !Array.isArray(spec.marketplaceIds) || spec.marketplaceIds.length === 0
        || !isIso(spec.dataStartTime) || !isIso(spec.dataEndTime)) {
      return json(400, { errors: [{ code: 'InvalidInput', message: 'reportType and marketplaceIds required; times ISO 8601' }] });
    }
    const behaviour = this.reportSpec(account, spec.reportType);
    if (behaviour.outcome === 'FORBIDDEN') {
      return json(403, { errors: [{ code: 'Unauthorized', message: 'Access to requested resource is denied.', details: '' }] });
    }
    const id = `FAKE-REPORT-${++this.reportSeq}`;
    this.reports.set(id, { account, type: spec.reportType, spec: behaviour, polls: 0, created: new Date(0).toISOString() });
    return json(202, { reportId: id });
  }

  private getReport(id: string, account: string): HttpResponse {
    const r = this.reports.get(id);
    if (!r || r.account !== account) return json(404, { errors: [{ code: 'NotFound', message: 'report not found' }] });
    r.polls++;
    const base = { reportId: id, reportType: r.type, marketplaceIds: ['A1F83G8C2ARO7P'], createdTime: r.created };
    if (r.spec.outcome === 'NEVER_READY' || r.polls <= (r.spec.polls ?? 0)) {
      return json(200, { ...base, processingStatus: r.polls === 1 ? 'IN_QUEUE' : 'IN_PROGRESS' });
    }
    if (r.spec.outcome === 'DONE') return json(200, { ...base, processingStatus: 'DONE', reportDocumentId: `FAKE-DOC-${id.slice('FAKE-REPORT-'.length)}` });
    return json(200, { ...base, processingStatus: r.spec.outcome });
  }

  private getReportDocument(docId: string, account: string): HttpResponse {
    const r = this.reports.get(`FAKE-REPORT-${docId.slice('FAKE-DOC-'.length)}`);
    if (!r || r.account !== account || r.spec.outcome !== 'DONE') return json(404, { errors: [{ code: 'NotFound', message: 'document not found' }] });
    return json(200, {
      reportDocumentId: docId,
      url: `https://${FAKE_REPORT_HOST}/${r.account}/${docId}?X-Amz-Signature=FAKE-PRESIGNED-SIG-${docId}`,
      ...(r.spec.gzip ? { compressionAlgorithm: 'GZIP' } : {}),
    });
  }

  private download(req: HttpRequest, url: URL): HttpResponse {
    if (req.method !== 'GET') return { status: 405, headers: {}, body: '' };
    // A presigned S3 address must be fetched WITHOUT the Amazon access token.
    if ('x-amz-access-token' in req.headers) return { status: 400, headers: {}, body: 'token must not be sent to S3' };
    const m = /^\/([^/]+)\/(FAKE-DOC-\d+)$/.exec(url.pathname);
    const r = m ? this.reports.get(`FAKE-REPORT-${m[2]!.slice('FAKE-DOC-'.length)}`) : undefined;
    if (!m || !r || r.account !== m[1] || url.searchParams.get('X-Amz-Signature') !== `FAKE-PRESIGNED-SIG-${m[2]}`) {
      return { status: 403, headers: {}, body: '<Error><Code>AccessDenied</Code></Error>' };
    }
    const text = r.spec.file ? readFileSync(join(this.dir, r.account, r.spec.file), 'utf8') : '';
    const bytes = r.spec.gzip ? new Uint8Array(gzipSync(Buffer.from(text, 'utf8'))) : new TextEncoder().encode(text);
    return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: req.binary ? '' : text, bytes };
  }

  /** Enforce the documented parameter rules the sync must follow. */
  private checkParams(path: string, q: Record<string, string>): string | null {
    const isIso = (s: string | undefined) => !!s && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s);
    if (path === '/orders/2026-01-01/orders') {
      if (!q.marketplaceIds) return 'marketplaceIds required';
      if (!isIso(q.lastUpdatedAfter) || q.createdAfter || q.createdBefore) return 'exactly one of createdAfter/lastUpdatedAfter';
      if (q.lastUpdatedBefore && q.lastUpdatedBefore < q.lastUpdatedAfter!) return 'lastUpdatedBefore before lastUpdatedAfter';
      if (/BUYER/.test(q.includedData ?? '')) return 'this fake refuses buyer personal-data requests';
    }
    if (path === '/fba/inventory/v1/summaries') {
      if (q.granularityType !== 'Marketplace' || !q.granularityId || !q.marketplaceIds) return 'granularity and marketplaceIds required';
    }
    if (path === '/finances/2024-06-19/transactions') {
      if (!isIso(q.postedAfter) || !isIso(q.postedBefore) || q.postedBefore! <= q.postedAfter!) return 'postedAfter/postedBefore invalid';
      if (Date.parse(q.postedBefore!) - Date.parse(q.postedAfter!) > 180 * 86_400_000) return 'window over 180 days';
    }
    if (path === '/finances/v0/financialEventGroups') {
      if (!isIso(q.FinancialEventGroupStartedAfter)) return 'FinancialEventGroupStartedAfter required';
    }
    return null;
  }
}
