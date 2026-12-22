// Response shapes for the Amazon SP-API operations this sync reads.
// Taken from Amazon's published models (selling-partner-api-models on
// GitHub, read 2026-12-21; see API_NOTES.md). Only the fields we use are
// typed; everything else is ignored and NOT stored (in particular buyer,
// names, address lines, phone, full postcode, gift-message and
// customisation data). Of the recipient only town / postcode district /
// country are kept (src/postcode.ts).

// ---------- shared ----------
export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;                       // full URL including query string
  headers: Record<string, string>;
  body?: string;
  /** report document download: return the raw bytes in `bytes` (it may be gzip) */
  binary?: boolean;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;   // lower-case header names
  body: string;
  /** only when the request asked for `binary` */
  bytes?: Uint8Array;
}

/** The HTTP layer is injected so tests and the fixture demo need no network. */
export interface HttpTransport {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export interface LwaTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in: number;
  refresh_token?: string;
}

// ---------- Product Pricing API v2022-05-01: POST .../items/competitiveSummary (getCompetitiveSummary) ----------
export interface CompetitiveSummaryResponse {
  status?: { statusCode?: number };
  body?: {
    asin?: string;
    featuredBuyingOptions?: Array<{
      buyingOptionType?: string;      // only "New" today
      segmentedFeaturedOffers?: Array<{ sellerId?: string; listingPrice?: { amount?: number; currencyCode?: string } }>;
    }>;
    errors?: unknown[];
  };
}

// ---------- Orders API v2026-01-01: GET /orders/2026-01-01/orders (searchOrders) ----------
export interface Money { amount: string; currencyCode: string }   // amount is a decimal string

export interface ProceedsBreakdown {
  type: string;            // ITEM, SHIPPING, GIFT_WRAP, COD_FEE, OTHER, TAX, DISCOUNT (order level also DELIVERY_TIP)
  subtotal: Money;
}

export interface OrderItem {
  orderItemId: string;
  quantityOrdered: number;
  product: { asin?: string; title?: string; sellerSku?: string; price?: { unitPrice?: Money } };
  proceeds?: { proceedsTotal?: Money; breakdowns?: ProceedsBreakdown[] };
  fulfillment?: { quantityFulfilled?: number; quantityUnfulfilled?: number };
}

export interface Order {
  orderId: string;
  createdTime: string;
  lastUpdatedTime: string;
  programs?: string[];
  salesChannel: { channelName: string; marketplaceId?: string; marketplaceName?: string };
  proceeds?: { grandTotal?: Money; breakdowns?: ProceedsBreakdown[] };
  fulfillment?: { fulfillmentStatus: string; fulfilledBy?: string };
  orderItems: OrderItem[];
  /**
   * includedData=RECIPIENT. Only the three fields the sync reads are typed;
   * the model's other fields (name, companyName, addressLine1-3, phone,
   * districtOrCounty, ...) are never read or stored (src/postcode.ts).
   */
  recipient?: { deliveryAddress?: { city?: string; postalCode?: string; countryCode?: string } };
}

export interface SearchOrdersResponse {
  orders: Order[];
  pagination?: { nextToken?: string };
  lastUpdatedBefore?: string;
  createdBefore?: string;
}

// ---------- FBA Inventory API v1: GET /fba/inventory/v1/summaries ----------
export interface InventorySummary {
  asin?: string;
  fnSku?: string;
  sellerSku?: string;
  productName?: string;
  totalQuantity?: number;
  lastUpdatedTime?: string;
  inventoryDetails?: {
    fulfillableQuantity?: number;
    inboundWorkingQuantity?: number;
    inboundShippedQuantity?: number;
    inboundReceivingQuantity?: number;
    reservedQuantity?: { totalReservedQuantity?: number };
    unfulfillableQuantity?: { totalUnfulfillableQuantity?: number };
  };
}

export interface GetInventorySummariesResponse {
  payload?: { granularity: { granularityType?: string; granularityId?: string }; inventorySummaries: InventorySummary[] };
  pagination?: { nextToken?: string };
  errors?: Array<{ code: string; message?: string }>;
}

// ---------- Finances API v2024-06-19: GET /finances/2024-06-19/transactions ----------
export interface FinCurrency { currencyCode?: string; currencyAmount?: number | string }

export interface Breakdown {
  breakdownType?: string;
  breakdownAmount?: FinCurrency;
  breakdowns?: Breakdown[];
}

export interface FinContext {
  contextType?: string;
  asin?: string;
  sku?: string;
  quantityShipped?: number;
  fulfillmentNetwork?: string;
}

