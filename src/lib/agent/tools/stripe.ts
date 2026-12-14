import { z } from 'zod';
import { ToolApiError } from '@/lib/dashboards/data-sources/tool-failure';
import { connectorFetch, connectorSecret } from '../connectors/settings';
import type { ConnectorSettings } from '../connectors/types';

// Read-only Stripe: coupon settings and discount end dates, which the
// warehouse's Stripe sync doesn't carry. Every request is a GET, and
// only a restricted key (rk_…) is accepted: a secret key (sk_…) can write, so
// it is refused before any request rather than trusted to be used read-only.

export const STRIPE_API_URL = 'https://api.stripe.com';
// Pinned so the wire shapes below hold: discount.coupon is a full object here
// (later versions move it to discount.source.coupon).
export const STRIPE_API_VERSION = '2024-06-20';

const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
const DEFAULT_COUPON_LIMIT = 100;
const MAX_COUPON_LIMIT = 1000;
// Ceiling on subscription pages a coupon scan walks: 20 * 100 = 2000 subscriptions.
// Past that the result is reported as partial rather than silently truncated.
const MAX_SCAN_PAGES = 20;
const MAX_CUSTOMERS_PER_EMAIL = 10;

const SUBSCRIPTION_STATUSES = ['active', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'trialing', 'paused', 'all'] as const;

export function isStripeHost(host: string): boolean {
  return host === 'api.stripe.com';
}

async function getApiKey(settings: ConnectorSettings<'stripe'>): Promise<string> {
  const key = await connectorSecret(settings, (c) => c.apiKeyRef, 'STRIPE_RESTRICTED_KEY');
  if (!key.startsWith('rk_')) {
    throw new Error('The Stripe key must be a restricted key (rk_live_… or rk_test_…) with read-only permissions. A secret key (sk_…) can write, so it is refused.');
  }
  return key;
}

type Params = Array<[string, string]>;

