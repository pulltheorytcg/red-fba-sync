// Database access for the sync. Every statement is parameterised.
//
// Two ways in:
//  * Db.connectAccount (normal, spec 05): DATABASE_URL is ONE account's own
//    login (sync_account_<id>, migration 0011). After connecting the session
//    runs `set role fba_sync`; the database then lets it read only that
//    account's keys and read/write only that account's rows. This object
//    also refuses, before sending anything, any call for another account.
//  * Db.connect (local tests / demo / admin tools): the session switches to
//    service_role and may see every account (the old all-accounts mode).

import pg from 'pg';
import { redactor } from './redact.ts';
import type { OpenSettlementRow } from './jobs/payouts.ts';
import type { Holder } from './jobs/buyBox.ts';

export type Job = 'orders' | 'inventory' | 'finances' | 'payouts' | 'account_health' | 'feedback';

/** One Account Health snapshot (amz_account_health). Rates and statuses exactly as Amazon gives them. */
export interface AccountHealthRow {
  snapshotDate: string; marketplaceId: string | null; accountStatus: string | null;
  ahrStatus: string | null; ahrScore: string | null; ahrFrom: string | null; ahrTo: string | null;
  odrAfnRate: string | null; odrAfnStatus: string | null; odrAfnTarget: string | null; odrAfnOrderCount: number | null;
  odrAfnFrom: string | null; odrAfnTo: string | null;
  odrMfnRate: string | null; odrMfnStatus: string | null; odrMfnTarget: string | null;
  lateShipmentRate: string | null; lateShipmentStatus: string | null; lateShipmentTarget: string | null;
  cancelRate: string | null; cancelStatus: string | null; cancelTarget: string | null;
  validTrackingRate: string | null; validTrackingStatus: string | null; validTrackingTarget: string | null;
  onTimeRate: string | null; onTimeStatus: string | null; onTimeTarget: string | null;
  invoiceDefectRate: string | null; invoiceDefectStatus: string | null; invoiceDefectTarget: string | null;
  policyViolationsCount: number | null; policyViolationsBad: number | null; reportId: string | null;
}

/** One negative / neutral feedback: rating, date and "has a response" ONLY (no comment, email or order id). */
export interface FeedbackRow { feedbackKey: string; feedbackDate: string; rating: number; hasResponse: boolean }

export interface SyncAccount {
  id: number;
  label: string;
  status: string;
  region: string;
  marketplaceId: string;
}

export interface OrderRow {
  amazonOrderId: string; purchaseAt: string; lastUpdateAt: string; orderStatus: string;
  fulfillmentChannel: string | null; salesChannel: string | null; orderTotal: string | null; currency: string | null;
  itemsShipped: number; itemsUnshipped: number; isBusiness: boolean;
  /** town, postcode DISTRICT (never the full postcode) and country only: src/postcode.ts */
  shipCity: string | null; shipDistrict: string | null; shipCountry: string | null;
}

export interface OrderItemRow {
  orderItemId: string; asin: string | null; sellerSku: string | null; title: string | null;
  quantityOrdered: number; quantityShipped: number;
  itemPrice: string | null; itemTax: string | null; shippingPrice: string | null; promotionDiscount: string | null;
  currency: string | null;
}

export interface SnapshotRow {
  snapshotDate: string; asin: string | null; sellerSku: string; fnsku: string | null; productName: string | null;
  fulfillable: number; inboundWorking: number; inboundShipped: number; inboundReceiving: number;
  reserved: number; unfulfillable: number;
}

export interface MoneyLineRow {
  eventKey: string; postedAt: string; eventGroup: string; category: string; isClassified: boolean;
  rawType: string; amazonOrderId: string | null; sellerSku: string | null; asin: string | null;
  quantity: number | null; amount: string; currency: string; financialEventGroupId: string | null;
  transactionId: string | null; transactionStatus: string | null;
}

/** Startup stopped on purpose: a refusal (exit code 2) or nothing to do (exit code 0). The message is plain English and secret-free. */
export class StartupStop extends Error {
  constructor(message: string, readonly exitCode: number) { super(message); this.name = 'StartupStop'; }
}

export const SYNC_GROUP_ROLE = 'fba_sync';
export const SYNC_LOGIN_RE = /^sync_account_([1-9][0-9]*)$/;

