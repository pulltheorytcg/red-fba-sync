// Money lines: Finances API v2024-06-19 listTransactions.
// Each transaction is broken down to its smallest lines (leaves of
// Amazon's breakdown tree); each line is classified (classify.ts) and
// stored once, keyed by a stable hash. The lines of a transaction always
// add up to Amazon's totalAmount: any difference is stored as an
// UNATTRIBUTED / UNRECONCILED line (unclassified) rather than lost.
// Transfers to the bank are not money lines (payouts.ts records them).

import { createHash } from 'node:crypto';
import type { Breakdown, FinContext, ListTransactionsResponse, Transaction } from '../spapi/types.ts';
import type { MoneyLineRow } from '../db.ts';
import { classify, isTransferTransaction } from '../classify.ts';
import { penceToString, toPence, iso } from '../money.ts';
import { firstStart, windowEnd, DAY, type JobContext, type JobResult } from './common.ts';

export const TRANSACTIONS_PATH = '/finances/2024-06-19/transactions';
const OVERLAP_MS = 3 * DAY;        // re-read recent days: Amazon can post late; upserts make this harmless
const MAX_WINDOW_MS = 90 * DAY;    // Amazon returns nothing if postedAfter/postedBefore are > 180 days apart

interface Leaf { path: string[]; pence: number; currency: string | null }

function leaves(breakdowns: Breakdown[] | undefined, prefix: string[] = []): Leaf[] {
  const out: Leaf[] = [];
  for (const b of breakdowns ?? []) {
    const path = [...prefix, b.breakdownType ?? '?'];
    if (b.breakdowns && b.breakdowns.length > 0) {
      out.push(...leaves(b.breakdowns, path));
    } else {
      const pence = toPence(b.breakdownAmount?.currencyAmount);
      if (pence !== null) out.push({ path, pence, currency: b.breakdownAmount?.currencyCode ?? null });
    }
  }
  return out;
}

function productContext(contexts: FinContext[] | undefined): FinContext | undefined {
  return (contexts ?? []).find((c) => c.contextType === 'ProductContext' || c.sku || c.asin);
}

function related(t: Transaction, name: string): string | null {
  return t.relatedIdentifiers?.find((r) => r.relatedIdentifierName === name)?.relatedIdentifierValue ?? null;
}

function hashKey(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Break one Amazon transaction into classified money lines. Pure. Returns [] for transfers. */
export function explodeTransaction(t: Transaction): MoneyLineRow[] {
  if (isTransferTransaction(t.transactionType)) return [];
  const type = t.transactionType ?? 'Unknown';
  const totalPence = toPence(t.totalAmount?.currencyAmount);
  const txCurrency = t.totalAmount?.currencyCode ?? null;
  const postedAt = t.postedDate ?? '';
  const txKey = t.transactionId ?? `nokey:${hashKey([postedAt, type, t.description, t.totalAmount])}`;

  type Pending = { itemKey: string; leaf: Leaf; ctx?: FinContext };
  const pending: Pending[] = [];

  const itemsWithLines = (t.items ?? []).filter((i) => (i.breakdowns ?? []).length > 0);
  if (itemsWithLines.length > 0) {
    itemsWithLines.forEach((item, idx) => {
      const ctx = productContext(item.contexts);
      const itemId = item.relatedIdentifiers?.find((r) => r.itemRelatedIdentifierName === 'TRANSACTION_ID')?.itemRelatedIdentifierValue;
      const itemKey = itemId ? `item:${itemId}` : `item#${idx}:${ctx?.sku ?? ''}`;
      for (const leaf of leaves(item.breakdowns)) pending.push({ itemKey, leaf, ctx });
    });
    if (totalPence !== null) {
      const diff = totalPence - pending.reduce((s, p) => s + p.leaf.pence, 0);
      if (diff !== 0) pending.push({ itemKey: 'tx', leaf: { path: ['UNATTRIBUTED'], pence: diff, currency: txCurrency } });
    }
  } else if ((t.breakdowns ?? []).length > 0) {
    const ctx = productContext(t.contexts) ?? ((t.items ?? []).length === 1 ? productContext(t.items![0]!.contexts) : undefined);
    for (const leaf of leaves(t.breakdowns)) pending.push({ itemKey: 'tx', leaf, ctx });
    if (totalPence !== null) {
      const diff = totalPence - pending.reduce((s, p) => s + p.leaf.pence, 0);
      if (diff !== 0) pending.push({ itemKey: 'tx', leaf: { path: ['UNRECONCILED'], pence: diff, currency: txCurrency } });
    }
  } else if (totalPence !== null) {
    const ctx = productContext(t.contexts) ?? ((t.items ?? []).length === 1 ? productContext(t.items![0]!.contexts) : undefined);
    pending.push({ itemKey: 'tx', leaf: { path: [], pence: totalPence, currency: txCurrency }, ctx });
  }

  const seen = new Map<string, number>();
  return pending.map(({ itemKey, leaf, ctx }) => {
    const c = classify(type, leaf.path, leaf.pence);
    const base = `${itemKey}|${leaf.path.join('>')}`;
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    const isUnitLine = c.category === 'principal' || c.category === 'refund_principal';
    return {
      eventKey: hashKey([txKey, itemKey, leaf.path, occurrence]),
      postedAt,
      eventGroup: c.eventGroup,
      category: c.category,
      isClassified: c.classified,
      rawType: leaf.path.length ? `${type}:${leaf.path.join('>')}` : type,
      amazonOrderId: related(t, 'ORDER_ID'),
      sellerSku: ctx?.sku ?? null,
      asin: ctx?.asin ?? null,
      quantity: isUnitLine && typeof ctx?.quantityShipped === 'number' ? Math.abs(ctx.quantityShipped) : null,
      amount: penceToString(leaf.pence),
      currency: leaf.currency ?? txCurrency ?? 'XXX',      // XXX = unknown; shown in v_unclassified_fee_types
      financialEventGroupId: related(t, 'FINANCIAL_EVENT_GROUP_ID'),
      transactionId: t.transactionId ?? null,
      transactionStatus: t.transactionStatus ?? null,
    };
  });
}

export async function syncFinances(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  const cursor = await db.cursor(account.id, 'finances');
  const start = cursor ? new Date(cursor.getTime() - OVERLAP_MS) : firstStart(now, ctx.initialDays);
  const end = windowEnd(now);
  await ctx.setWindow(start, end);

  let rows = 0;
  let transactions = 0;
  let transfers = 0;
  for (let from = start; from < end; from = new Date(Math.min(from.getTime() + MAX_WINDOW_MS, end.getTime()))) {
    const to = new Date(Math.min(from.getTime() + MAX_WINDOW_MS, end.getTime()));
    // No marketplaceId filter: account-level charges (e.g. subscription,
    // advertising) must not be missed. Lines not in GBP are kept and flagged.
    for await (const page of client.pages<ListTransactionsResponse>(
      TRANSACTIONS_PATH,
      { postedAfter: iso(from), postedBefore: iso(to) },
      'nextToken',
      (p) => p.payload?.nextToken,
    )) {
      rows += await db.tx(async () => {
        let n = 0;
        for (const t of page.payload?.transactions ?? []) {
          transactions++;
          if (isTransferTransaction(t.transactionType)) { transfers++; continue; }
          for (const line of explodeTransaction(t)) n += await db.upsertMoneyLine(account.id, line);
        }
        return n;
      });
    }
  }
  await db.setCursor(account.id, 'finances', end);
  return { rows, note: `${transactions} transactions read (${transfers} bank transfers skipped)` };
}
