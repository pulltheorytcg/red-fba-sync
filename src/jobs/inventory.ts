// FBA stock: FBA Inventory API v1 getInventorySummaries, one snapshot per
// account and SKU for today's date (Europe/London). Running twice on the
// same day replaces that day's figures.

import type { GetInventorySummariesResponse, InventorySummary } from '../spapi/types.ts';
import type { SnapshotRow } from '../db.ts';
import { londonDate } from '../money.ts';
import type { JobContext, JobResult } from './common.ts';

export const INVENTORY_PATH = '/fba/inventory/v1/summaries';

export function mapSummary(s: InventorySummary, snapshotDate: string): SnapshotRow | null {
  const sku = s.sellerSku ?? s.fnSku ?? s.asin;
  if (!sku) return null;
  const d = s.inventoryDetails ?? {};
  return {
    snapshotDate,
    asin: s.asin ?? null,
    sellerSku: sku,
    fnsku: s.fnSku ?? null,
    productName: s.productName ?? null,
    fulfillable: d.fulfillableQuantity ?? 0,
    inboundWorking: d.inboundWorkingQuantity ?? 0,
    inboundShipped: d.inboundShippedQuantity ?? 0,
    inboundReceiving: d.inboundReceivingQuantity ?? 0,
    reserved: d.reservedQuantity?.totalReservedQuantity ?? 0,
    unfulfillable: d.unfulfillableQuantity?.totalUnfulfillableQuantity ?? 0,
  };
}

export async function syncInventory(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  const snapshotDate = londonDate(now);
  await ctx.setWindow(null, now);
  let rows = 0;
  let skus = 0;
  let skipped = 0;
  for await (const page of client.pages<GetInventorySummariesResponse>(
    INVENTORY_PATH,
    {
      details: true,
      granularityType: 'Marketplace',
      granularityId: account.marketplaceId,
      marketplaceIds: [account.marketplaceId],
    },
    'nextToken',
    (p) => p.pagination?.nextToken,
  )) {
    rows += await db.tx(async () => {
      let n = 0;
      for (const s of page.payload?.inventorySummaries ?? []) {
        const row = mapSummary(s, snapshotDate);
        if (!row) { skipped++; continue; }
        n += await db.upsertSnapshot(account.id, row);
        skus++;
      }
      return n;
    });
  }
  if (skipped) ctx.log(`  inventory: ${skipped} summaries had no SKU, FNSKU or ASIN and were skipped`);
  await db.setCursor(account.id, 'inventory', now);
  return { rows, note: `${skus} SKUs for ${snapshotDate}` };
}
