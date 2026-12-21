// Classify one Amazon money line (Finances API v2024-06-19 transaction
// breakdown) into our event_group and category. Pure, no I/O.
//
// Amazon says breakdownType "is an open-ended string; Amazon does not
// publish a closed list of values" (developer-docs.amazon, "Get the latest
// transactions", read 2026-12-21). So we recognise the names we know and
// anything else is reported as UNCLASSIFIED: it is still stored, as
// other_fee (negative) or other_income (positive), and listed by the view
// v_unclassified_fee_types. Nothing is dropped.

export type EventGroup = 'order' | 'refund' | 'service_fee' | 'advertising' | 'storage' | 'adjustment' | 'other';
export type Category =
  | 'principal' | 'tax' | 'shipping' | 'promotion' | 'referral_fee' | 'fba_fulfilment_fee'
  | 'storage_fee' | 'advertising' | 'refund_principal' | 'refund_fee_reversal' | 'other_fee' | 'other_income';

export interface Classification {
  eventGroup: EventGroup;
  category: Category;
  classified: boolean;
}

const norm = (s: string | undefined | null) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Container / grouping names: they do not decide anything on their own.
const CONTAINERS = new Set([
  'sales', 'expenses', 'amazonfees', 'fees', 'fee', 'base', 'amount', 'total', 'charges', 'charge',
  'otheramounts', 'other', 'items',
]);

// Names that settle the category as soon as they are seen (walking from
// the outermost breakdown inwards). A fee keeps its own VAT ("Commission >
// Tax" is part of the referral fee), and a promotion keeps its parts.
const DOMINANT: Record<string, Category> = {
  // referral fee
  commission: 'referral_fee',
  referralfee: 'referral_fee',
  refundcommission: 'referral_fee',
  // FBA fulfilment fees
  fbaperunitfulfillmentfee: 'fba_fulfilment_fee',
  fbaperorderfulfillmentfee: 'fba_fulfilment_fee',
  fbaweightbasedfee: 'fba_fulfilment_fee',
  fbafulfillmentfee: 'fba_fulfilment_fee',
  fbafulfilmentfee: 'fba_fulfilment_fee',
  fulfillmentfee: 'fba_fulfilment_fee',
  fbafees: 'fba_fulfilment_fee',
  // storage
  fbastoragefee: 'storage_fee',
  fbalongtermstoragefee: 'storage_fee',
  storagerenewalbilling: 'storage_fee',
  fbainventorystoragefee: 'storage_fee',
  storagefee: 'storage_fee',
  storageutilizationsurcharge: 'storage_fee',
  fbainventoryaginglongtermstoragefee: 'storage_fee',
  // advertising
  productadspayment: 'advertising',
  productadspaymentevent: 'advertising',
  costofadvertising: 'advertising',
  sponsoredproducts: 'advertising',
  advertising: 'advertising',
  // promotions
  promotion: 'promotion',
  promotions: 'promotion',
  promotiondiscount: 'promotion',
  promotionalrebates: 'promotion',
  shippingpromotion: 'promotion',
  couponredemptionfee: 'other_fee',
  // other known Amazon fees (recognised, but not one of our main categories)
  variableclosingfee: 'other_fee',
  fixedclosingfee: 'other_fee',
  digitalservicesfee: 'other_fee',
  digitalservicesfeefba: 'other_fee',
  shippingchargeback: 'other_fee',
  shippingholdback: 'other_fee',
  subscription: 'other_fee',
  subscriptionfee: 'other_fee',
  fbainboundtransportationfee: 'other_fee',
  fbainboundplacementservicefee: 'other_fee',
  fbaremovalfee: 'other_fee',
  fbadisposalfee: 'other_fee',
  highvolumelistingfee: 'other_fee',
  // listed on developer-docs.amazon "Get the latest transactions" breakdownType table
  csbafee: 'other_fee',
  mpfregulatoryfee: 'other_fee',
  marketplacefacilitatorregulatoryfeeprincipal: 'other_fee',
  ourpriceregulatoryfee: 'other_fee',
};