export class Db {
  private constructor(
    private readonly client: pg.Client,
    /** 'one-account': a per-account login pinned by the database; 'all-accounts': service_role (local / admin only) */
    readonly mode: 'one-account' | 'all-accounts' = 'all-accounts',
    readonly boundAccountId: number | null = null,
  ) {}

  /**
   * Connect as ONE account's own sync login (spec 05). Checks, in order:
   * the login really is a per-account sync login (not postgres, not a
   * superuser, not service_role); `set role fba_sync` works; the database
   * links the login to an account (my_sync_account_id()); and that account
   * is `expectedAccountId` (SYNC_ACCOUNT_ID). Anything else -> StartupStop.
   */
  static async connectAccount(databaseUrl: string, expectedAccountId: number): Promise<Db> {
    redactor.add(passwordOf(databaseUrl));
    const client = new pg.Client({ connectionString: databaseUrl, application_name: 'fba-tracker-sync' });
    try {
      await client.connect();
    } catch (e) {
      await client.end().catch(() => {});
      throw new Error(`Could not connect to the database: ${redactor.scrub(e)}`);
    }
    try {
      const who = await client.query<{ login: string; superuser: boolean; bypassrls: boolean; group_exists: boolean; member: boolean | null }>(
        `select session_user::text as login, r.rolsuper as superuser, r.rolbypassrls as bypassrls,
                exists (select 1 from pg_catalog.pg_roles g where g.rolname = $1)
                  and pg_catalog.to_regprocedure('public.my_sync_account_id()') is not null as group_exists,
                case when exists (select 1 from pg_catalog.pg_roles g where g.rolname = $1)
                     then pg_catalog.pg_has_role(session_user, $1, 'MEMBER') end as member
           from pg_catalog.pg_roles r where r.rolname = session_user`, [SYNC_GROUP_ROLE]);
      const w = who.rows[0];
      if (!w) throw new StartupStop('Could not identify the database login. Refusing to start.', 2);
      if (!w.group_exists) {
        throw new StartupStop('This database has no per-account sync logins yet (migration 0011 is not applied). Refusing to start.', 2);
      }
      if (w.superuser || w.bypassrls || !SYNC_LOGIN_RE.test(w.login)) {
        throw new StartupStop(
          `DATABASE_URL logs in as "${w.login}", which is not a per-account sync login (sync_account_<id>). ` +
          'A sync server must hold only its own account\'s login, never the main/admin one. Refusing to start. ' +
          '(For local tests only: SYNC_DEV_ALL_ACCOUNTS=1.)', 2);
      }
      if (!w.member) {
        throw new StartupStop(`The login "${w.login}" has been switched off (it is no longer a sync login). Nothing to do.`, 0);
      }
      await client.query(`set role ${pg.escapeIdentifier(SYNC_GROUP_ROLE)}`);
      await client.query(`set time zone 'UTC'`);
      const mine = await client.query<{ id: string | null }>('select public.my_sync_account_id() as id');
      const id = mine.rows[0]?.id === null || mine.rows[0]?.id === undefined ? null : Number(mine.rows[0].id);
      if (id === null) {
        throw new StartupStop(`The login "${w.login}" is not linked to an Amazon account (not set up yet, or switched off). Nothing to do.`, 0);
      }
      if (id !== expectedAccountId) {
        throw new StartupStop(
          `SYNC_ACCOUNT_ID is ${expectedAccountId} but this database login belongs to account ${id}. ` +
          'Fix SYNC_ACCOUNT_ID (or DATABASE_URL) in this server\'s settings. Refusing to start.', 2);
      }
      return new Db(client, 'one-account', id);
    } catch (e) {
      await client.end().catch(() => {});
      if (e instanceof StartupStop) throw e;
      throw new Error(`Could not start the sync for this account: ${redactor.scrub(e)}`);
    }
  }

  /** In one-account mode, refuse (before anything is sent) to work on any other account. The database refuses too. */
  private mine(accountId: number): void {
    if (this.mode === 'one-account' && accountId !== this.boundAccountId) {
      throw new Error(`Refused: this server only syncs account ${this.boundAccountId}, not account ${accountId}.`);
    }
  }

