// Store rating (spec 05): two Amazon REPORTS, read once a day per account.
//
//   account_health  GET_V2_SELLER_PERFORMANCE_REPORT  -> amz_account_health
//   feedback        GET_SELLER_FEEDBACK_DATA          -> amz_seller_feedback
//
// Reports API v2021-06-30, the documented read-only flow:
//   1. createReport (POST)  - asks Amazon to PREPARE the report. This is the
//      only SP-API POST the sync makes; it changes no listing, price, stock,
//      order or setting (see API_NOTES.md section 7). Only these two report
//      types are allowed (client.ts ALLOWED_REPORT_TYPES).
//   2. getReport (GET), every 30 s until DONE / CANCELLED / FATAL.
//   3. getReportDocument (GET): a presigned download address (+ GZIP flag).
//   4. download (GET, no Amazon token sent), gunzip when flagged.
//
// Outcomes: DONE -> parsed and stored; CANCELLED -> "Amazon had no data"
// (ok, nothing stored: Amazon cancels a report automatically when there is
// nothing to return); FATAL -> error; still not ready after the polls ->
// error (tried again the next day); HTTP 403 -> plain-English "the app does
// not have the Selling Partner Insights role". A failing report job never
// stops the other jobs and never marks the account as "error" (run.ts).
//
// PRIVACY: the feedback report contains the buyer's comment, the order id
// and a "Rater Email" (a placeholder address per Amazon's docs). NONE of
// them is stored or logged: only the star rating, the date and whether we
// responded. They are added to the secret-removal list as soon as they are
// read, so they cannot appear in an error message either.

import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { AccountHealthDocument, PerformanceMetrics, RateMetric, ReportDocumentInfo, ReportInfo } from '../spapi/types.ts';
import { SpApiError, type SpApiClient } from '../spapi/client.ts';
import type { AccountHealthRow, FeedbackRow } from '../db.ts';
import { iso, londonDate } from '../money.ts';
import { redactor } from '../redact.ts';
import { DAY, windowEnd, type JobContext, type JobResult } from './common.ts';

export const HEALTH_REPORT = 'GET_V2_SELLER_PERFORMANCE_REPORT';
export const FEEDBACK_REPORT = 'GET_SELLER_FEEDBACK_DATA';
export const REPORT_POLL_MS = 30_000;
export const REPORT_MAX_POLLS = 20;           // 10 minutes
export const FEEDBACK_WINDOW_DAYS = 90;
/** A report job runs at most once in this many hours per account (daily cadence). */
export const REPORT_EVERY_HOURS = 20;

export const ROLE_MISSING_MESSAGE =
  'This Amazon app does not have the Selling Partner Insights role, so Amazon refused the %s report. ' +
  'In Seller Central go to Apps and Services > Develop Apps, edit the app, tick "Selling Partner Insights", ' +
  'save, authorise the app again and reconnect this account with the new refresh token. Orders, stock and money still sync.';

export class ReportNotReady extends Error {}

export type ReportOutcome = { status: 'DONE'; text: string; reportId: string } | { status: 'CANCELLED'; reportId: string };

/** createReport -> poll getReport -> getReportDocument -> download (+ gunzip). */
export async function fetchReport(
  client: SpApiClient, reportType: string, marketplaceId: string, label: string,
  opts: { sleep: (ms: number) => Promise<void>; dataStartTime?: string; dataEndTime?: string },
): Promise<ReportOutcome> {
  let reportId: string;
  try {
    reportId = await client.createReport(reportType, [marketplaceId], opts.dataStartTime, opts.dataEndTime);
  } catch (e) {
    if (e instanceof SpApiError && e.status === 403) throw new Error(ROLE_MISSING_MESSAGE.replace('%s', label));
    throw e;
  }
  let info: ReportInfo = {};
  for (let poll = 0; ; poll++) {
    info = await client.get<ReportInfo>(`/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`, {});
    const st = info.processingStatus;
    if (st === 'DONE' || st === 'CANCELLED' || st === 'FATAL') break;
    if (poll + 1 >= REPORT_MAX_POLLS) {
      throw new ReportNotReady(`Amazon was still preparing the ${label} report after ${Math.round(REPORT_MAX_POLLS * REPORT_POLL_MS / 60_000)} minutes (status ${st ?? 'unknown'}); it will be requested again on the next daily run.`);
    }
    await opts.sleep(REPORT_POLL_MS);
  }
  if (info.processingStatus === 'CANCELLED') return { status: 'CANCELLED', reportId };
  if (info.processingStatus === 'FATAL') {
    throw new Error(`Amazon could not produce the ${label} report (status FATAL). It will be requested again on the next daily run.`);
  }
  if (!info.reportDocumentId) throw new Error(`Amazon said the ${label} report is DONE but gave no document id.`);
  const doc = await client.get<ReportDocumentInfo>(`/reports/2021-06-30/documents/${encodeURIComponent(info.reportDocumentId)}`, {});
  if (!doc.url) throw new Error(`Amazon gave no download address for the ${label} report.`);
  redactor.add(doc.url);                                     // the presigned address is a short-lived credential
  const bytes = await client.downloadDocument(doc.url);
  let raw: Uint8Array = bytes;
  if (doc.compressionAlgorithm) {
    if (doc.compressionAlgorithm !== 'GZIP') throw new Error(`The ${label} report uses compression "${doc.compressionAlgorithm}", which this sync does not know.`);
    try { raw = gunzipSync(bytes); } catch { throw new Error(`The ${label} report could not be decompressed (it was not valid GZIP).`); }
  }
  return { status: 'DONE', text: new TextDecoder('utf-8').decode(raw), reportId };
}