async function stripeGet<T>(settings: ConnectorSettings<'stripe'>, path: string, params: Params = []): Promise<T> {
  const apiKey = await getApiKey(settings);
  const query = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const response = await connectorFetch(settings, isStripeHost)(`${STRIPE_API_URL}${path}${query ? `?${query}` : ''}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, 'Stripe-Version': STRIPE_API_VERSION },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new ToolApiError(`Stripe API ${response.status} ${response.statusText}: ${body.slice(0, 500)}`, response.status);
  }
  return (await response.json()) as T;
}

// ── Stripe wire types (only the fields we project) ───────────────────

type Coupon = {
  id: string;
  name?: string | null;
  duration: 'forever' | 'once' | 'repeating';
  duration_in_months?: number | null;
  percent_off?: number | null;
  amount_off?: number | null;
  currency?: string | null;
  redeem_by?: number | null;
  max_redemptions?: number | null;
  times_redeemed?: number;
  valid?: boolean;
  created?: number;
  metadata?: Record<string, string>;
};

type Discount = {
  id: string;
  coupon: Coupon;
  customer?: string | null;
  subscription?: string | null;
  promotion_code?: string | null;
  start: number;
  end?: number | null;
};

type Subscription = {
  id: string;
  customer: string;
  status: string;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  current_period_end?: number;
  discounts?: Array<Discount | string>;
  items?: { data?: Array<{ price?: { id?: string; nickname?: string | null; lookup_key?: string | null; product?: string } }> };
};

type Customer = { id: string; deleted?: boolean; discount?: Discount | null };

type List<T> = { data: T[]; has_more: boolean };

// ── Projections ──────────────────────────────────────────────────────

const iso = (seconds?: number | null) => (typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null);

/**
 * When a discount stops applying. Stripe leaves `end` null for both a
 * `forever` coupon and a `once` one, so a null end date alone doesn't mean
 * it never expires: the coupon's duration says which.
 */
function discountExpiry(coupon: Coupon, end?: number | null): string {
  if (coupon.duration === 'forever') return 'never';
  if (coupon.duration === 'once') return 'after_one_invoice';
  return iso(end) ?? 'unknown';
}

function couponExpiry(coupon: Coupon): string {
  if (coupon.duration === 'forever') return 'never';
  if (coupon.duration === 'once') return 'after_one_invoice';
  return coupon.duration_in_months ? `${coupon.duration_in_months} months after it is applied` : 'unknown';
}

function projectCoupon(coupon: Coupon) {
  return {
    id: coupon.id,
    name: coupon.name ?? null,
    duration: coupon.duration,
    duration_in_months: coupon.duration_in_months ?? null,
    discount_expires: couponExpiry(coupon),
    percent_off: coupon.percent_off ?? null,
    // In the currency's smallest unit (cents for USD), as Stripe reports it.
    amount_off: coupon.amount_off ?? null,
    currency: coupon.currency ?? null,
    redeem_by: iso(coupon.redeem_by),
    max_redemptions: coupon.max_redemptions ?? null,
    times_redeemed: coupon.times_redeemed ?? null,
    valid: coupon.valid ?? null,
    created: iso(coupon.created),
    metadata: coupon.metadata ?? {},
  };
}

function projectDiscount(discount: Discount, subscription?: Subscription) {
  return {
    discount_id: discount.id,
    applied_to: subscription ? 'subscription' : 'customer',
    subscription: subscription?.id ?? discount.subscription ?? null,
    subscription_status: subscription?.status ?? null,
    customer: subscription?.customer ?? discount.customer ?? null,
    coupon_id: discount.coupon.id,
    coupon_name: discount.coupon.name ?? null,
    duration: discount.coupon.duration,
    duration_in_months: discount.coupon.duration_in_months ?? null,
    percent_off: discount.coupon.percent_off ?? null,
    amount_off: discount.coupon.amount_off ?? null,
    currency: discount.coupon.currency ?? null,
    start: iso(discount.start),
    end: iso(discount.end),
    expires: discountExpiry(discount.coupon, discount.end),
    promotion_code: discount.promotion_code ?? null,
    price_ids: (subscription?.items?.data ?? []).map((item) => item.price?.id).filter(Boolean),
  };
}

/** A subscription's discounts, expanded (an unexpanded id is skipped: every call here expands them). */
function discountsOf(subscription: Subscription): Discount[] {
  return (subscription.discounts ?? []).filter((d): d is Discount => typeof d === 'object' && d !== null);
}

// ── Tool definitions ─────────────────────────────────────────────────

export const listStripeCouponsSchema = z.object({
  limit: z.number().optional(),
});

export const getStripeCouponSchema = z.object({
  coupon: z.string().trim().min(1),
});

export const listStripeDiscountsSchema = z
  .object({
    customer: z.string().trim().min(1).optional(),
    customer_email: z.string().trim().min(1).optional(),
    subscription: z.string().trim().min(1).optional(),
    coupon: z.string().trim().min(1).optional(),
    status: z.enum(SUBSCRIPTION_STATUSES).optional(),
  })
  .refine((a) => a.customer || a.customer_email || a.subscription || a.coupon, 'Pass customer, customer_email, subscription or coupon');

const EXPIRES_NOTE =
  'Each discount\'s `expires` is "never" (a forever coupon), "after_one_invoice" (a once coupon), or the ISO end date (a repeating coupon). Stripe sets no end date for forever or once coupons, so never read a null `end` as "never expires": read `expires`.';

export const stripeTools = [
  {
    name: 'list_stripe_coupons',
    description:
      'List coupons from Stripe with their authoritative settings: duration (forever / once / repeating), duration_in_months, percent_off or amount_off, redeem_by, redemption counts, validity and metadata. Use when the user asks which coupons exist, how a coupon is set up, or whether a coupon\'s discount ever expires — the warehouse doesn\'t carry these settings. Read-only.',
    input_schema: {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: `Max coupons to return (1-${MAX_COUPON_LIMIT}). Default ${DEFAULT_COUPON_LIMIT}, newest first.` },
      },
      required: [],
    },
  },
  {
    name: 'get_stripe_coupon',
    description: 'Fetch one Stripe coupon by id, with the same settings list_stripe_coupons returns. Read-only.',
    input_schema: {
      type: 'object' as const,
      properties: {
        coupon: { type: 'string', description: 'The coupon id, e.g. "PRO50".' },
      },
      required: ['coupon'],
    },
  },
  {
    name: 'list_stripe_discounts',
    description:
      'List the discounts applied in Stripe, with each one\'s coupon, start and end date. Use for "when does this customer\'s discount end", "which subscriptions carry coupon X and until when", or to tell discounts that never expire from ones whose end date the warehouse doesn\'t show.\n\n' +
      'Pass at least one of `subscription` (sub_…), `customer` (cus_…), `customer_email`, or `coupon`. A customer or email also returns a discount set on the customer itself. ' +
      'Only subscription- and customer-level discounts are covered: a discount set on a single subscription item is not listed. ' +
      `With only \`coupon\`, subscriptions are scanned (up to ${MAX_SCAN_PAGES * PAGE_SIZE}); \`complete: false\` means the scan stopped early and the list is partial — narrow with \`status\`. ` +
      'Optional `status` filters subscriptions; unset, Stripe returns every status except canceled.\n\n' +
      EXPIRES_NOTE +
      ' Read-only.',
    input_schema: {
      type: 'object' as const,
      properties: {
        subscription: { type: 'string', description: 'A subscription id (sub_…).' },
        customer: { type: 'string', description: 'A customer id (cus_…).' },
        customer_email: { type: 'string', description: "A customer's email; every Stripe customer with it is included. Stripe matches it exactly and case-sensitively, so no customer found can mean a differently-cased address, not no discount." },
        coupon: { type: 'string', description: 'Only discounts from this coupon id.' },
        status: { type: 'string', enum: [...SUBSCRIPTION_STATUSES], description: 'Subscription status to include. Unset: all but canceled.' },
      },
      required: [],
    },
  },
];