  static async connect(databaseUrl: string, role = 'service_role'): Promise<Db> {
    redactor.add(passwordOf(databaseUrl));
    const client = new pg.Client({ connectionString: databaseUrl, application_name: 'fba-tracker-sync' });
    try {
      await client.connect();
      await client.query(`set role ${pg.escapeIdentifier(role)}`);
      await client.query(`set time zone 'UTC'`);
    } catch (e) {
      await client.end().catch(() => {});
      throw new Error(`Could not connect to the database: ${redactor.scrub(e)}`);
    }
    return new Db(client);
  }

  async close(): Promise<void> { await this.client.end(); }

  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<pg.QueryResult<R>> {
    return this.client.query<R>(sql, params);
  }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    await this.client.query('begin');
    try {
      const out = await fn();
      await this.client.query('commit');
      return out;
    } catch (e) {
      await this.client.query('rollback').catch(() => {});
      throw e;
    }
  }

  /** Accounts to sync: connected ones, plus ones in error (they keep their keys and are retried). */
  async syncableAccounts(onlyId?: number): Promise<SyncAccount[]> {
    if (this.mode === 'one-account') {
      if (onlyId !== undefined) this.mine(onlyId);
      const m = await this.query<{ id: string; label: string; status: string; region: string; marketplace_id: string }>(
        `select id, label, status, region, marketplace_id from public.sync_my_account() where status in ('connected', 'error')`);
      return m.rows.map((x) => ({ id: Number(x.id), label: x.label, status: x.status, region: x.region, marketplaceId: x.marketplace_id }));
    }
    const r = await this.query<{ id: string; label: string; status: string; region: string; marketplace_id: string }>(
      `select id, label, status, region, marketplace_id from public.accounts
        where status in ('connected', 'error') and ($1::bigint is null or id = $1::bigint)
        order by id`, [onlyId ?? null]);
    return r.rows.map((x) => ({ id: Number(x.id), label: x.label, status: x.status, region: x.region, marketplaceId: x.marketplace_id }));
  }

  /** The ONLY way the sync reads Amazon secrets. */
  async credentials(accountId: number): Promise<{ clientId: string; clientSecret: string; refreshToken: string }> {
    this.mine(accountId);
    const r = this.mode === 'one-account'
      ? await this.query<{ client_id: string; client_secret: string; refresh_token: string }>(
        'select client_id, client_secret, refresh_token from public.get_my_account_credentials()')
      : await this.query<{ client_id: string; client_secret: string; refresh_token: string }>(
        'select client_id, client_secret, refresh_token from public.get_account_credentials($1)', [accountId]);
    const row = r.rows[0];
    if (!row) throw new Error(`No stored Amazon keys for account ${accountId}.`);
    redactor.add(row.client_id, row.client_secret, row.refresh_token);
    return { clientId: row.client_id, clientSecret: row.client_secret, refreshToken: row.refresh_token };
  }

  async startRun(accountId: number, job: Job, windowStart: Date | null, windowEnd: Date | null): Promise<number> {
    this.mine(accountId);
    const r = await this.query<{ id: string }>(
      `insert into public.sync_runs (account_id, job, status, window_start, window_end)
       values ($1, $2, 'running', $3, $4) returning id`, [accountId, job, windowStart, windowEnd]);
    return Number(r.rows[0]!.id);
  }

  async updateRunWindow(runId: number, windowStart: Date | null, windowEnd: Date | null): Promise<void> {
    await this.query('update public.sync_runs set window_start = $2, window_end = $3 where id = $1', [runId, windowStart, windowEnd]);
  }

  async finishRun(runId: number, status: 'ok' | 'error', rows: number, error: string | null): Promise<void> {
    await this.query(
      `update public.sync_runs set finished_at = now(), status = $2, rows_upserted = $3, error_message = $4 where id = $1`,
      [runId, status, rows, error === null ? null : redactor.scrub(error)]);
  }

  async cursor(accountId: number, job: Job): Promise<Date | null> {
    this.mine(accountId);
    const r = await this.query<{ cursor_at: Date | null }>(
      'select cursor_at from public.sync_state where account_id = $1 and job = $2', [accountId, job]);
    return r.rows[0]?.cursor_at ?? null;
  }

  async setCursor(accountId: number, job: Job, at: Date): Promise<void> {
    this.mine(accountId);
    await this.query(
      `insert into public.sync_state (account_id, job, cursor_at, updated_at) values ($1, $2, $3, now())
       on conflict (account_id, job) do update set cursor_at = excluded.cursor_at, updated_at = now()`,
      [accountId, job, at]);
  }

  /** Status of a separately-run job: true when `job` has not started for this account in the last `minutes` (database clock). */
  async jobDue(accountId: number, job: Job, minutes: number): Promise<boolean> {
    this.mine(accountId);
    const r = await this.query<{ due: boolean }>(
      `select coalesce(max(started_at) < now() - make_interval(mins => $3::int), true) as due
         from public.sync_runs where account_id = $1 and job = $2`, [accountId, job, minutes]);
    return r.rows[0]?.due ?? true;
  }

  async markAccountOk(accountId: number, at: Date): Promise<void> {
    this.mine(accountId);
    if (this.mode === 'one-account') {
      await this.query('select public.sync_set_my_status(true, $1, null)', [at]);
      return;
    }
    await this.query(
      `update public.accounts set status = 'connected', last_synced_at = $2, last_error = null
        where id = $1 and status in ('connected', 'error')`, [accountId, at]);
  }

  async markAccountError(accountId: number, message: string): Promise<void> {
    this.mine(accountId);
    if (this.mode === 'one-account') {
      await this.query('select public.sync_set_my_status(false, null, $1)', [redactor.scrub(message)]);
      return;
    }
    await this.query(
      `update public.accounts set status = 'error', last_error = $2
        where id = $1 and status in ('connected', 'error')`, [accountId, redactor.scrub(message)]);
  }

  /**
   * When this job was last asked for the account (any outcome), for the
   * once-a-day report jobs: the run's window end (the sync's own clock,
   * set first thing by every report job), else when the run started.
   */
  async lastReportRunAt(accountId: number, job: Job): Promise<Date | null> {
    this.mine(accountId);
    const r = await this.query<{ at: Date | null }>(
      'select max(coalesce(window_end, started_at)) as at from public.sync_runs where account_id = $1 and job = $2', [accountId, job]);
    return r.rows[0]?.at ?? null;
  }

  // ---------------- upserts: return 1 if a row was inserted or changed, 0 if identical ----------------

  async upsertAccountHealth(accountId: number, h: AccountHealthRow): Promise<number> {
    this.mine(accountId);
    const cols = ['snapshot_date', 'marketplace_id', 'account_status', 'ahr_status', 'ahr_score', 'ahr_from', 'ahr_to',
      'odr_afn_rate', 'odr_afn_status', 'odr_afn_target', 'odr_afn_order_count', 'odr_afn_from', 'odr_afn_to',
      'odr_mfn_rate', 'odr_mfn_status', 'odr_mfn_target', 'late_shipment_rate', 'late_shipment_status', 'late_shipment_target',
      'pre_fulfilment_cancel_rate', 'pre_fulfilment_cancel_status', 'pre_fulfilment_cancel_target',
      'valid_tracking_rate', 'valid_tracking_status', 'valid_tracking_target',
      'on_time_delivery_rate', 'on_time_delivery_status', 'on_time_delivery_target',
      'invoice_defect_rate', 'invoice_defect_status', 'invoice_defect_target',
      'policy_violations_count', 'policy_violations_bad', 'report_id'];
    const vals = [h.snapshotDate, h.marketplaceId, h.accountStatus, h.ahrStatus, h.ahrScore, h.ahrFrom, h.ahrTo,
      h.odrAfnRate, h.odrAfnStatus, h.odrAfnTarget, h.odrAfnOrderCount, h.odrAfnFrom, h.odrAfnTo,
      h.odrMfnRate, h.odrMfnStatus, h.odrMfnTarget, h.lateShipmentRate, h.lateShipmentStatus, h.lateShipmentTarget,
      h.cancelRate, h.cancelStatus, h.cancelTarget, h.validTrackingRate, h.validTrackingStatus, h.validTrackingTarget,
      h.onTimeRate, h.onTimeStatus, h.onTimeTarget, h.invoiceDefectRate, h.invoiceDefectStatus, h.invoiceDefectTarget,
      h.policyViolationsCount, h.policyViolationsBad, h.reportId];
    const updatable = cols.filter((c) => c !== 'snapshot_date' && c !== 'report_id');
    const r = await this.query(
      `insert into public.amz_account_health as t (account_id, ${cols.join(', ')})
       values ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
       on conflict (account_id, snapshot_date) do update set
              ${[...updatable, 'report_id'].map((c) => `${c} = excluded.${c}`).join(', ')}, synced_at = now()
        where (${updatable.map((c) => `t.${c}`).join(', ')}) is distinct from (${updatable.map((c) => `excluded.${c}`).join(', ')})`,
      [accountId, ...vals]);
    return r.rowCount ?? 0;
  }

  async upsertFeedback(accountId: number, f: FeedbackRow): Promise<number> {
    this.mine(accountId);
    const r = await this.query(
      `insert into public.amz_seller_feedback as t (account_id, feedback_key, feedback_date, rating, has_response)
       values ($1, $2, $3, $4, $5)
       on conflict (account_id, feedback_key) do update set
              feedback_date = excluded.feedback_date, rating = excluded.rating, has_response = excluded.has_response, synced_at = now()
        where (t.feedback_date, t.rating, t.has_response) is distinct from (excluded.feedback_date, excluded.rating, excluded.has_response)`,
      [accountId, f.feedbackKey, f.feedbackDate, f.rating, f.hasResponse]);
    return r.rowCount ?? 0;
  }

  /** Feedback in [from, to] that Amazon no longer lists (removed by the buyer or by Amazon) is deleted. */
  async deleteFeedbackNotIn(accountId: number, from: string, to: string, keepKeys: string[]): Promise<number> {
    this.mine(accountId);
    const r = await this.query(
      `delete from public.amz_seller_feedback
        where account_id = $1 and feedback_date between $2 and $3 and not (feedback_key = any($4::text[]))`,
      [accountId, from, to, keepKeys]);
    return r.rowCount ?? 0;
  }

  async upsertOrder(accountId: number, o: OrderRow): Promise<number> {
    this.mine(accountId);
    // A location Amazon stops sending later (e.g. on an old order) is kept, not wiped.
    const r = await this.query(
      `insert into public.amz_orders as t (account_id, amazon_order_id, purchase_at, last_update_at, order_status,
              fulfillment_channel, sales_channel, order_total_gbp, currency, number_of_items_shipped,
              number_of_items_unshipped, is_business_order, ship_city, ship_postcode_district, ship_country_code)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       on conflict (account_id, amazon_order_id) do update set
              purchase_at = excluded.purchase_at, last_update_at = excluded.last_update_at,
              order_status = excluded.order_status, fulfillment_channel = excluded.fulfillment_channel,
              sales_channel = excluded.sales_channel, order_total_gbp = excluded.order_total_gbp,
              currency = excluded.currency, number_of_items_shipped = excluded.number_of_items_shipped,
              number_of_items_unshipped = excluded.number_of_items_unshipped,
              is_business_order = excluded.is_business_order,
              ship_city = coalesce(excluded.ship_city, t.ship_city),
              ship_postcode_district = case when excluded.ship_country_code is null then t.ship_postcode_district else excluded.ship_postcode_district end,
              ship_country_code = coalesce(excluded.ship_country_code, t.ship_country_code),
              synced_at = now()
        where (t.purchase_at, t.last_update_at, t.order_status, t.fulfillment_channel, t.sales_channel,
               t.order_total_gbp, t.currency, t.number_of_items_shipped, t.number_of_items_unshipped, t.is_business_order,
               t.ship_city, t.ship_postcode_district, t.ship_country_code)
              is distinct from
              (excluded.purchase_at, excluded.last_update_at, excluded.order_status, excluded.fulfillment_channel,
               excluded.sales_channel, excluded.order_total_gbp, excluded.currency, excluded.number_of_items_shipped,
               excluded.number_of_items_unshipped, excluded.is_business_order,
               coalesce(excluded.ship_city, t.ship_city),
               case when excluded.ship_country_code is null then t.ship_postcode_district else excluded.ship_postcode_district end,
               coalesce(excluded.ship_country_code, t.ship_country_code))`,
      [accountId, o.amazonOrderId, o.purchaseAt, o.lastUpdateAt, o.orderStatus, o.fulfillmentChannel, o.salesChannel,
       o.orderTotal, o.currency, o.itemsShipped, o.itemsUnshipped, o.isBusiness, o.shipCity, o.shipDistrict, o.shipCountry]);
    return r.rowCount ?? 0;
  }

  async upsertOrderItem(accountId: number, amazonOrderId: string, i: OrderItemRow): Promise<number> {
    this.mine(accountId);
    const r = await this.query(
      `insert into public.amz_order_items as t (account_id, amazon_order_id, order_item_id, asin, seller_sku, title,
              quantity_ordered, quantity_shipped, item_price_gbp, item_tax_gbp, shipping_price_gbp,
              promotion_discount_gbp, currency)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       on conflict (account_id, order_item_id) do update set
              amazon_order_id = excluded.amazon_order_id, asin = excluded.asin, seller_sku = excluded.seller_sku,
              title = excluded.title, quantity_ordered = excluded.quantity_ordered,
              quantity_shipped = excluded.quantity_shipped, item_price_gbp = excluded.item_price_gbp,
              item_tax_gbp = excluded.item_tax_gbp, shipping_price_gbp = excluded.shipping_price_gbp,
              promotion_discount_gbp = excluded.promotion_discount_gbp, currency = excluded.currency, synced_at = now()
        where (t.amazon_order_id, t.asin, t.seller_sku, t.title, t.quantity_ordered, t.quantity_shipped,
               t.item_price_gbp, t.item_tax_gbp, t.shipping_price_gbp, t.promotion_discount_gbp, t.currency)
              is distinct from
              (excluded.amazon_order_id, excluded.asin, excluded.seller_sku, excluded.title, excluded.quantity_ordered,
               excluded.quantity_shipped, excluded.item_price_gbp, excluded.item_tax_gbp, excluded.shipping_price_gbp,
               excluded.promotion_discount_gbp, excluded.currency)`,
      [accountId, amazonOrderId, i.orderItemId, i.asin, i.sellerSku, i.title, i.quantityOrdered, i.quantityShipped,
       i.itemPrice, i.itemTax, i.shippingPrice, i.promotionDiscount, i.currency]);
    return r.rowCount ?? 0;
  }

  /** Items Amazon no longer lists on an order are removed (the order itself is kept). */
  async deleteOtherItems(accountId: number, amazonOrderId: string, keepItemIds: string[]): Promise<number> {
    this.mine(accountId);
    const r = await this.query(
      `delete from public.amz_order_items
        where account_id = $1 and amazon_order_id = $2 and not (order_item_id = any($3::text[]))`,
      [accountId, amazonOrderId, keepItemIds]);
    return r.rowCount ?? 0;
  }

  async upsertSnapshot(accountId: number, s: SnapshotRow): Promise<number> {
    this.mine(accountId);
    const r = await this.query(
      `insert into public.amz_inventory_snapshots as t (account_id, snapshot_date, asin, seller_sku, fnsku, product_name,
              fulfillable_qty, inbound_working_qty, inbound_shipped_qty, inbound_receiving_qty, reserved_qty, unfulfillable_qty)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (account_id, snapshot_date, seller_sku) do update set
              asin = excluded.asin, fnsku = excluded.fnsku, product_name = excluded.product_name,
              fulfillable_qty = excluded.fulfillable_qty, inbound_working_qty = excluded.inbound_working_qty,
              inbound_shipped_qty = excluded.inbound_shipped_qty, inbound_receiving_qty = excluded.inbound_receiving_qty,
              reserved_qty = excluded.reserved_qty, unfulfillable_qty = excluded.unfulfillable_qty, synced_at = now()
        where (t.asin, t.fnsku, t.product_name, t.fulfillable_qty, t.inbound_working_qty, t.inbound_shipped_qty,
               t.inbound_receiving_qty, t.reserved_qty, t.unfulfillable_qty)
              is distinct from
              (excluded.asin, excluded.fnsku, excluded.product_name, excluded.fulfillable_qty, excluded.inbound_working_qty,
               excluded.inbound_shipped_qty, excluded.inbound_receiving_qty, excluded.reserved_qty, excluded.unfulfillable_qty)`,
      [accountId, s.snapshotDate, s.asin, s.sellerSku, s.fnsku, s.productName, s.fulfillable, s.inboundWorking,
       s.inboundShipped, s.inboundReceiving, s.reserved, s.unfulfillable]);
    return r.rowCount ?? 0;
  }

  async upsertMoneyLine(accountId: number, m: MoneyLineRow): Promise<number> {
    this.mine(accountId);
    const r = await this.query(
      `insert into public.amz_financial_events as t (account_id, event_key, posted_at, event_group, category, is_classified,
              raw_type, amazon_order_id, seller_sku, asin, quantity, amount_gbp, currency, financial_event_group_id,
              transaction_id, transaction_status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (account_id, event_key) do update set
              posted_at = excluded.posted_at, event_group = excluded.event_group, category = excluded.category,
              is_classified = excluded.is_classified, raw_type = excluded.raw_type,
              amazon_order_id = excluded.amazon_order_id, seller_sku = excluded.seller_sku, asin = excluded.asin,
              quantity = excluded.quantity, amount_gbp = excluded.amount_gbp, currency = excluded.currency,
              financial_event_group_id = excluded.financial_event_group_id, transaction_id = excluded.transaction_id,
              transaction_status = excluded.transaction_status, synced_at = now()
        where (t.posted_at, t.event_group, t.category, t.is_classified, t.raw_type, t.amazon_order_id, t.seller_sku,
               t.asin, t.quantity, t.amount_gbp, t.currency, t.financial_event_group_id, t.transaction_id, t.transaction_status)
              is distinct from
              (excluded.posted_at, excluded.event_group, excluded.category, excluded.is_classified, excluded.raw_type,
               excluded.amazon_order_id, excluded.seller_sku, excluded.asin, excluded.quantity, excluded.amount_gbp,
               excluded.currency, excluded.financial_event_group_id, excluded.transaction_id, excluded.transaction_status)`,
      [accountId, m.eventKey, m.postedAt, m.eventGroup, m.category, m.isClassified, m.rawType, m.amazonOrderId,
       m.sellerSku, m.asin, m.quantity, m.amount, m.currency, m.financialEventGroupId, m.transactionId, m.transactionStatus]);
    return r.rowCount ?? 0;
  }

  async upsertPayout(accountId: number, settlementId: string, payoutDate: string, amount: string,
                     periodStart: string | null, periodEnd: string | null): Promise<string> {
    this.mine(accountId);
    if (this.mode === 'one-account') {
      const m = await this.query<{ result: string }>(
        'select public.sync_upsert_my_payout($1, $2, $3, $4, $5) as result',
        [settlementId, payoutDate, amount, periodStart, periodEnd]);
      return m.rows[0]!.result;
    }
    const r = await this.query<{ result: string }>(
      'select public.upsert_synced_payout($1, $2, $3, $4, $5, $6) as result',
      [accountId, settlementId, payoutDate, amount, periodStart, periodEnd]);
    return r.rows[0]!.result;
  }

  /** True when this login may use the payout functions of migration 0012 (its own-account versions of 0013 in one-account mode). */
  async hasPayoutsPage(): Promise<boolean> {
    const fns = this.mode === 'one-account'
      ? ['public.sync_upsert_my_open_settlement(text, timestamptz, numeric, date, text, timestamptz)',
         'public.sync_clear_my_open_settlements(text[], timestamptz)',
         'public.sync_upsert_my_payout_with_bank(text, date, numeric, date, date, text)']
      : ['public.upsert_open_settlement(bigint, text, timestamptz, numeric, date, text, timestamptz)',
         'public.clear_open_settlements(bigint, text[], timestamptz)',
         'public.upsert_synced_payout_with_bank(bigint, text, date, numeric, date, date, text)'];
    const r = await this.query<{ ok: boolean }>(
      `select bool_and(coalesce(pg_catalog.has_function_privilege(pg_catalog.to_regprocedure(f)::oid, 'EXECUTE'), false)) as ok
         from unnest($1::text[]) f`, [fns]);
    return r.rows[0]?.ok ?? false;
  }

  /** upsertPayout plus the bank ending (4 digits at most); also removes the open settlement this payout replaces. */
  async upsertPayoutWithBank(accountId: number, settlementId: string, payoutDate: string, amount: string,
                             periodStart: string | null, periodEnd: string | null, bankTail: string | null): Promise<string> {
    this.mine(accountId);
    const args = [settlementId, payoutDate, amount, periodStart, periodEnd, bankTail];
    const r = this.mode === 'one-account'
      ? await this.query<{ result: string }>('select public.sync_upsert_my_payout_with_bank($1, $2, $3, $4, $5, $6) as result', args)
      : await this.query<{ result: string }>(
        'select public.upsert_synced_payout_with_bank($1, $2, $3, $4, $5, $6, $7) as result', [accountId, ...args]);
    return r.rows[0]!.result;
  }

  /** An Open settlement as Amazon shows it now: 'inserted', 'updated', 'unchanged', or 'closed' (already a payout, so not kept). */
  async upsertOpenSettlement(accountId: number, o: OpenSettlementRow, fetchedAt: Date): Promise<string> {
    this.mine(accountId);
    const args = [o.groupId, o.startedAt, o.balance, o.transferDate, o.bankTail, fetchedAt];
    const r = this.mode === 'one-account'
      ? await this.query<{ result: string }>('select public.sync_upsert_my_open_settlement($1, $2, $3, $4, $5, $6) as result', args)
      : await this.query<{ result: string }>(
        'select public.upsert_open_settlement($1, $2, $3, $4, $5, $6, $7) as result', [accountId, ...args]);
    return r.rows[0]!.result;
  }

  /** True when a Buy Box check is due: the tables of 0044 are there, this login may write them (0045), and none started in `minutes`. */
  async buyBoxDue(accountId: number, minutes: number, now: Date): Promise<boolean> {
    this.mine(accountId);
    const may = await this.query<{ ok: boolean }>(
      `select coalesce(pg_catalog.has_table_privilege(pg_catalog.to_regclass('public.amz_buy_box'), 'INSERT'), false) as ok`);
    if (!may.rows[0]?.ok) return false;
    const r = await this.query(
      `select 1 from public.amz_buy_box_checks where account_id = $1 and started_at > $2::timestamptz - make_interval(mins => $3) + interval '1 second'`,
      [accountId, now, minutes]);
    return r.rowCount === 0;
  }

  async startBuyBoxCheck(accountId: number, now: Date): Promise<void> {
    this.mine(accountId);
    await this.query(
      `insert into public.amz_buy_box_checks (account_id, started_at) values ($1, $2)
       on conflict (account_id) do update set started_at = excluded.started_at`, [accountId, now]);
  }

  async finishBuyBoxCheck(accountId: number, now: Date, error: string | null): Promise<void> {
    this.mine(accountId);
    await this.query(
      `update public.amz_buy_box_checks set last_error = left($3, 2000), ok_at = case when $3::text is null then $2 else ok_at end
        where account_id = $1`, [accountId, now, error]);
  }

  /** This account's in-stock products (newest stock report), the longest-unchecked first. */
  async asinsForBuyBox(accountId: number, limit: number): Promise<string[]> {
    this.mine(accountId);
    const r = await this.query<{ asin: string }>(
      `select s.asin
         from public.amz_inventory_snapshots s
         left join public.amz_buy_box b on b.account_id = s.account_id and b.asin = s.asin
        where s.account_id = $1 and s.asin ~ '^[A-Z0-9]{10}$'
          and s.snapshot_date = (select max(n.snapshot_date) from public.amz_inventory_snapshots n where n.account_id = $1)
        group by s.asin, b.checked_at
       having sum(s.fulfillable_qty) > 0
        order by b.checked_at nulls first, s.asin
        limit $2`, [accountId, limit]);
    return r.rows.map((x) => x.asin);
  }

  async upsertBuyBox(accountId: number, asin: string, holders: Holder[], checkedAt: Date): Promise<void> {
    this.mine(accountId);
    await this.query(
      `insert into public.amz_buy_box (account_id, asin, holders, checked_at) values ($1, $2, $3::jsonb, $4)
       on conflict (account_id, asin) do update set holders = excluded.holders, checked_at = excluded.checked_at`,
      [accountId, asin, JSON.stringify(holders), checkedAt]);
  }

  /** Forgets open settlements that began in the window just read (from `since`) and that Amazon no longer lists as open. */
  async clearOpenSettlements(accountId: number, keepGroupIds: string[], since: Date): Promise<number> {
    this.mine(accountId);
    const r = this.mode === 'one-account'
      ? await this.query<{ n: number }>('select public.sync_clear_my_open_settlements($1::text[], $2) as n', [keepGroupIds, since])
      : await this.query<{ n: number }>('select public.clear_open_settlements($1, $2::text[], $3) as n', [accountId, keepGroupIds, since]);
    return r.rows[0]!.n;
  }
}

function passwordOf(url: string): string | undefined {
  try { return decodeURIComponent(new URL(url).password) || undefined; } catch { return undefined; }
}