// ---------------- Account Health ----------------

const num = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v.trim())) return v.trim();
  return null;
};
const txt = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 40) : null);
const ts = (v: unknown): string | null =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(v) && !Number.isNaN(Date.parse(v.replace(/T(\d{2}:\d{2})Z$/, 'T$1:00Z'))) ? v : null;
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** Listing-level violation metrics in the schema (each { defectsCount, status, ... }). */
export const VIOLATION_KEYS = [
  'listingPolicyViolations', 'productAuthenticityCustomerComplaints', 'productConditionCustomerComplaints',
  'productSafetyCustomerComplaints', 'receivedIntellectualPropertyComplaints', 'restrictedProductPolicyViolations',
  'suspectedIntellectualPropertyViolations', 'foodAndProductSafetyIssues', 'customerProductReviewsPolicyViolations',
  'otherPolicyViolations', 'documentRequests',
];

/** The report for one marketplace -> one amz_account_health row (null when the report has nothing for it). */
export function mapAccountHealth(doc: AccountHealthDocument, marketplaceId: string, snapshotDate: string, reportId: string | null): AccountHealthRow | null {
  const metrics = doc.performanceMetrics ?? [];
  const m: PerformanceMetrics | undefined = metrics.find((x) => x.marketplaceId === marketplaceId)
    ?? (metrics.length === 1 && !metrics[0]!.marketplaceId ? metrics[0] : undefined);
  if (!m) return null;
  const status = (doc.accountStatuses ?? []).find((s) => s.marketplaceId === marketplaceId)?.status;
  const ahr = m.accountHealthRating ?? {};
  const r = (x: RateMetric | undefined) => ({ rate: num(x?.rate), status: txt(x?.status), target: num(x?.targetValue) });
  const afn = m.orderDefectRate?.afn;
  let vCount: number | null = null;
  let vBad: number | null = null;
  for (const k of VIOLATION_KEYS) {
    const v = m[k] as { defectsCount?: unknown; status?: unknown } | undefined;
    if (!v || typeof v !== 'object') continue;
    const c = int(v.defectsCount);
    if (c !== null) vCount = (vCount ?? 0) + c;
    if (v.status === 'BAD') vBad = (vBad ?? 0) + 1; else if (typeof v.status === 'string') vBad = vBad ?? 0;
  }
  const lsr = r(m.lateShipmentRate); const pcr = r(m.preFulfillmentCancellationRate); const vtr = r(m.validTrackingRate);
  const otd = r(m.onTimeDeliveryRate); const idr = r(m.invoiceDefectRate); const mfn = r(m.orderDefectRate?.mfn); const af = r(afn);
  return {
    snapshotDate, marketplaceId: m.marketplaceId ?? marketplaceId, accountStatus: txt(status),
    ahrStatus: txt(ahr.ahrStatus) ?? txt(ahr.accountHealthRatingStatus), ahrScore: num(ahr.ahrScore),
    ahrFrom: ts(ahr.reportingDateRange?.reportingDateFrom), ahrTo: ts(ahr.reportingDateRange?.reportingDateTo),
    odrAfnRate: af.rate, odrAfnStatus: af.status, odrAfnTarget: af.target, odrAfnOrderCount: int(afn?.orderCount),
    odrAfnFrom: ts(afn?.reportingDateRange?.reportingDateFrom), odrAfnTo: ts(afn?.reportingDateRange?.reportingDateTo),
    odrMfnRate: mfn.rate, odrMfnStatus: mfn.status, odrMfnTarget: mfn.target,
    lateShipmentRate: lsr.rate, lateShipmentStatus: lsr.status, lateShipmentTarget: lsr.target,
    cancelRate: pcr.rate, cancelStatus: pcr.status, cancelTarget: pcr.target,
    validTrackingRate: vtr.rate, validTrackingStatus: vtr.status, validTrackingTarget: vtr.target,
    onTimeRate: otd.rate, onTimeStatus: otd.status, onTimeTarget: otd.target,
    invoiceDefectRate: idr.rate, invoiceDefectStatus: idr.status, invoiceDefectTarget: idr.target,
    policyViolationsCount: vCount, policyViolationsBad: vBad, reportId,
  };
}