// ── Execution ────────────────────────────────────────────────────────

export async function executeListStripeCoupons(args: z.infer<typeof listStripeCouponsSchema>, settings: ConnectorSettings<'stripe'>) {
  const limit = Math.max(1, Math.min(MAX_COUPON_LIMIT, Math.floor(args.limit ?? DEFAULT_COUPON_LIMIT)));
  const coupons: Coupon[] = [];
  let after: string | undefined;
  let hasMore = true;
  while (hasMore && coupons.length < limit) {
    const params: Params = [['limit', String(Math.min(PAGE_SIZE, limit - coupons.length))]];
    if (after) params.push(['starting_after', after]);
    const page = await stripeGet<List<Coupon>>(settings, '/v1/coupons', params);
    coupons.push(...page.data);
    hasMore = page.has_more && page.data.length > 0;
    after = page.data.at(-1)?.id;
  }
  return { success: true, count: coupons.length, has_more: hasMore, coupons: coupons.map(projectCoupon) };
}

export async function executeGetStripeCoupon(args: z.infer<typeof getStripeCouponSchema>, settings: ConnectorSettings<'stripe'>) {
  const coupon = await stripeGet<Coupon>(settings, `/v1/coupons/${encodeURIComponent(args.coupon)}`);
  return { success: true, coupon: projectCoupon(coupon) };
}

/** Walks /v1/subscriptions with discounts expanded, up to MAX_SCAN_PAGES pages. */
async function scanSubscriptions(settings: ConnectorSettings<'stripe'>, filters: Params): Promise<{ subscriptions: Subscription[]; complete: boolean }> {
  const subscriptions: Subscription[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_SCAN_PAGES; page++) {
    const params: Params = [...filters, ['limit', String(PAGE_SIZE)], ['expand[]', 'data.discounts']];
    if (after) params.push(['starting_after', after]);
    const json = await stripeGet<List<Subscription>>(settings, '/v1/subscriptions', params);
    subscriptions.push(...json.data);
    after = json.data.at(-1)?.id;
    if (!json.has_more || !after) return { subscriptions, complete: true };
  }
  return { subscriptions, complete: false };
}

export async function executeListStripeDiscounts(args: z.infer<typeof listStripeDiscountsSchema>, settings: ConnectorSettings<'stripe'>) {
  const statusFilter: Params = args.status ? [['status', args.status]] : [];
  const rows: ReturnType<typeof projectDiscount>[] = [];
  let complete = true;

  if (args.subscription) {
    const subscription = await stripeGet<Subscription>(settings, `/v1/subscriptions/${encodeURIComponent(args.subscription)}`, [['expand[]', 'discounts']]);
    rows.push(...discountsOf(subscription).map((d) => projectDiscount(d, subscription)));
  } else if (args.customer || args.customer_email) {
    const customers: Customer[] = [];
    if (args.customer) {
      customers.push(await stripeGet<Customer>(settings, `/v1/customers/${encodeURIComponent(args.customer)}`));
    } else {
      const found = await stripeGet<List<Customer>>(settings, '/v1/customers', [['email', args.customer_email!], ['limit', String(MAX_CUSTOMERS_PER_EMAIL)]]);
      customers.push(...found.data);
      if (found.has_more) complete = false;
    }
    for (const customer of customers.filter((c) => !c.deleted)) {
      if (customer.discount) rows.push(projectDiscount(customer.discount));
      const scan = await scanSubscriptions(settings, [['customer', customer.id], ...statusFilter]);
      if (!scan.complete) complete = false;
      for (const subscription of scan.subscriptions) rows.push(...discountsOf(subscription).map((d) => projectDiscount(d, subscription)));
    }
  } else {
    const scan = await scanSubscriptions(settings, statusFilter);
    complete = scan.complete;
    for (const subscription of scan.subscriptions) rows.push(...discountsOf(subscription).map((d) => projectDiscount(d, subscription)));
  }

  const discounts = args.coupon ? rows.filter((r) => r.coupon_id === args.coupon) : rows;
  return {
    success: true,
    count: discounts.length,
    complete,
    ...(complete
      ? {}
      : {
          truncation_note: `The scan stopped at its limit (${MAX_SCAN_PAGES * PAGE_SIZE} subscriptions, or ${MAX_CUSTOMERS_PER_EMAIL} customers per email), so this list is partial. Narrow it with status, customer or subscription.`,
        }),
    expires_note: EXPIRES_NOTE,
    discounts,
  };
}
