// Who has the Buy Box (Amazon's "featured offer") on this account's own
// in-stock products: Product Pricing API v2022-05-01 getCompetitiveSummary.
// It is a POST, but only because it carries a list of questions; it reads
// and changes nothing (role: Pricing).
//
// Amazon's default limit is one call every 30 seconds, 20 products a call,
// so a run asks about at most 100 products, the longest-unchecked first.
// A failure here never marks the account as broken.

import type { CompetitiveSummaryResponse } from '../spapi/types.ts';
import { SpApiError } from '../spapi/client.ts';
import type { JobContext, JobResult } from './common.ts';

export const BUY_BOX_EVERY_MINUTES = 60;
export const ASINS_PER_CALL = 20;
export const CALLS_PER_RUN = 5;
export const PAUSE_BETWEEN_CALLS_MS = 31_000;

export const PRICING_ROLE_MESSAGE =
  'Amazon refused the Buy Box check. The app most likely needs the "Pricing" role: add it in Seller Central, then authorise the app again.';

export interface Holder { seller_id: string; price_gbp: number | null }

/** The sellers Amazon features for a new item, one entry each (their lowest price if shown twice). */
export function holdersOf(body: CompetitiveSummaryResponse['body']): Holder[] {
  const bySeller = new Map<string, number | null>();
  for (const option of body?.featuredBuyingOptions ?? []) {
    if (option.buyingOptionType !== 'New') continue;
    for (const offer of option.segmentedFeaturedOffers ?? []) {
      if (!offer.sellerId) continue;
      const { amount, currencyCode } = offer.listingPrice ?? {};
      const price = currencyCode === 'GBP' && typeof amount === 'number' && Number.isFinite(amount) ? Math.round(amount * 100) / 100 : null;
      const seen = bySeller.get(offer.sellerId) ?? null;
      bySeller.set(offer.sellerId, price === null ? seen : seen === null ? price : Math.min(seen, price));
    }
  }
  return [...bySeller].map(([seller_id, price_gbp]) => ({ seller_id, price_gbp }));
}

export async function syncBuyBox(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  const asins = await db.asinsForBuyBox(account.id, ASINS_PER_CALL * CALLS_PER_RUN);
  let rows = 0;
  let unanswered = 0;
  for (let i = 0; i < asins.length; i += ASINS_PER_CALL) {
    if (i > 0) await ctx.sleep(PAUSE_BETWEEN_CALLS_MS);
    const batch = asins.slice(i, i + ASINS_PER_CALL);
    let responses: CompetitiveSummaryResponse[];
    try {
      responses = await client.competitiveSummary(batch, account.marketplaceId);
    } catch (e) {
      if (e instanceof SpApiError && e.status === 403) throw new Error(PRICING_ROLE_MESSAGE);
      throw e;
    }
    const answered = new Set<string>();
    for (const r of responses) {
      const asin = r.body?.asin;
      // no featuredBuyingOptions list at all = Amazon did not answer; an empty list = nobody has it
      if (r.status?.statusCode !== 200 || !asin || !batch.includes(asin) || r.body?.errors?.length || !r.body?.featuredBuyingOptions) continue;
      await db.upsertBuyBox(account.id, asin, holdersOf(r.body), now);
      answered.add(asin);
    }
    rows += answered.size;
    unanswered += batch.length - answered.size;
  }
  return { rows, note: `${rows} products checked${unanswered ? `, ${unanswered} not answered by Amazon` : ''}` };
}