export async function syncAccountHealth(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  await ctx.setWindow(null, now);
  const out = await fetchReport(client, HEALTH_REPORT, account.marketplaceId, 'Account Health', { sleep: ctx.sleep });
  if (out.status === 'CANCELLED') return { rows: 0, note: 'Amazon cancelled the report (no data to return)' };
  if (out.text.trim() === '') return { rows: 0, note: 'empty report' };
  let doc: AccountHealthDocument;
  try { doc = JSON.parse(out.text) as AccountHealthDocument; } catch { throw new Error('The Account Health report was not valid JSON.'); }
  const row = mapAccountHealth(doc, account.marketplaceId, londonDate(now), out.reportId);
  if (!row) return { rows: 0, note: 'the report had no figures for this marketplace' };
  const rows = await db.upsertAccountHealth(account.id, row);
  await db.setCursor(account.id, 'account_health', now);
  return { rows, note: `snapshot ${row.snapshotDate}, rating ${row.ahrStatus ?? 'unknown'}` };
}

// ---------------- Feedback ----------------

/** Split one tab-delimited line (fields may be wrapped in double quotes). */
export function splitTsv(line: string): string[] {
  return line.split('\t').map((f) => {
    const t = f.replace(/\r$/, '');
    return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/""/g, '"') : t;
  });
}

/** Feedback date -> YYYY-MM-DD. ISO, or DD/MM/YY(YY) (UK marketplace, UNVERIFIED format). null if unreadable. */
export function feedbackDate(raw: string): string | null {
  const s = raw.trim();
  let y: number, mo: number, d: number;
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) { y = +m[1]!; mo = +m[2]!; d = +m[3]!; } else {
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);
    if (!m) return null;
    d = +m[1]!; mo = +m[2]!; y = m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!;
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Parse the feedback flat file. Columns are found by their header (Date,
 * Rating, Comments, Your Response, Order ID, Rater Email). Comments, order
 * id and rater email are used ONLY inside the one-way key and are added to
 * the secret-removal list; they are never returned. Ratings outside 1-3
 * are skipped (counted); any unreadable date fails the whole report so
 * nothing is deleted by mistake.
 */
export function parseFeedback(text: string): { rows: FeedbackRow[]; skipped: number } {
  const lines = text.split('\n').filter((l) => l.replace(/\r$/, '').trim() !== '');
  if (lines.length === 0) return { rows: [], skipped: 0 };
  const header = splitTsv(lines[0]!).map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const iDate = col('date'), iRating = col('rating'), iComment = col('comments', 'comment');
  const iResponse = col('your response', 'response'), iOrder = col('order id', 'order-id', 'orderid'), iEmail = col('rater email', 'rater-email');
  if (iDate < 0 || iRating < 0) throw new Error('The feedback report has no "Date" or "Rating" column; its layout may have changed.');
  const rows = new Map<string, FeedbackRow>();
  let skipped = 0;
  let unreadable = 0;
  for (const line of lines.slice(1)) {
    const f = splitTsv(line);
    const get = (i: number) => (i >= 0 ? f[i] ?? '' : '');
    redactor.add(get(iComment), get(iOrder), get(iEmail), get(iResponse));   // never in any message
    const date = feedbackDate(get(iDate));
    const rating = Number(get(iRating).trim());
    if (!date) { unreadable++; continue; }
    if (!Number.isInteger(rating) || rating < 1 || rating > 3) { skipped++; continue; }
    const key = createHash('sha256').update([get(iDate).trim(), String(rating), get(iOrder).trim(), get(iComment).trim()].join('\u0000')).digest('hex');
    rows.set(key, { feedbackKey: key, feedbackDate: date, rating, hasResponse: get(iResponse).trim() !== '' });
  }
  if (unreadable > 0) {
    // Never half-apply: a date format we cannot read would otherwise make
    // stored feedback look "removed" and get deleted.
    throw new Error(`The feedback report had ${unreadable} line(s) with a date this sync cannot read; nothing was changed. The report layout may have changed.`);
  }
  return { rows: [...rows.values()], skipped };
}

export async function syncFeedback(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  const start = new Date(now.getTime() - FEEDBACK_WINDOW_DAYS * DAY);
  const end = windowEnd(now);
  await ctx.setWindow(start, end);
  const out = await fetchReport(client, FEEDBACK_REPORT, account.marketplaceId, 'feedback',
    { sleep: ctx.sleep, dataStartTime: iso(start), dataEndTime: iso(end) });
  if (out.status === 'CANCELLED') {
    await db.setCursor(account.id, 'feedback', now);
    return { rows: 0, note: 'Amazon cancelled the report (no feedback to return); nothing changed' };
  }
  if (out.text.trim() === '') {
    // No header at all: not a real "no feedback" answer (Amazon cancels the
    // report for that), so keep what we have rather than delete it.
    await db.setCursor(account.id, 'feedback', now);
    return { rows: 0, note: 'empty report; nothing changed' };
  }
  const { rows, skipped } = parseFeedback(out.text);
  const changed = await db.tx(async () => {
    let n = 0;
    for (const r of rows) n += await db.upsertFeedback(account.id, r);
    n += await db.deleteFeedbackNotIn(account.id, londonDate(start), londonDate(end), rows.map((r) => r.feedbackKey));
    return n;
  });
  await db.setCursor(account.id, 'feedback', now);
  return { rows: changed, note: `${rows.length} negative/neutral feedback in the last ${FEEDBACK_WINDOW_DAYS} days${skipped ? `, ${skipped} lines skipped` : ''}` };
}
