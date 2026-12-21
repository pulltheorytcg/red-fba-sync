// Payouts: Finances API v0 listFinancialEventGroups. A group that is
// Closed and has a FundTransferDate is a payout (Amazon's disbursement or
// charge). Each payout goes through public.upsert_synced_payout, which links
// a matching MANUAL payout (same account, date and amount) instead of
// creating a duplicate.
//
// A group that is Open is money building up that has not been paid yet. It
// goes to its own table (amz_open_settlements, migration 0012) and never to
// payouts, so it can never be counted as money received. When it closes,
// the payout and the removal of the open row happen in one step.
//
// Of the bank account only the last digits (4 at most) are kept, so the site
// can tell one bank from another. The rest of AccountTail is thrown away here
// and never logged. TraceId and BeginningBalance are not stored.

import type { FinancialEventGroup, ListFinancialEventGroupsResponse } from '../spapi/types.ts';
import { londonDate, penceToString, toPence, iso } from '../money.ts';
import { firstStart, windowEnd, DAY, type JobContext, type JobResult } from './common.ts';

export const EVENT_GROUPS_PATH = '/finances/v0/financialEventGroups';
const LOOKBACK_MS = 60 * DAY;   // groups stay open ~2 weeks; re-read recent ones so closures are picked up

export interface PayoutRow { settlementId: string; payoutDate: string; amount: string; periodStart: string | null; periodEnd: string | null }

/** What is kept of an open group. balance = Amazon's current balance; it moves until the group closes. */
export interface OpenSettlementRow { groupId: string; startedAt: string; balance: string; transferDate: string | null; bankTail: string | null }

/** The digits AccountTail ends with, last 4 at most; null when it does not end with a digit. */
export function bankTail(accountTail: unknown): string | null {
  if (typeof accountTail !== 'string') return null;
  return /[0-9]{1,4}$/.exec(accountTail.trim())?.[0] ?? null;
}

const gbpPence = (g: FinancialEventGroup): number | null => toPence(
  (g.OriginalTotal?.CurrencyCode === 'GBP' ? g.OriginalTotal
    : g.ConvertedTotal?.CurrencyCode === 'GBP' ? g.ConvertedTotal : undefined)?.CurrencyAmount);

export function mapOpenGroup(g: FinancialEventGroup): OpenSettlementRow | null {
  if (!g.FinancialEventGroupId || !g.FinancialEventGroupStart || g.ProcessingStatus !== 'Open') return null;
  const pence = gbpPence(g);
  if (pence === null) return null;
  return {
    groupId: g.FinancialEventGroupId,
    startedAt: iso(new Date(g.FinancialEventGroupStart)),
    balance: penceToString(pence),
    transferDate: g.FundTransferDate ? londonDate(new Date(g.FundTransferDate)) : null,   // Amazon documents none while open
    bankTail: bankTail(g.AccountTail),
  };
}

export function mapGroup(g: FinancialEventGroup): PayoutRow | null {
  if (!g.FinancialEventGroupId || !g.FundTransferDate) return null;
  if (g.ProcessingStatus && g.ProcessingStatus !== 'Closed') return null;
  if (g.FundTransferStatus && /fail/i.test(g.FundTransferStatus)) return null;
  const pence = gbpPence(g);
  if (pence === null) return null;
  return {
    settlementId: g.FinancialEventGroupId,
    payoutDate: londonDate(new Date(g.FundTransferDate)),
    amount: penceToString(pence),
    periodStart: g.FinancialEventGroupStart ? londonDate(new Date(g.FinancialEventGroupStart)) : null,
    periodEnd: g.FinancialEventGroupEnd ? londonDate(new Date(g.FinancialEventGroupEnd)) : null,
  };
}

export async function syncPayouts(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  const cursor = await db.cursor(account.id, 'payouts');
  const after = new Date((cursor ?? firstStart(now, ctx.initialDays)).getTime() - LOOKBACK_MS);
  const before = windowEnd(now);
  await ctx.setWindow(after, before);
  const counts: Record<string, number> = {};
  let notGbp = 0;
  // Before migrations 0012/0013 the payouts themselves still sync, exactly as before.
  const withBank = await db.hasPayoutsPage();
  if (!withBank) ctx.log('  payouts: next payouts and bank endings not recorded (this database does not have that update yet)');
  const open: Record<string, number> = {};
  const stillOpen: string[] = [];
  for await (const page of client.pages<ListFinancialEventGroupsResponse>(
    EVENT_GROUPS_PATH,
    { MaxResultsPerPage: 100, FinancialEventGroupStartedAfter: iso(after), FinancialEventGroupStartedBefore: iso(before) },
    'NextToken',
    (p) => p.payload?.NextToken,
  )) {
    for (const g of page.payload?.FinancialEventGroupList ?? []) {
      const openRow = withBank ? mapOpenGroup(g) : null;
      if (openRow) {
        const result = await db.tx(() => db.upsertOpenSettlement(account.id, openRow, now));
        open[result] = (open[result] ?? 0) + 1;
        if (result !== 'closed') stillOpen.push(openRow.groupId);
        continue;
      }
      const row = mapGroup(g);
      if (!row) {
        if (g.FundTransferDate && g.OriginalTotal?.CurrencyCode !== 'GBP' && g.ConvertedTotal?.CurrencyCode !== 'GBP') notGbp++;
        continue;
      }
      const result = await db.tx(() => withBank
        ? db.upsertPayoutWithBank(account.id, row.settlementId, row.payoutDate, row.amount, row.periodStart, row.periodEnd, bankTail(g.AccountTail))
        : db.upsertPayout(account.id, row.settlementId, row.payoutDate, row.amount, row.periodStart, row.periodEnd));
      counts[result] = (counts[result] ?? 0) + 1;
    }
  }
  // Only after every page was read: whatever Amazon no longer lists as open is forgotten.
  const cleared = withBank ? await db.tx(() => db.clearOpenSettlements(account.id, stillOpen, after)) : 0;
  if (notGbp) ctx.log(`  payouts: ${notGbp} closed groups were not in GBP and were NOT recorded; check them by hand`);
  await db.setCursor(account.id, 'payouts', before);
  const rows = (counts.inserted ?? 0) + (counts.updated ?? 0) + (counts.linked ?? 0)
    + (open.inserted ?? 0) + (open.updated ?? 0) + cleared;
  const note = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'no closed payouts';
  return { rows, note: stillOpen.length ? `${note}; ${stillOpen.length} open` : note };
}
