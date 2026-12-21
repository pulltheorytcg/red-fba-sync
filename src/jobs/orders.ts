// Orders: Orders API v2026-01-01 searchOrders, orders updated in the window.
// Items come inside each order (the separate getOrderItems call was v0 only).
// includedData asks for PROCEEDS, FULFILLMENT and RECIPIENT. RECIPIENT is
// needed for the Live page map: from the delivery address ONLY the town,
// the postcode district (e.g. "M14", never the full postcode) and the
// country are kept (src/postcode.ts, spec 04 privacy rule). Amazon returns
// city / postalCode (outside the US) / countryCode without any restricted
// role; this app has none, so names and address lines are not even sent
// to it. BUYER is never requested.

import type { Order, OrderItem, ProceedsBreakdown, SearchOrdersResponse } from '../spapi/types.ts';
import type { OrderItemRow, OrderRow } from '../db.ts';
import { penceToString, toPence, iso } from '../money.ts';
import { shipTo } from '../postcode.ts';
import { personalAddressValues, redactor } from '../redact.ts';
import { firstStart, windowEnd, MINUTE, type JobContext, type JobResult } from './common.ts';

export const ORDERS_PATH = '/orders/2026-01-01/orders';
const OVERLAP_MS = 10 * MINUTE;
/** Datasets asked for. Never BUYER (see the header). */
export const ORDERS_INCLUDED_DATA = ['PROCEEDS', 'FULFILLMENT', 'RECIPIENT'];

function sumType(breakdowns: ProceedsBreakdown[] | undefined, type: string): { amount: string | null; currency: string | null } {
  let pence: number | null = null;
  let currency: string | null = null;
  for (const b of breakdowns ?? []) {
    if (b.type !== type) continue;
    const p = toPence(b.subtotal?.amount);
    if (p === null) continue;
    pence = (pence ?? 0) + p;
    currency = currency ?? b.subtotal.currencyCode ?? null;
  }
  return { amount: pence === null ? null : penceToString(pence), currency };
}

export function mapOrderItem(i: OrderItem): OrderItemRow {
  const br = i.proceeds?.breakdowns;
  const item = sumType(br, 'ITEM');
  const tax = sumType(br, 'TAX');
  const ship = sumType(br, 'SHIPPING');
  const disc = sumType(br, 'DISCOUNT');
  return {
    orderItemId: i.orderItemId,
    asin: i.product?.asin ?? null,
    sellerSku: i.product?.sellerSku ?? null,
    title: i.product?.title ?? null,
    quantityOrdered: i.quantityOrdered ?? 0,
    quantityShipped: i.fulfillment?.quantityFulfilled ?? 0,
    itemPrice: item.amount,
    itemTax: tax.amount,
    shippingPrice: ship.amount,
    promotionDiscount: disc.amount,
    currency: item.currency ?? i.proceeds?.proceedsTotal?.currencyCode ?? tax.currency ?? null,
  };
}

// Deliberately reads only the fields below. buyer, packages, gift messages
// and customisations are never read; of the recipient, only what shipTo()
// returns (town, postcode district, country). Nothing else is stored.
export function mapOrder(o: Order): { order: OrderRow; items: OrderItemRow[] } {
  const items = (o.orderItems ?? []).map(mapOrderItem);
  const total = toPence(o.proceeds?.grandTotal?.amount);
  const where = shipTo(o.recipient?.deliveryAddress);
  return {
    order: {
      amazonOrderId: o.orderId,
      purchaseAt: o.createdTime,
      lastUpdateAt: o.lastUpdatedTime,
      orderStatus: o.fulfillment?.fulfillmentStatus ?? 'UNKNOWN',
      fulfillmentChannel: o.fulfillment?.fulfilledBy ?? null,
      salesChannel: o.salesChannel?.marketplaceName ?? o.salesChannel?.channelName ?? null,
      orderTotal: total === null ? null : penceToString(total),
      currency: o.proceeds?.grandTotal?.currencyCode ?? items.find((i) => i.currency)?.currency ?? null,
      itemsShipped: (o.orderItems ?? []).reduce((s, i) => s + (i.fulfillment?.quantityFulfilled ?? 0), 0),
      itemsUnshipped: (o.orderItems ?? []).reduce((s, i) => s + (i.fulfillment?.quantityUnfulfilled ?? 0), 0),
      isBusiness: (o.programs ?? []).includes('AMAZON_BUSINESS'),
      shipCity: where.city,
      shipDistrict: where.district,
      shipCountry: where.country,
    },
    items,
  };
}

export async function syncOrders(ctx: JobContext): Promise<JobResult> {
  const { db, client, account, now } = ctx;
  const cursor = await db.cursor(account.id, 'orders');
  const after = cursor ? new Date(cursor.getTime() - OVERLAP_MS) : firstStart(now, ctx.initialDays);
  const before = windowEnd(now);
  await ctx.setWindow(after, before);

  let rows = 0;
  let orders = 0;
  for await (const page of client.pages<SearchOrdersResponse>(
    ORDERS_PATH,
    {
      marketplaceIds: [account.marketplaceId],
      lastUpdatedAfter: iso(after),
      lastUpdatedBefore: iso(before),
      includedData: ORDERS_INCLUDED_DATA,
      maxResultsPerPage: 100,
    },
    'paginationToken',
    (p) => p.pagination?.nextToken,
  )) {
    rows += await db.tx(async () => {
      let n = 0;
      for (const o of page.orders ?? []) {
        // whatever personal data Amazon sent can never reach a log, an error or sync_runs
        redactor.add(...personalAddressValues((o as { recipient?: { deliveryAddress?: unknown } }).recipient?.deliveryAddress));
        const { order, items } = mapOrder(o);
        n += await db.upsertOrder(account.id, order);
        for (const it of items) n += await db.upsertOrderItem(account.id, order.amazonOrderId, it);
        n += await db.deleteOtherItems(account.id, order.amazonOrderId, items.map((i) => i.orderItemId));
        orders++;
      }
      return n;
    });
  }
  await db.setCursor(account.id, 'orders', before);
  return { rows, note: `${orders} orders read` };
}