// Charges to the buyer: a deeper one overrides a shallower one.
const CHARGES: Record<string, Category> = {
  productcharges: 'principal',
  principal: 'principal',
  ourpriceprincipal: 'principal',
  itemprice: 'principal',
  ourprice: 'principal',
  shipping: 'shipping',
  shippingcharge: 'shipping',
  shippingprice: 'shipping',
  shippingchargeprincipal: 'shipping',
  giftwrap: 'shipping',
  giftwrapcharge: 'shipping',
};

const TAX_NAMES = new Set([
  'tax', 'taxes', 'vat', 'ourpricetax', 'shippingtax', 'giftwraptax', 'taxamount',
  'marketplacefacilitatortaxprincipal', 'marketplacefacilitatortaxshipping',
  'marketplacefacilitatorvatprincipal', 'marketplacefacilitatorvatshipping',
  'lowvaluegoodstaxprincipal', 'lowvaluegoodstaxshipping',
]);

const TRANSACTION_GROUPS: Record<string, EventGroup> = {
  shipment: 'order',
  order: 'order',
  orderpayment: 'order',
  refund: 'refund',
  refundorder: 'refund',
  guaranteeclaim: 'refund',
  chargeback: 'refund',
  servicefee: 'service_fee',
  productadspayment: 'advertising',
  advertising: 'advertising',
  adjustment: 'adjustment',
  fbainventoryreimbursement: 'adjustment',
};

/** Transaction types that are money MOVING to the bank (payouts), not income or cost. */
export function isTransferTransaction(transactionType: string | undefined): boolean {
  const t = norm(transactionType);
  return t === 'transfer' || t === 'disbursement' || t === 'transfers' || t === 'disbursements';
}

export function groupForTransaction(transactionType: string | undefined): EventGroup {
  return TRANSACTION_GROUPS[norm(transactionType)] ?? 'other';
}

/**
 * @param transactionType Amazon's transactionType (e.g. Shipment, Refund, ServiceFee)
 * @param path breakdownType names from the outermost to this line, e.g. ["Expenses","AmazonFees","Commission","Base"]
 * @param amount signed amount of this line (money to the seller positive)
 */
export function classify(transactionType: string | undefined, path: string[], amount: number): Classification {
  let group = groupForTransaction(transactionType);
  let dominant: Category | undefined;
  let charge: Category | undefined;
  let sawTax = false;
  let unknown = false;

  const names = path.length > 0 ? path : [transactionType ?? ''];
  for (const raw of names) {
    const n = norm(raw);
    if (n === '' || CONTAINERS.has(n)) continue;
    if (DOMINANT[n]) { dominant = DOMINANT[n]; break; }
    if (CHARGES[n]) {
      // "Shipping > Principal" is the base part of the shipping charge: a
      // plain principal never overrides a more specific charge above it.
      if (!(charge && CHARGES[n] === 'principal')) charge = CHARGES[n];
      continue;
    }
    if (TAX_NAMES.has(n)) { sawTax = true; continue; }
    // the transaction type itself may appear as the only "name"
    if (path.length === 0 && TRANSACTION_GROUPS[n]) continue;
    unknown = true;
  }

  let category: Category;
  let classified = true;
  if (dominant) {
    category = dominant;
  } else if (unknown) {
    category = amount < 0 ? 'other_fee' : 'other_income';
    classified = false;
  } else if (sawTax) {
    category = 'tax';
  } else if (charge) {
    category = charge;
  } else {
    category = amount < 0 ? 'other_fee' : 'other_income';
    classified = false;
  }

  // Refunds: refunded item price, and fees Amazon gives back.
  if (group === 'refund') {
    if (category === 'principal') category = 'refund_principal';
    else if ((category === 'referral_fee' || category === 'fba_fulfilment_fee' || category === 'other_fee')
             && classified && amount > 0) category = 'refund_fee_reversal';
  }

  // Lines that ARE storage or advertising belong to those groups.
  if (category === 'storage_fee') group = 'storage';
  else if (category === 'advertising') group = 'advertising';

  return { eventGroup: group, category, classified };
}