export interface FinItem {
  description?: string;
  relatedIdentifiers?: Array<{ itemRelatedIdentifierName?: string; itemRelatedIdentifierValue?: string }>;
  totalAmount?: FinCurrency;
  breakdowns?: Breakdown[];
  contexts?: FinContext[];
}

export interface Transaction {
  sellingPartnerMetadata?: { sellingPartnerId?: string; accountType?: string; marketplaceId?: string };
  relatedIdentifiers?: Array<{ relatedIdentifierName?: string; relatedIdentifierValue?: string }>;
  transactionType?: string;
  transactionId?: string;
  transactionStatus?: string;
  description?: string;
  postedDate?: string;
  totalAmount?: FinCurrency;
  marketplaceDetails?: { marketplaceId?: string; marketplaceName?: string };
  items?: FinItem[];
  contexts?: FinContext[];
  breakdowns?: Breakdown[];
}

export interface ListTransactionsResponse {
  payload?: { nextToken?: string; transactions?: Transaction[] };
  errors?: Array<{ code: string; message?: string }>;
}

// ---------- Finances API v0: GET /finances/v0/financialEventGroups (payouts) ----------
export interface V0Currency { CurrencyCode?: string; CurrencyAmount?: number | string }

export interface FinancialEventGroup {
  FinancialEventGroupId?: string;
  ProcessingStatus?: string;        // Open | Closed
  FundTransferStatus?: string;
  OriginalTotal?: V0Currency;       // for an Open group: the current balance
  ConvertedTotal?: V0Currency;
  FundTransferDate?: string;        // only for closed groups
  FinancialEventGroupStart?: string;
  FinancialEventGroupEnd?: string;
  /**
   * "The account tail of the payment instrument." How many digits Amazon
   * really sends is not documented, so never store, log or pass this on as
   * it is: bankTail() in jobs/payouts.ts keeps the last 4 digits at most.
   */
  AccountTail?: string;
  // TraceId / BeginningBalance exist but are NOT stored
}

export interface ListFinancialEventGroupsResponse {
  payload?: { NextToken?: string; FinancialEventGroupList?: FinancialEventGroup[] };
  errors?: Array<{ code: string; message?: string }>;
}

// ---------- Reports API v2021-06-30 (model reports_2021-06-30.json, read 2026-12-21) ----------
// POST /reports/2021-06-30/reports (createReport) -> 202 { reportId }
// GET  /reports/2021-06-30/reports/{reportId} (getReport)
// GET  /reports/2021-06-30/documents/{reportDocumentId} (getReportDocument)
export interface CreateReportResponse { reportId?: string }

export type ReportProcessingStatus = 'CANCELLED' | 'DONE' | 'FATAL' | 'IN_PROGRESS' | 'IN_QUEUE';

export interface ReportInfo {
  reportId?: string;
  reportType?: string;
  processingStatus?: ReportProcessingStatus | string;
  reportDocumentId?: string;
  createdTime?: string;
}

export interface ReportDocumentInfo {
  reportDocumentId?: string;
  url?: string;                     // presigned, expires after 5 minutes
  compressionAlgorithm?: string;    // GZIP or absent
}

// ---------- GET_V2_SELLER_PERFORMANCE_REPORT (schema accountHealthReport-2020-11-18) ----------
// Only the fields stored in amz_account_health are typed.
export interface DateRange { reportingDateFrom?: string; reportingDateTo?: string }
export interface RateMetric {
  reportingDateRange?: DateRange;
  status?: string;            // GOOD | BAD | NONE
  rate?: number | string;
  targetValue?: number | string;
  targetCondition?: string;
  orderCount?: number;
}
export interface ListingViolationMetric { reportingDateRange?: DateRange; defectsCount?: number; status?: string }
export interface PerformanceMetrics {
  marketplaceId?: string;
  accountHealthRating?: {
    ahrStatus?: string;                    // in the schema's "required" list and Amazon's docs
    accountHealthRatingStatus?: string;    // the property the schema actually defines (GREAT | WARNED)
    ahrScore?: number | string;            // listed in Amazon's docs, not in the 2020-11-18 schema
    reportingDateRange?: DateRange;
  };
  orderDefectRate?: { afn?: RateMetric; mfn?: RateMetric };
  lateShipmentRate?: RateMetric;
  preFulfillmentCancellationRate?: RateMetric;
  validTrackingRate?: RateMetric;
  onTimeDeliveryRate?: RateMetric;
  invoiceDefectRate?: RateMetric;
  [listingLevelViolation: string]: unknown;
}
export interface AccountHealthDocument {
  accountStatuses?: Array<{ marketplaceId?: string; status?: string }>;
  performanceMetrics?: PerformanceMetrics[];
}
