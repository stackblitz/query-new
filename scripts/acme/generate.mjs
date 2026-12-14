#!/usr/bin/env node
/**
 * Acme Freight: a fictional freight forwarder's Snowflake warehouse, for the
 * generic eval pack and for anyone reproducing it.
 *
 *   node scripts/acme/generate.mjs          # write data/*.csv, setup.sql, verify.sql, data.sha256
 *   node scripts/acme/generate.mjs --check  # exit 1 if setup.sql, verify.sql or data.sha256 is stale
 *
 * Everything is a function of SEED and the fixed date range below, never the
 * clock, so a rerun produces byte-identical files and eval answers don't drift
 * with the calendar. The RNG and the arithmetic use integers, +, -, *, / and
 * Math.floor/round/sqrt only: IEEE 754 fixes their results, so they don't vary
 * by platform or Node version the way Math.log or Math.sin may.
 *
 * The CSVs are not committed (about 20 MB); data.sha256 is, and
 * packs/acme/acme-pack.test.ts fails when the generator's output stops
 * matching it or setup.sql / verify.sql. Setup steps: packs/acme/warehouse/README.md.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEED = 20250101;
const DAY = 86_400_000;
const day = (iso) => Date.parse(iso + 'T00:00:00Z') / DAY;
const iso = (d) => new Date(d * DAY).toISOString().slice(0, 10);
/** Facts cover START..END; END is the "as of" date: nothing after it has happened. */
export const START = '2025-01-01';
export const END = '2026-09-30';
const START_D = day(START);
const END_D = day(END);
/** Shipments booked in December 2024 are kept so January 2025's deliveries are complete. */
const BOOKINGS_FROM_D = day('2024-12-01');
const HISTORY_FROM_D = day('2023-01-01');
const CALENDAR_TO_D = day('2026-12-31');
const LEGACY_CUTOVER_D = day('2025-07-01');

export const DATABASE = 'ACME_FREIGHT';
export const READER_ROLE = 'ACME_QUERY_RO';

// ---------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------

/** mulberry32: 32-bit state, uniform [0, 1). */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (list) => list[Math.floor(next() * list.length)];
  /** pairs: [value, weight][] */
  const weighted = (pairs) => {
    const total = pairs.reduce((s, [, w]) => s + w, 0);
    let r = next() * total;
    for (const [value, w] of pairs) if ((r -= w) < 0) return value;
    return pairs.at(-1)[0];
  };
  return { next, int, pick, weighted, chance: (p) => next() < p };
}

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

const REGIONS = {
  NA: { weight: 45, countries: { US: ['Chicago', 'Dallas', 'Atlanta', 'Los Angeles', 'Newark', 'Memphis'], CA: ['Toronto', 'Vancouver'], MX: ['Monterrey'] } },
  EMEA: { weight: 30, countries: { DE: ['Hamburg', 'Frankfurt'], NL: ['Rotterdam'], GB: ['Felixstowe', 'Manchester'], FR: ['Lyon'], PL: ['Poznan'] } },
  APAC: { weight: 17, countries: { CN: ['Shanghai', 'Shenzhen'], SG: ['Singapore'], JP: ['Yokohama'], AU: ['Sydney'], IN: ['Mumbai'] } },
  LATAM: { weight: 8, countries: { BR: ['Santos', 'Sao Paulo'], CL: ['Valparaiso'], CO: ['Bogota'] } },
};
export const REGION_NAMES = Object.keys(REGIONS);
/**
 * Freight by city, relative: [outbound, inbound]. Ports and factories ship out, distribution hubs
 * take in, so a lane's two directions differ and the busiest lanes run from the big ports inland.
 */
const HUBS = {
  Chicago: [12, 40], Dallas: [10, 22], Atlanta: [8, 18], 'Los Angeles': [40, 14], Newark: [20, 12], Memphis: [6, 16],
  Toronto: [8, 10], Vancouver: [8, 4], Monterrey: [10, 4],
  Hamburg: [16, 10], Frankfurt: [6, 12], Rotterdam: [20, 8], Felixstowe: [8, 4], Manchester: [4, 8], Lyon: [3, 5], Poznan: [5, 4],
  Shanghai: [24, 8], Shenzhen: [18, 6], Singapore: [10, 6], Yokohama: [8, 6], Sydney: [3, 6], Mumbai: [5, 5],
  Santos: [8, 3], 'Sao Paulo': [5, 8], Valparaiso: [4, 2], Bogota: [2, 4],
};
/**
 * Landmass by country: domestic modes (truck and rail) only run between cities on the same one.
 * Trucks cross the Channel (GB) by tunnel or ferry and the Andes (BR-CL) by road; JP, AU, IN,
 * SG and CO have no road link to another country here, so they ship abroad by ocean or air.
 */
const LANDMASS = {
  US: 'North America', CA: 'North America', MX: 'North America',
  DE: 'Europe', NL: 'Europe', GB: 'Europe', FR: 'Europe', PL: 'Europe',
  CN: 'China', SG: 'Singapore', JP: 'Japan', AU: 'Australia', IN: 'India',
  BR: 'South America', CL: 'South America', CO: 'Colombia',
};
/** Every city of a region with its country, in REGIONS order. */
const regionCities = (region) =>
  Object.entries(REGIONS[region].countries).flatMap(([country, cities]) => cities.map((city) => ({ region, country, city })));
export const SEGMENTS = ['SMB', 'Mid-Market', 'Enterprise'];
const SEGMENT_WEIGHTS = { SMB: 60, 'Mid-Market': 30, Enterprise: 10 };
const INDUSTRIES = ['Retail', 'Food & Beverage', 'Automotive', 'Electronics', 'Chemicals', 'Apparel', 'Industrial Equipment', 'Healthcare'];
const SALES_OWNERS = ['Dana Whitfield', 'Marco Ruiz', 'Priya Natarajan', 'Tom Becker', 'Aiko Sato', 'Lena Novak', 'Sam Okafor', 'Grace Liu'];

/**
 * Service modes: domestic modes stay on the origin's landmass, ocean and air go to another one. Rates in
 * cents. onTime is the range of carriers' on-time targets: ocean schedules slip on port congestion
 * and blank sailings, so ocean is the least punctual mode by design, not by the draw of the seed.
 */
const MODES = {
  Truckload: { code: 'TL', weight: 40, domestic: true, km: [200, 2500], kg: [8000, 20000], perKm: 180, perKg: 1, costPct: 84, transit: [1, 4], onTime: [82, 97] },
  LTL: { code: 'LTL', weight: 30, domestic: true, km: [100, 1800], kg: [200, 4000], perKm: 25, perKg: 15, costPct: 78, transit: [2, 6], onTime: [82, 97] },
  Intermodal: { code: 'IMDL', weight: 10, domestic: true, km: [800, 3500], kg: [10000, 22000], perKm: 130, perKg: 1, costPct: 82, transit: [4, 8], onTime: [82, 97] },
  Ocean: { code: 'OCN', weight: 12, domestic: false, km: [5000, 20000], kg: [5000, 25000], perKm: 20, perKg: 8, costPct: 86, transit: [18, 40], onTime: [70, 86] },
  Air: { code: 'AIR', weight: 8, domestic: false, km: [1000, 12000], kg: [50, 2000], perKm: 10, perKg: 450, costPct: 80, transit: [1, 4], onTime: [82, 97] },
};
export const MODE_NAMES = Object.keys(MODES);
const STATUS_CODES = { booked: 'BK', in_transit: 'IT', delivered: 'DL', cancelled: 'CX' };

/** Acme Connect, the shipment-visibility subscription: list MRR in cents. */
const PLANS = { Starter: 40_000, Growth: 150_000, Enterprise: 600_000 };
const PLAN_ORDER = ['Starter', 'Growth', 'Enterprise'];
const PLAN_BY_SEGMENT = {
  SMB: [['Starter', 80], ['Growth', 20]],
  'Mid-Market': [['Starter', 20], ['Growth', 70], ['Enterprise', 10]],
  Enterprise: [['Growth', 20], ['Enterprise', 80]],
};
/** Monthly churn hazard per segment, in basis points. */
const ACCOUNT_CHURN_BP = { SMB: 200, 'Mid-Market': 100, Enterprise: 40 };
const SHIPMENTS_PER_MONTH = { SMB: 1.5, 'Mid-Market': 6, Enterprise: 20 };
/** Shipping volume by calendar month (peak season Sep-Nov). */
const SEASONALITY = [0.9, 0.85, 1, 1, 1.02, 1, 0.95, 1, 1.08, 1.12, 1.15, 0.95];
const PAYMENT_TERMS_DAYS = { SMB: 30, 'Mid-Market': 45, Enterprise: 45 };

const US_HOLIDAYS = new Set([
  '2025-01-01', '2025-05-26', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25',
  '2026-01-01', '2026-05-25', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
]);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// ---------------------------------------------------------------------------
// Date helpers (UTC day numbers)
// ---------------------------------------------------------------------------

const ymd = (d) => {
  const t = new Date(d * DAY);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() };
};
const monthStart = (d) => {
  const { y, m } = ymd(d);
  return Date.UTC(y, m, 1) / DAY;
};
const nextMonth = (d) => {
  const { y, m } = ymd(d);
  return Date.UTC(y, m + 1, 1) / DAY;
};
const daysInMonth = (d) => nextMonth(d) - monthStart(d);
/** 0 = Monday. Day 0 (1970-01-01) was a Thursday. */
const dow = (d) => (((d + 3) % 7) + 7) % 7;
/** Fiscal years start on February 1 and are named by the calendar year they end in: FY2026 = Feb 2025-Jan 2026. */
function fiscal(d) {
  const { y, m } = ymd(d);
  const fy = m === 0 ? y : y + 1;
  const fm = (m + 11) % 12; // 0 = February
  return { year: fy, quarter: 'FY' + fy + '-Q' + (Math.floor(fm / 3) + 1) };
}

const cents = (c) => {
  const sign = c < 0 ? '-' : '';
  const a = Math.abs(c);
  return sign + Math.floor(a / 100) + '.' + String(a % 100).padStart(2, '0');
};

// ---------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------

function uniqueName(used, make) {
  for (;;) {
    const name = make();
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
  }
}

function makeCarriers(r) {
  const first = ['Blue', 'Iron', 'Summit', 'Coastal', 'Northern', 'Prairie', 'Harbor', 'Atlas', 'Redline', 'Swift', 'Granite', 'Meridian', 'Polar', 'Keystone', 'Falcon'];
  const second = { Truckload: 'Trucking', LTL: 'Freightways', Intermodal: 'Rail Logistics', Ocean: 'Shipping Lines', Air: 'Air Cargo' };
  const used = new Set();
  const scacs = new Set();
  const carriers = [];
  for (let i = 1; i <= 60; i++) {
    const mode = r.weighted(MODE_NAMES.map((m) => [m, MODES[m].weight]));
    carriers.push({
      id: 'CAR-' + String(i).padStart(3, '0'),
      name: uniqueName(used, () => r.pick(first) + ' ' + r.pick(['', 'Express ', 'National ', 'United ']) + second[mode]),
      scac: uniqueName(scacs, () => Array.from({ length: 4 }, () => String.fromCharCode(65 + r.int(0, 25))).join('')),
      mode,
      region: MODES[mode].domestic ? r.weighted(REGION_NAMES.map((n) => [n, REGIONS[n].weight])) : 'GLOBAL',
      onTimePct: r.int(...MODES[mode].onTime),
      preferred: r.chance(0.3),
    });
  }
  return carriers;
}

function makeAccounts(r) {
  const first = ['Northwind', 'Cascade', 'Lakeside', 'Pinecrest', 'Redwood', 'Silverline', 'Brightwater', 'Oakridge', 'Sunvale', 'Granite', 'Bluepeak', 'Riverbend', 'Westfield', 'Highland', 'Evergreen', 'Copperleaf', 'Stonegate', 'Maple', 'Harborview', 'Clearwater'];
  const second = ['Foods', 'Outfitters', 'Motors', 'Electronics', 'Chemical', 'Apparel', 'Machinery', 'Health', 'Home Goods', 'Beverages', 'Components', 'Supply', 'Brands', 'Industries', 'Pharma'];
  const suffix = ['Inc.', 'LLC', 'Co.', 'GmbH', 'Ltd.', 'Group', 'S.A.', 'Pty Ltd'];
  const used = new Set();
  const span = day('2026-08-31') - HISTORY_FROM_D;
  const make = (i, test) => {
    const region = test ? 'NA' : r.weighted(REGION_NAMES.map((n) => [n, REGIONS[n].weight]));
    const country = test ? 'US' : r.pick(Object.keys(REGIONS[region].countries));
    const segment = test ? 'SMB' : r.weighted(SEGMENTS.map((s) => [s, SEGMENT_WEIGHTS[s]]));
    // sqrt skews signups toward later dates: the business is growing.
    const signup = HISTORY_FROM_D + Math.floor(span * Math.sqrt(r.next()));
    return {
      id: 'ACC-' + String(i).padStart(5, '0'),
      name: test ? 'Acme QA Test Account ' + (i - 412) : uniqueName(used, () => r.pick(first) + ' ' + r.pick(second) + ' ' + r.pick(suffix)),
      industry: test ? 'Internal' : r.pick(INDUSTRIES),
      segment,
      region,
      country,
      city: r.pick(REGIONS[region].countries[country]),
      owner: test ? 'Acme QA' : r.pick(SALES_OWNERS),
      signup,
      test,
      // Fixed per account: some ship much more than their segment's average.
      size: 0.5 + 1.3 * r.next(),
      churned: null,
    };
  };
  const accounts = [];
  for (let i = 1; i <= 412; i++) accounts.push(make(i, false));
  for (let i = 413; i <= 420; i++) accounts.push(make(i, true));
  return accounts;
}

/** Account churn and Acme Connect subscription periods, month by month from signup to END. */
function simulateLifecycles(r, accounts) {
  const periods = [];
  for (const a of accounts) {
    let open = null; // { plan, mrr, from, reason }
    let everSubscribed = false;
    const subscribeAt = a.test ? null : r.chance(0.65) ? a.signup + r.int(0, 120) : null;
    const close = (to, endReason) => {
      periods.push({ ...open, account: a.id, to, endReason });
      open = null;
    };
    const start = (from, plan, reason) => {
      // Negotiated discount of 0-20%, rounded to $10.
      const mrr = Math.round((PLANS[plan] * (80 + r.int(0, 20))) / 100 / 1000) * 1000;
      open = { plan, mrr, from, reason };
      everSubscribed = true;
    };
    for (let m = monthStart(a.signup); m <= END_D; m = nextMonth(m)) {
      const mEnd = Math.min(nextMonth(m) - 1, END_D);
      const lo = Math.max(m, a.signup + 1);
      if (lo > mEnd) continue;
      const when = () => r.int(lo, mEnd);
      if (subscribeAt !== null && !everSubscribed && subscribeAt <= mEnd) {
        start(Math.max(subscribeAt, m), r.weighted(PLAN_BY_SEGMENT[a.segment]), 'new');
      }
      if (!a.test && m > monthStart(a.signup) && r.next() * 10_000 < ACCOUNT_CHURN_BP[a.segment]) {
        a.churned = when();
        if (open && open.from >= a.churned) open = null; // would have started after the account left
        if (open) close(a.churned - 1, 'account_churned');
        break;
      }
      if (open && open.from < m) {
        const idx = PLAN_ORDER.indexOf(open.plan);
        const roll = r.next();
        if (roll < 0.02 && idx < 2) {
          const at = when();
          close(at - 1, 'upgrade');
          start(at, PLAN_ORDER[idx + 1], 'upgrade');
        } else if (roll < 0.03 && idx > 0) {
          const at = when();
          close(at - 1, 'downgrade');
          start(at, PLAN_ORDER[idx - 1], 'downgrade');
        } else if (roll < 0.04) {
          close(when(), 'cancelled');
        }
      } else if (!open && everSubscribed && r.chance(0.02)) {
        start(when(), r.weighted(PLAN_BY_SEGMENT[a.segment]), 'reactivation');
      }
    }
    if (open) close(null, null);
  }
  periods.sort((x, y) => (x.account < y.account ? -1 : x.account > y.account ? 1 : x.from - y.from));
  periods.forEach((p, i) => (p.id = 'SUB-' + String(i + 1).padStart(6, '0')));
  return periods;
}

/** Share of an account's shipments that leave from its own city; the rest leave from a city of its region, weighted by outbound volume. */
const HQ_ORIGIN_SHARE = 0.3;

/**
 * The least-squares line through 12 monthly values at x = 1..12, as a function of x. Throws on a
 * missing or non-finite month, which would otherwise write NaN plan rows.
 */
export function fitMonthlyTrend(ys, what) {
  if (ys.length !== 12 || !ys.every(Number.isFinite)) throw new Error(`fitMonthlyTrend: ${what} needs 12 finite months, got [${ys.join(', ')}]`);
  const meanY = ys.reduce((sum, y) => sum + y, 0) / 12;
  // x = 1..12: mean 6.5, sum of squared deviations 143.
  const slope = ys.reduce((sum, y, i) => sum + (i + 1 - 6.5) * (y - meanY), 0) / 143;
  return (x) => meanY + slope * (x - 6.5);
}

/**
 * Each test account's shipments a month: a fixed count, not drawn. They are domestic, never cancelled, always late, and
 * booked early enough in a full month to be delivered within it. So September always has 8 late test deliveries, which
 * drop its on-time rate by 0.0037: enough for the on-time eval case to tell the two answers apart at 1-decimal percentages.
 */
export const TEST_SHIPMENTS_PER_MONTH = 1;
/** Longest booking-to-delivery span of a late domestic shipment: pickup up to 3 days, transit, up to 5 days late. */
const TEST_DELIVERY_SPAN = 3 + Math.max(...Object.values(MODES).filter((m) => m.domestic).map((m) => m.transit[1])) + 5;

function makeShipments(r, accounts, carriers) {
  const byMode = Object.fromEntries(MODE_NAMES.map((m) => [m, carriers.filter((c) => c.mode === m)]));
  const cities = Object.fromEntries(REGION_NAMES.map((n) => [n, regionCities(n)]));
  const shipments = [];
  for (const a of accounts) {
    const lastDay = a.churned ?? END_D;
    for (let m = monthStart(Math.max(a.signup, BOOKINGS_FROM_D)); m <= lastDay; m = nextMonth(m)) {
      const lo = Math.max(m, a.signup, BOOKINGS_FROM_D);
      const hi = Math.min(nextMonth(m) - 1, lastDay);
      if (lo > hi) continue;
      const ramp = m - monthStart(a.signup) < 90 ? 0.6 : 1;
      const share = (hi - lo + 1) / daysInMonth(m);
      const mean = SHIPMENTS_PER_MONTH[a.segment] * a.size * ramp * SEASONALITY[ymd(m).m] * share;
      const count = a.test ? TEST_SHIPMENTS_PER_MONTH : Math.floor(mean * (0.7 + 0.6 * r.next()) + r.next());
      for (let k = 0; k < count; k++) {
        // From the account's own city or a shipping hub in its region, always to another city.
        const origin = r.chance(HQ_ORIGIN_SHARE)
          ? { region: a.region, country: a.country, city: a.city }
          : r.weighted(cities[a.region].map((c) => [c, HUBS[c.city][0]]));
        const overland = cities[a.region].filter((c) => c.city !== origin.city && LANDMASS[c.country] === LANDMASS[origin.country]);
        // Ocean and air go to another landmass: in another region, or across the sea within the origin's (Shanghai to Yokohama).
        const overseas = (region) => cities[region].filter((c) => LANDMASS[c.country] !== LANDMASS[origin.country]);
        // A city with no other city on its landmass ships by ocean or air only.
        const mode = r.weighted(
          MODE_NAMES.filter((n) => (overland.length > 0 || !MODES[n].domestic) && (!a.test || MODES[n].domestic)).map((n) => [n, MODES[n].weight]),
        );
        const spec = MODES[mode];
        const carrier = r.pick(byMode[mode]);
        const destCities = spec.domestic
          ? overland
          : overseas(r.weighted(REGION_NAMES.filter((n) => overseas(n).length > 0).map((n) => [n, REGIONS[n].weight])));
        const dest = r.weighted(destCities.map((c) => [c, HUBS[c.city][1]]));
        const km = r.int(spec.km[0], spec.km[1]);
        const kg = r.int(spec.kg[0], spec.kg[1]);
        // Linehaul in cents, with +-15% lane pricing.
        const linehaul = Math.round(((km * spec.perKm + (kg * spec.perKg) / 10) * (85 + r.int(0, 30))) / 100);
        const fuel = Math.round((linehaul * 8) / 100);
        const revenue = linehaul + fuel;
        const cost = Math.round((revenue * (spec.costPct - 5 + r.int(0, 10))) / 100);
        const booked = r.int(lo, a.test ? Math.max(lo, hi - TEST_DELIVERY_SPAN) : hi);
        const bookedSecond = r.int(6 * 3600, 20 * 3600);
        const pickup = booked + r.int(1, 3);
        const promised = pickup + r.int(spec.transit[0], spec.transit[1]);
        // Test shipments are always late, so counting them always lowers the on-time rate.
        const onTime = r.next() * 100 < carrier.onTimePct && !a.test;
        const delivered = onTime ? promised - (r.chance(0.2) ? 1 : 0) : promised + r.int(1, 5);
        const cancelled = r.chance(0.03) && !a.test;
        let status;
        if (cancelled) status = 'cancelled';
        else if (delivered <= END_D) status = 'delivered';
        else if (pickup <= END_D) status = 'in_transit';
        else status = 'booked';
        shipments.push({
          account: a,
          carrier,
          mode,
          status,
          booked,
          bookedSecond,
          pickup: cancelled || pickup > END_D ? null : pickup,
          promised,
          delivered: status === 'delivered' ? delivered : null,
          origin,
          dest,
          km,
          kg,
          revenue: cancelled ? 0 : revenue,
          fuel: cancelled ? 0 : fuel,
          cost: cancelled ? 0 : cost,
          claim: status === 'delivered' && r.chance(0.01),
        });
      }
    }
  }
  shipments.sort((x, y) => x.booked - y.booked || x.bookedSecond - y.bookedSecond || (x.account.id < y.account.id ? -1 : 1));
  shipments.forEach((s, i) => (s.id = 'SHP-' + String(i + 1).padStart(7, '0')));
  return shipments;
}

/** MRR in cents per account per day; index 0 is the day before START. */
function dailyMrr(accounts, periods) {
  const days = END_D - START_D + 1;
  const mrr = new Map(accounts.map((a) => [a.id, new Array(days + 1).fill(0)]));
  for (const p of periods) {
    const series = mrr.get(p.account);
    const to = Math.min(p.to ?? END_D, END_D);
    for (let d = Math.max(p.from, START_D - 1); d <= to; d++) series[d - START_D + 1] = p.mrr;
  }
  return mrr;
}

const ts = (d, s) => iso(d) + ' ' + [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, '0')).join(':');
const isoOrNull = (d) => (d === null ? null : iso(d));

function generate() {
  const r = rng(SEED);
  const carriers = makeCarriers(r);
  const accounts = makeAccounts(r);
  const periods = simulateLifecycles(r, accounts);
  const shipments = makeShipments(r, accounts, carriers);
  const mrr = dailyMrr(accounts, periods);
  const firstSubscribed = new Map();
  for (const p of periods) if (!firstSubscribed.has(p.account)) firstSubscribed.set(p.account, p.from);
  const currentPeriod = new Map(periods.filter((p) => p.to === null).map((p) => [p.account, p]));
  const rows = {};

  rows.DIM_CARRIERS = carriers.map((c) => ({
    CARRIER_ID: c.id, CARRIER_NAME: c.name, SCAC: c.scac, SERVICE_MODE: c.mode, HOME_REGION: c.region,
    ON_TIME_TARGET_PCT: c.onTimePct, IS_PREFERRED: c.preferred,
  }));
  rows.DIM_ACCOUNTS = accounts.map((a) => ({
    ACCOUNT_ID: a.id, ACCOUNT_NAME: a.name, INDUSTRY: a.industry, SEGMENT: a.segment, REGION: a.region,
    COUNTRY_CODE: a.country, HQ_CITY: a.city, SALES_OWNER: a.owner, SIGNUP_DATE: iso(a.signup),
    STATUS: a.churned === null ? 'active' : 'churned', CHURNED_DATE: isoOrNull(a.churned),
    IS_TEST_ACCOUNT: a.test, CURRENT_PLAN: currentPeriod.get(a.id)?.plan ?? null,
    CURRENT_MRR_USD: cents(currentPeriod.get(a.id)?.mrr ?? 0),
  }));
  rows.CRM_ACCOUNTS = accounts.map((a) => ({
    ACCT_ID: a.id, ACCT_NAME: a.name, INDUSTRY_TXT: a.industry.toUpperCase(), SEGMENT_TXT: a.segment.toUpperCase(),
    REGION_TXT: a.region, CTRY: a.country, CITY: a.city, OWNER_NAME: a.owner, CREATED_DT: iso(a.signup),
    CLOSED_DT: isoOrNull(a.churned), TEST_FLG: a.test ? 'Y' : 'N',
  }));
  rows.FCT_SUBSCRIPTIONS = periods.map((p) => ({
    SUBSCRIPTION_PERIOD_ID: p.id, ACCOUNT_ID: p.account, PLAN: p.plan, MRR_USD: cents(p.mrr),
    VALID_FROM: iso(p.from), VALID_TO: isoOrNull(p.to), START_REASON: p.reason, END_REASON: p.endReason, IS_CURRENT: p.to === null,
  }));
  rows.FCT_SHIPMENTS = shipments.map((s) => ({
    SHIPMENT_ID: s.id, ACCOUNT_ID: s.account.id, CARRIER_ID: s.carrier.id, SERVICE_MODE: s.mode, STATUS: s.status,
    BOOKED_AT: ts(s.booked, s.bookedSecond), BOOKED_DATE: iso(s.booked), PICKUP_DATE: isoOrNull(s.pickup),
    PROMISED_DELIVERY_DATE: iso(s.promised), DELIVERED_DATE: isoOrNull(s.delivered),
    ORIGIN_CITY: s.origin.city, ORIGIN_COUNTRY_CODE: s.origin.country, ORIGIN_REGION: s.origin.region,
    DESTINATION_CITY: s.dest.city, DESTINATION_COUNTRY_CODE: s.dest.country, DESTINATION_REGION: s.dest.region,
    DISTANCE_KM: s.km, WEIGHT_KG: s.kg, REVENUE_USD: cents(s.revenue), FUEL_SURCHARGE_USD: cents(s.fuel),
    CARRIER_COST_USD: cents(s.cost), GROSS_MARGIN_USD: cents(s.revenue - s.cost),
    IS_ON_TIME: s.delivered === null ? null : s.delivered <= s.promised,
    TRANSIT_DAYS: s.delivered === null ? null : s.delivered - s.pickup, HAS_CLAIM: s.claim, IS_TEST_ACCOUNT: s.account.test,
  }));
  rows.TMS_SHIPMENTS = shipments.map((s) => ({
    SHPMT_NO: s.id, CUST_REF: s.account.id, CARRIER_REF: s.carrier.scac, MODE_CD: MODES[s.mode].code, STATUS_CD: STATUS_CODES[s.status],
    BOOKED_TS: ts(s.booked, s.bookedSecond), PU_DT: isoOrNull(s.pickup), ETA_DT: iso(s.promised), DLV_DT: isoOrNull(s.delivered),
    ORIG_CITY: s.origin.city, ORIG_CTRY: s.origin.country, DEST_CITY: s.dest.city, DEST_CTRY: s.dest.country,
    DIST_KM: String(s.km), WT_KG: String(s.kg), CHARGE_AMT_CENTS: String(s.revenue), FSC_AMT_CENTS: String(s.fuel),
    COST_AMT_CENTS: String(s.cost), CLAIM_FLG: s.claim ? 'Y' : 'N',
  }));
  // The old TMS export, frozen at the cutover: earlier bookings, linehaul only (no fuel surcharge).
  rows.FCT_SHIPMENTS_LEGACY = shipments
    .filter((s) => s.booked < LEGACY_CUTOVER_D)
    .map((s) => {
      const deliveredByCutover = s.delivered !== null && s.delivered < LEGACY_CUTOVER_D;
      return {
        SHIPMENT_ID: s.id, ACCOUNT_ID: s.account.id, MODE: s.mode,
        STATUS: s.status === 'delivered' && !deliveredByCutover ? 'in_transit' : s.status,
        BOOKED_DATE: iso(s.booked), DELIVERED_DATE: deliveredByCutover ? iso(s.delivered) : null,
        LINEHAUL_REVENUE_USD: cents(s.revenue - s.fuel),
      };
    });

  // Invoices: subscriptions bill the month ahead on the 1st; freight bills last month's deliveries on the 1st.
  const ir = rng(SEED + 1);
  const settle = (inv, terms) => {
    const due = inv.date + terms;
    if (ir.chance(0.015)) return { ...inv, status: 'void', paid: null, due };
    const paidOn = due - 10 + Math.floor(50 * ir.next() * ir.next());
    if (paidOn <= END_D) return { ...inv, status: 'paid', paid: paidOn, due };
    return { ...inv, status: due < END_D ? 'overdue' : 'open', paid: null, due };
  };
  const freightByAccountMonth = new Map();
  for (const s of shipments) {
    if (s.status !== 'delivered' || s.account.test) continue;
    const key = s.account.id + '|' + monthStart(s.delivered);
    const agg = freightByAccountMonth.get(key) ?? { amount: 0, count: 0 };
    agg.amount += s.revenue;
    agg.count += 1;
    freightByAccountMonth.set(key, agg);
  }
  const invoices = [];
  for (let m = START_D; m <= END_D; m = nextMonth(m)) {
    for (const a of accounts) {
      if (a.test) continue;
      const terms = PAYMENT_TERMS_DAYS[a.segment];
      const sub = mrr.get(a.id)[m - START_D + 1];
      if (sub > 0) invoices.push(settle({ account: a, type: 'subscription', date: m, period: m, amount: sub, count: null }, terms));
      const prev = monthStart(m - 1);
      const freight = freightByAccountMonth.get(a.id + '|' + prev);
      if (freight) invoices.push(settle({ account: a, type: 'freight', date: m, period: prev, amount: freight.amount, count: freight.count }, terms));
    }
  }
  rows.FCT_INVOICES = invoices.map((v, i) => ({
    INVOICE_ID: 'INV-' + String(i + 1).padStart(6, '0'), ACCOUNT_ID: v.account.id, INVOICE_TYPE: v.type,
    BILLING_PERIOD_START: iso(v.period), INVOICE_DATE: iso(v.date), DUE_DATE: iso(v.due), PAID_DATE: isoOrNull(v.paid),
    STATUS: v.status, AMOUNT_USD: cents(v.amount), SHIPMENT_COUNT: v.count,
  }));

  // FCT_REVENUE_DAILY: date x basis x region x segment, every combination present.
  const facts = new Map();
  const fact = (d, basis, region, segment) => {
    const k = d + '|' + basis + '|' + region + '|' + segment;
    let f = facts.get(k);
    if (!f) {
      f = { shipments: 0, freight: 0, cost: 0, subRevenue: 0, mrr: 0, subscribers: 0, newMrr: 0, expansion: 0, contraction: 0, churned: 0, reactivated: 0, newSubs: 0, churnedSubs: 0 };
      facts.set(k, f);
    }
    return f;
  };
  for (const s of shipments) {
    if (s.status === 'cancelled' || s.account.test) continue;
    const add = (d, basis) => {
      if (d < START_D || d > END_D) return;
      const f = fact(d, basis, s.account.region, s.account.segment);
      f.shipments += 1;
      f.freight += s.revenue;
      f.cost += s.cost;
    };
    add(s.booked, 'booked');
    if (s.delivered !== null) add(s.delivered, 'recognized');
  }
  for (const a of accounts) {
    if (a.test) continue;
    const series = mrr.get(a.id);
    for (let d = START_D; d <= END_D; d++) {
      const cur = series[d - START_D + 1];
      const prev = series[d - START_D];
      for (const basis of ['recognized', 'booked']) {
        const f = fact(d, basis, a.region, a.segment);
        f.mrr += cur;
        f.subRevenue += Math.round(cur / daysInMonth(d));
        if (cur > 0) f.subscribers += 1;
        if (prev === 0 && cur > 0) {
          if (firstSubscribed.get(a.id) === d) {
            f.newMrr += cur;
            f.newSubs += 1;
          } else f.reactivated += cur;
        } else if (prev > 0 && cur === 0) {
          f.churned += prev;
          f.churnedSubs += 1;
        } else if (cur > prev) f.expansion += cur - prev;
        else if (cur < prev) f.contraction += prev - cur;
      }
    }
  }
  rows.FCT_REVENUE_DAILY = [];
  for (let d = START_D; d <= END_D; d++) {
    const lastOfMonth = d === nextMonth(d) - 1;
    for (const basis of ['recognized', 'booked']) {
      for (const region of REGION_NAMES) {
        for (const segment of SEGMENTS) {
          const f = fact(d, basis, region, segment);
          rows.FCT_REVENUE_DAILY.push({
            DATE_DAY: iso(d), MONTH_START_DATE: iso(monthStart(d)), REVENUE_BASIS: basis, REGION: region, SEGMENT: segment,
            SHIPMENT_COUNT: f.shipments, FREIGHT_REVENUE_USD: cents(f.freight), CARRIER_COST_USD: cents(f.cost),
            GROSS_MARGIN_USD: cents(f.freight - f.cost), SUBSCRIPTION_REVENUE_USD: cents(f.subRevenue),
            TOTAL_REVENUE_USD: cents(f.freight + f.subRevenue), MRR_USD: cents(f.mrr), ACTIVE_SUBSCRIBER_COUNT: f.subscribers,
            NEW_MRR_USD: cents(f.newMrr), EXPANSION_MRR_USD: cents(f.expansion), CONTRACTION_MRR_USD: cents(f.contraction),
            CHURNED_MRR_USD: cents(f.churned), REACTIVATION_MRR_USD: cents(f.reactivated),
            NEW_SUBSCRIBER_COUNT: f.newSubs, CHURNED_SUBSCRIBER_COUNT: f.churnedSubs,
            IS_LAST_DAY_OF_MONTH: lastOfMonth, IS_LATEST_RECORD_MONTH: lastOfMonth || d === END_D,
          });
        }
      }
    }
  }

  // The FP&A plan for calendar 2026, made in December 2025 from 2025 actuals: each region's
  // months, seasonally adjusted, fitted with a straight line that is carried on through 2026,
  // then reseasonalized and adjusted by up to +-3% of judgment.
  const fr = rng(SEED + 2);
  const actual2025 = new Map();
  for (const [k, f] of facts) {
    const [d, basis, region] = k.split('|');
    const date = iso(Number(d));
    if (basis !== 'recognized' || !date.startsWith('2025-')) continue;
    const key = date.slice(5, 7) + '|' + region;
    actual2025.set(key, (actual2025.get(key) ?? 0) + f.freight + f.subRevenue);
  }
  const trend = new Map();
  for (const region of REGION_NAMES) {
    const ys = SEASONALITY.map((s, i) => actual2025.get(String(i + 1).padStart(2, '0') + '|' + region) / s);
    trend.set(region, fitMonthlyTrend(ys, region + ' 2025 revenue'));
  }
  rows.FCT_REVENUE_FORECAST = [];
  for (let mo = 1; mo <= 12; mo++) {
    const month = String(mo).padStart(2, '0');
    for (const region of REGION_NAMES) {
      const base = Math.round((trend.get(region)(12 + mo) * SEASONALITY[mo - 1] * (97 + fr.int(0, 6))) / 100);
      for (const [scenario, pct] of [['base', 100], ['upside', 108], ['downside', 90]]) {
        rows.FCT_REVENUE_FORECAST.push({
          FORECAST_MONTH: '2026-' + month + '-01', REGION: region, SCENARIO: scenario,
          FORECAST_TOTAL_REVENUE_USD: cents(Math.round((base * pct) / 100)), FORECAST_VERSION: '2025-12 plan',
        });
      }
    }
  }

  rows.DIM_CALENDAR = [];
  for (let d = START_D; d <= CALENDAR_TO_D; d++) {
    const { y, m } = ymd(d);
    const f = fiscal(d);
    const weekday = dow(d);
    const holiday = US_HOLIDAYS.has(iso(d));
    rows.DIM_CALENDAR.push({
      DATE_DAY: iso(d), DAY_OF_WEEK: weekday + 1, DAY_OF_WEEK_NAME: DOW_NAMES[weekday], IS_WEEKEND: weekday >= 5,
      IS_US_HOLIDAY: holiday, IS_BUSINESS_DAY: weekday < 5 && !holiday,
      WEEK_START_DATE: iso(d - weekday), MONTH_START_DATE: iso(monthStart(d)), MONTH_NAME: MONTH_NAMES[m],
      CALENDAR_QUARTER: y + '-Q' + (Math.floor(m / 3) + 1), CALENDAR_YEAR: y, FISCAL_YEAR: f.year, FISCAL_QUARTER: f.quarter,
      IS_LAST_DAY_OF_MONTH: d === nextMonth(d) - 1, HAS_ACTUALS: d <= END_D,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Tables: one spec drives the CSV columns, the DDL and its comments
// ---------------------------------------------------------------------------

const c = (name, type, comment) => ({ name, type, comment });

export const TABLES = [
  {
    schema: 'RAW', name: 'CRM_ACCOUNTS', file: 'raw_crm_accounts.csv',
    comment: 'Account records as exported from the CRM, loaded unchanged (text columns, source codes). Not for reporting: use MARTS.DIM_ACCOUNTS.',
    columns: [
      c('ACCT_ID', 'VARCHAR', 'CRM account id'), c('ACCT_NAME', 'VARCHAR', null), c('INDUSTRY_TXT', 'VARCHAR', 'Upper-cased industry'),
      c('SEGMENT_TXT', 'VARCHAR', 'Upper-cased segment'), c('REGION_TXT', 'VARCHAR', null), c('CTRY', 'VARCHAR', 'ISO country code'),
      c('CITY', 'VARCHAR', null), c('OWNER_NAME', 'VARCHAR', null), c('CREATED_DT', 'VARCHAR', 'YYYY-MM-DD'),
      c('CLOSED_DT', 'VARCHAR', 'YYYY-MM-DD, set when the account churned'), c('TEST_FLG', 'VARCHAR', 'Y for internal QA accounts'),
    ],
  },
  {
    schema: 'RAW', name: 'TMS_SHIPMENTS', file: 'raw_tms_shipments.csv',
    comment: 'Shipments as exported from the transport management system (TMS), loaded unchanged: text columns, source codes, amounts in cents, test accounts and cancellations included. Not for reporting: use MARTS.FCT_SHIPMENTS.',
    columns: [
      c('SHPMT_NO', 'VARCHAR', 'TMS shipment number'), c('CUST_REF', 'VARCHAR', 'CRM account id'), c('CARRIER_REF', 'VARCHAR', 'Carrier SCAC code'),
      c('MODE_CD', 'VARCHAR', 'TL, LTL, IMDL, OCN, AIR'), c('STATUS_CD', 'VARCHAR', 'BK booked, IT in transit, DL delivered, CX cancelled'),
      c('BOOKED_TS', 'VARCHAR', 'YYYY-MM-DD HH:MM:SS, UTC'), c('PU_DT', 'VARCHAR', 'Pickup date'), c('ETA_DT', 'VARCHAR', 'Promised delivery date'),
      c('DLV_DT', 'VARCHAR', 'Delivery date'), c('ORIG_CITY', 'VARCHAR', null), c('ORIG_CTRY', 'VARCHAR', null), c('DEST_CITY', 'VARCHAR', null),
      c('DEST_CTRY', 'VARCHAR', null), c('DIST_KM', 'VARCHAR', null), c('WT_KG', 'VARCHAR', null),
      c('CHARGE_AMT_CENTS', 'VARCHAR', 'Billed amount in US cents, fuel surcharge included'), c('FSC_AMT_CENTS', 'VARCHAR', 'Fuel surcharge in US cents'),
      c('COST_AMT_CENTS', 'VARCHAR', 'Carrier cost in US cents'), c('CLAIM_FLG', 'VARCHAR', 'Y when a damage or loss claim was filed'),
    ],
  },
  {
    schema: 'MARTS', name: 'DIM_ACCOUNTS', file: 'dim_accounts.csv',
    comment: 'One row per customer account (shipper). Use for: account attributes (segment, region, industry, owner), account counts, lifecycle status, and the current Acme Connect plan and MRR of an account. Includes internal QA accounts: filter IS_TEST_ACCOUNT = FALSE for any customer count.',
    columns: [
      c('ACCOUNT_ID', 'VARCHAR NOT NULL', 'Primary key, e.g. ACC-00042'), c('ACCOUNT_NAME', 'VARCHAR', null),
      c('INDUSTRY', 'VARCHAR', 'Retail, Food & Beverage, Automotive, Electronics, Chemicals, Apparel, Industrial Equipment, Healthcare (Internal for test accounts)'),
      c('SEGMENT', 'VARCHAR', 'SMB, Mid-Market or Enterprise'), c('REGION', 'VARCHAR', 'Sales region: NA, EMEA, APAC or LATAM'),
      c('COUNTRY_CODE', 'VARCHAR', 'ISO 3166-1 alpha-2 country of the account HQ'), c('HQ_CITY', 'VARCHAR', null),
      c('SALES_OWNER', 'VARCHAR', 'Account executive'), c('SIGNUP_DATE', 'DATE', 'Date the account was created'),
      c('STATUS', 'VARCHAR', 'active or churned, as of 2026-09-30'), c('CHURNED_DATE', 'DATE', 'Date the account stopped doing business; NULL while active'),
      c('IS_TEST_ACCOUNT', 'BOOLEAN', 'TRUE for internal QA accounts; exclude them from every customer metric'),
      c('CURRENT_PLAN', 'VARCHAR', 'Acme Connect plan as of 2026-09-30 (Starter, Growth, Enterprise); NULL when not subscribed'),
      c('CURRENT_MRR_USD', 'NUMBER(18,2)', 'Acme Connect MRR as of 2026-09-30, USD; 0 when not subscribed'),
    ],
  },
  {
    schema: 'MARTS', name: 'DIM_CARRIERS', file: 'dim_carriers.csv',
    comment: 'One row per carrier (trucking company, railroad, ocean line or airline) Acme books freight with. Use for: carrier attributes and joining carrier names onto shipments.',
    columns: [
      c('CARRIER_ID', 'VARCHAR NOT NULL', 'Primary key, e.g. CAR-007'), c('CARRIER_NAME', 'VARCHAR', null), c('SCAC', 'VARCHAR', 'Standard Carrier Alpha Code'),
      c('SERVICE_MODE', 'VARCHAR', 'Truckload, LTL, Intermodal, Ocean or Air'), c('HOME_REGION', 'VARCHAR', 'NA, EMEA, APAC, LATAM, or GLOBAL for ocean and air carriers'),
      c('ON_TIME_TARGET_PCT', 'NUMBER(5,0)', 'Contracted on-time delivery target, percent'), c('IS_PREFERRED', 'BOOLEAN', 'Preferred-carrier program member'),
    ],
  },
  {
    schema: 'MARTS', name: 'DIM_CALENDAR', file: 'dim_calendar.csv',
    comment: 'One row per day, 2025-01-01 to 2026-12-31. Fiscal years start on February 1 and are named by the year they end in (FY2026 = 2025-02-01 to 2026-01-31). Use for: fiscal periods, business days, week starts. Facts end on 2026-09-30 (HAS_ACTUALS).',
    columns: [
      c('DATE_DAY', 'DATE NOT NULL', 'Primary key'), c('DAY_OF_WEEK', 'NUMBER(1,0)', '1 = Monday ... 7 = Sunday'), c('DAY_OF_WEEK_NAME', 'VARCHAR', null),
      c('IS_WEEKEND', 'BOOLEAN', null), c('IS_US_HOLIDAY', 'BOOLEAN', 'US federal holiday Acme observes'), c('IS_BUSINESS_DAY', 'BOOLEAN', 'Weekday and not a US holiday'),
      c('WEEK_START_DATE', 'DATE', 'Monday of the week'), c('MONTH_START_DATE', 'DATE', null), c('MONTH_NAME', 'VARCHAR', null),
      c('CALENDAR_QUARTER', 'VARCHAR', 'e.g. 2026-Q3'), c('CALENDAR_YEAR', 'NUMBER(4,0)', null),
      c('FISCAL_YEAR', 'NUMBER(4,0)', 'Fiscal year, named by the calendar year it ends in'), c('FISCAL_QUARTER', 'VARCHAR', 'e.g. FY2027-Q1 = Feb-Apr 2026'),
      c('IS_LAST_DAY_OF_MONTH', 'BOOLEAN', null), c('HAS_ACTUALS', 'BOOLEAN', 'TRUE through 2026-09-30, the last day with data'),
    ],
  },
  {
    schema: 'MARTS', name: 'FCT_SHIPMENTS', file: 'fct_shipments.csv',
    comment: 'One row per shipment booked from 2024-12-01 to 2026-09-30, status as of 2026-09-30. Use for: shipment counts and revenue by lane, mode, carrier or account; on-time delivery; transit times; claims. Revenue is recognized on DELIVERED_DATE. Includes cancelled shipments (zero revenue) and internal QA accounts (IS_TEST_ACCOUNT): exclude both for customer figures. For revenue totals and trends, CUBE_REVENUE_DAILY is the reporting source.',
    columns: [
      c('SHIPMENT_ID', 'VARCHAR NOT NULL', 'Primary key, e.g. SHP-0001234'), c('ACCOUNT_ID', 'VARCHAR', 'Shipper; joins DIM_ACCOUNTS.ACCOUNT_ID'),
      c('CARRIER_ID', 'VARCHAR', 'Joins DIM_CARRIERS.CARRIER_ID'), c('SERVICE_MODE', 'VARCHAR', 'Truckload, LTL, Intermodal, Ocean or Air'),
      c('STATUS', 'VARCHAR', 'booked (not yet picked up), in_transit, delivered or cancelled'), c('BOOKED_AT', 'TIMESTAMP_NTZ', 'Booking time, UTC'),
      c('BOOKED_DATE', 'DATE', null), c('PICKUP_DATE', 'DATE', 'NULL until picked up, and for cancelled shipments'),
      c('PROMISED_DELIVERY_DATE', 'DATE', 'Delivery date promised at booking'), c('DELIVERED_DATE', 'DATE', 'NULL unless delivered'),
      c('ORIGIN_CITY', 'VARCHAR', null), c('ORIGIN_COUNTRY_CODE', 'VARCHAR', null), c('ORIGIN_REGION', 'VARCHAR', null),
      c('DESTINATION_CITY', 'VARCHAR', null), c('DESTINATION_COUNTRY_CODE', 'VARCHAR', null), c('DESTINATION_REGION', 'VARCHAR', null),
      c('DISTANCE_KM', 'NUMBER(9,0)', null), c('WEIGHT_KG', 'NUMBER(9,0)', null),
      c('REVENUE_USD', 'NUMBER(18,2)', 'Billed to the shipper, fuel surcharge included; 0 when cancelled'),
      c('FUEL_SURCHARGE_USD', 'NUMBER(18,2)', 'Fuel surcharge part of REVENUE_USD'), c('CARRIER_COST_USD', 'NUMBER(18,2)', 'Paid to the carrier'),
      c('GROSS_MARGIN_USD', 'NUMBER(18,2)', 'REVENUE_USD - CARRIER_COST_USD'),
      c('IS_ON_TIME', 'BOOLEAN', 'DELIVERED_DATE <= PROMISED_DELIVERY_DATE; NULL unless delivered. On-time rate = share of delivered shipments with TRUE'),
      c('TRANSIT_DAYS', 'NUMBER(5,0)', 'Days from pickup to delivery; NULL unless delivered'), c('HAS_CLAIM', 'BOOLEAN', 'A damage or loss claim was filed'),
      c('IS_TEST_ACCOUNT', 'BOOLEAN', 'Booked by an internal QA account'),
    ],
  },
  {
    schema: 'MARTS', name: 'FCT_INVOICES', file: 'fct_invoices.csv',
    comment: "One row per invoice issued 2025-01-01 to 2026-09-30, status as of 2026-09-30. Subscription invoices bill the month ahead on the 1st; freight invoices bill the previous month's deliveries on the 1st. Use for: billing, accounts receivable, overdue balances, days to pay. Not the revenue source: revenue is recognized on delivery (CUBE_REVENUE_DAILY).",
    columns: [
      c('INVOICE_ID', 'VARCHAR NOT NULL', 'Primary key, e.g. INV-000123'), c('ACCOUNT_ID', 'VARCHAR', 'Joins DIM_ACCOUNTS.ACCOUNT_ID'),
      c('INVOICE_TYPE', 'VARCHAR', 'subscription or freight'), c('BILLING_PERIOD_START', 'DATE', 'First day of the month billed'),
      c('INVOICE_DATE', 'DATE', null), c('DUE_DATE', 'DATE', 'Net 30 for SMB, net 45 for Mid-Market and Enterprise'),
      c('PAID_DATE', 'DATE', 'NULL unless paid'), c('STATUS', 'VARCHAR', 'paid, open (not yet due), overdue (past due, unpaid) or void'),
      c('AMOUNT_USD', 'NUMBER(18,2)', null), c('SHIPMENT_COUNT', 'NUMBER(9,0)', 'Shipments billed; NULL for subscription invoices'),
    ],
  },
  {
    schema: 'MARTS', name: 'FCT_SUBSCRIPTIONS', file: 'fct_subscriptions.csv',
    comment: 'Acme Connect (shipment-visibility software) subscription history: one row per account per period on one plan and price. A plan change closes one period and opens the next. Use for: per-account MRR on a date (VALID_FROM <= date AND (VALID_TO IS NULL OR VALID_TO >= date)), plan changes, subscription tenure. For MRR totals and trends use CUBE_REVENUE_DAILY.',
    columns: [
      c('SUBSCRIPTION_PERIOD_ID', 'VARCHAR NOT NULL', 'Primary key'), c('ACCOUNT_ID', 'VARCHAR', 'Joins DIM_ACCOUNTS.ACCOUNT_ID'),
      c('PLAN', 'VARCHAR', 'Starter, Growth or Enterprise'), c('MRR_USD', 'NUMBER(18,2)', 'Monthly recurring revenue during the period, USD'),
      c('VALID_FROM', 'DATE', 'First day of the period'), c('VALID_TO', 'DATE', 'Last day of the period, inclusive; NULL while current'),
      c('START_REASON', 'VARCHAR', 'new, upgrade, downgrade or reactivation'), c('END_REASON', 'VARCHAR', 'upgrade, downgrade, cancelled or account_churned; NULL while current'),
      c('IS_CURRENT', 'BOOLEAN', 'The period in force on 2026-09-30'),
    ],
  },
  {
    schema: 'MARTS', name: 'FCT_REVENUE_DAILY', file: 'fct_revenue_daily.csv',
    comment: "Daily revenue and MRR, 2025-01-01 to 2026-09-30, one row per day x revenue basis x region x segment; test accounts and cancellations excluded. Every row is present twice, once per REVENUE_BASIS: always filter REVENUE_BASIS = 'recognized' (or 'booked' for bookings) or every figure doubles. Read through the semantic view CUBE_REVENUE_DAILY.",
    columns: [
      c('DATE_DAY', 'DATE NOT NULL', null), c('MONTH_START_DATE', 'DATE', null),
      c('REVENUE_BASIS', 'VARCHAR NOT NULL', 'recognized = freight on delivery date (the reported basis); booked = freight on booking date. Subscription figures are the same on both'),
      c('REGION', 'VARCHAR NOT NULL', 'Account region'), c('SEGMENT', 'VARCHAR NOT NULL', 'Account segment'),
      c('SHIPMENT_COUNT', 'NUMBER(9,0)', 'Shipments delivered (recognized) or booked (booked) that day'), c('FREIGHT_REVENUE_USD', 'NUMBER(18,2)', null),
      c('CARRIER_COST_USD', 'NUMBER(18,2)', null), c('GROSS_MARGIN_USD', 'NUMBER(18,2)', 'Freight revenue - carrier cost'),
      c('SUBSCRIPTION_REVENUE_USD', 'NUMBER(18,2)', 'Acme Connect revenue earned that day: MRR / days in month'),
      c('TOTAL_REVENUE_USD', 'NUMBER(18,2)', 'Freight + subscription revenue'), c('MRR_USD', 'NUMBER(18,2)', 'Acme Connect MRR in force that day (a level: never sum across days)'),
      c('ACTIVE_SUBSCRIBER_COUNT', 'NUMBER(9,0)', 'Accounts with MRR above zero that day (a level)'),
      c('NEW_MRR_USD', 'NUMBER(18,2)', 'MRR of first-ever subscriptions starting that day'), c('EXPANSION_MRR_USD', 'NUMBER(18,2)', 'MRR added by upgrades'),
      c('CONTRACTION_MRR_USD', 'NUMBER(18,2)', 'MRR lost to downgrades, positive'), c('CHURNED_MRR_USD', 'NUMBER(18,2)', 'MRR lost to cancellations and churned accounts, positive'),
      c('REACTIVATION_MRR_USD', 'NUMBER(18,2)', 'MRR of returning subscribers'), c('NEW_SUBSCRIBER_COUNT', 'NUMBER(9,0)', null), c('CHURNED_SUBSCRIBER_COUNT', 'NUMBER(9,0)', null),
      c('IS_LAST_DAY_OF_MONTH', 'BOOLEAN', 'Calendar month-ends only'), c('IS_LATEST_RECORD_MONTH', 'BOOLEAN', 'The last available day of each month: the month-end, or the latest day for the current month'),
    ],
  },
  {
    schema: 'MARTS', name: 'FCT_SHIPMENTS_LEGACY', file: 'fct_shipments_legacy.csv',
    comment: 'DEPRECATED: the old TMS export, frozen at the 2025-07-01 cutover to the new TMS. Bookings before 2025-07-01 only, statuses as of the cutover, linehaul revenue without fuel surcharge. Do not use: MARTS.FCT_SHIPMENTS replaces it for every date.',
    columns: [
      c('SHIPMENT_ID', 'VARCHAR', null), c('ACCOUNT_ID', 'VARCHAR', null), c('MODE', 'VARCHAR', null), c('STATUS', 'VARCHAR', 'As of 2025-06-30'),
      c('BOOKED_DATE', 'DATE', null), c('DELIVERED_DATE', 'DATE', null), c('LINEHAUL_REVENUE_USD', 'NUMBER(18,2)', 'Excludes fuel surcharge'),
    ],
  },
  {
    schema: 'MARTS', name: 'FCT_REVENUE_FORECAST', file: 'fct_revenue_forecast.csv',
    comment: 'FP&A revenue plan for calendar 2026 by month, region and scenario (base, upside, downside), made in December 2025. A forecast, not actuals: never report it as revenue. Use only for plan-vs-actual questions, against CUBE_REVENUE_DAILY.',
    columns: [
      c('FORECAST_MONTH', 'DATE', 'First day of the month'), c('REGION', 'VARCHAR', null), c('SCENARIO', 'VARCHAR', 'base, upside or downside'),
      c('FORECAST_TOTAL_REVENUE_USD', 'NUMBER(18,2)', 'Planned total revenue (freight recognized + subscription)'), c('FORECAST_VERSION', 'VARCHAR', null),
    ],
  },
];

const STAGING_VIEWS = [
  {
    name: 'STG_CRM__ACCOUNTS',
    comment: 'CRM accounts, typed and renamed. Intermediate layer: report from MARTS.DIM_ACCOUNTS.',
    sql: [
      'SELECT',
      '  ACCT_ID AS ACCOUNT_ID,',
      '  ACCT_NAME AS ACCOUNT_NAME,',
      '  INITCAP(INDUSTRY_TXT) AS INDUSTRY,',
      '  SEGMENT_TXT AS SEGMENT,',
      '  REGION_TXT AS REGION,',
      '  CTRY AS COUNTRY_CODE,',
      '  CITY AS HQ_CITY,',
      '  OWNER_NAME AS SALES_OWNER,',
      '  TO_DATE(CREATED_DT) AS SIGNUP_DATE,',
      '  TO_DATE(CLOSED_DT) AS CHURNED_DATE,',
      "  TEST_FLG = 'Y' AS IS_TEST_ACCOUNT",
      'FROM ' + DATABASE + '.RAW.CRM_ACCOUNTS',
    ],
  },
  {
    name: 'STG_TMS__SHIPMENTS',
    comment: 'TMS shipments, typed and decoded, amounts in USD. Intermediate layer: report from MARTS.FCT_SHIPMENTS.',
    sql: [
      'SELECT',
      '  SHPMT_NO AS SHIPMENT_ID,',
      '  CUST_REF AS ACCOUNT_ID,',
      '  CARRIER_REF AS CARRIER_SCAC,',
      "  DECODE(MODE_CD, 'TL', 'Truckload', 'LTL', 'LTL', 'IMDL', 'Intermodal', 'OCN', 'Ocean', 'AIR', 'Air') AS SERVICE_MODE,",
      "  DECODE(STATUS_CD, 'BK', 'booked', 'IT', 'in_transit', 'DL', 'delivered', 'CX', 'cancelled') AS STATUS,",
      '  TO_TIMESTAMP_NTZ(BOOKED_TS) AS BOOKED_AT,',
      '  TO_DATE(PU_DT) AS PICKUP_DATE,',
      '  TO_DATE(ETA_DT) AS PROMISED_DELIVERY_DATE,',
      '  TO_DATE(DLV_DT) AS DELIVERED_DATE,',
      '  ORIG_CITY AS ORIGIN_CITY,',
      '  ORIG_CTRY AS ORIGIN_COUNTRY_CODE,',
      '  DEST_CITY AS DESTINATION_CITY,',
      '  DEST_CTRY AS DESTINATION_COUNTRY_CODE,',
      '  TO_NUMBER(DIST_KM) AS DISTANCE_KM,',
      '  TO_NUMBER(WT_KG) AS WEIGHT_KG,',
      '  TO_NUMBER(CHARGE_AMT_CENTS) / 100 AS REVENUE_USD,',
      '  TO_NUMBER(FSC_AMT_CENTS) / 100 AS FUEL_SURCHARGE_USD,',
      '  TO_NUMBER(COST_AMT_CENTS) / 100 AS CARRIER_COST_USD,',
      "  CLAIM_FLG = 'Y' AS HAS_CLAIM",
      'FROM ' + DATABASE + '.RAW.TMS_SHIPMENTS',
    ],
  },
];

export const CUBE = DATABASE + '.MARTS.CUBE_REVENUE_DAILY';

const CUBE_DIMENSIONS = [
  ['DIM_DATE', 'DATE_DAY', 'Day'],
  ['DIM_MONTH_START', 'MONTH_START_DATE', 'First day of the month, for monthly flows'],
  ['DIM_REVENUE_BASIS', 'REVENUE_BASIS', "Required filter: 'recognized' (freight on delivery, the reported basis) or 'booked' (freight on booking). Every row exists once per basis"],
  ['DIM_REGION', 'REGION', 'Account region: NA, EMEA, APAC, LATAM'],
  ['DIM_SEGMENT', 'SEGMENT', 'Account segment: SMB, Mid-Market, Enterprise'],
  ['DIM_IS_LAST_DAY_OF_MONTH', 'IS_LAST_DAY_OF_MONTH', 'TRUE on calendar month-ends: month-by-month trends of level metrics'],
  ['DIM_IS_LATEST_RECORD_MONTH', 'IS_LATEST_RECORD_MONTH', 'TRUE on the last available day of each month: a single month or the current value of a level metric'],
];
const CUBE_METRICS = [
  ['METRIC_TOTAL_REVENUE', 'SUM(REVENUE.TOTAL_REVENUE_USD)', 'Freight + subscription revenue, USD (flow)'],
  ['METRIC_FREIGHT_REVENUE', 'SUM(REVENUE.FREIGHT_REVENUE_USD)', 'Freight revenue, fuel surcharge included, USD (flow)'],
  ['METRIC_SUBSCRIPTION_REVENUE', 'SUM(REVENUE.SUBSCRIPTION_REVENUE_USD)', 'Acme Connect revenue earned, USD (flow)'],
  ['METRIC_CARRIER_COST', 'SUM(REVENUE.CARRIER_COST_USD)', 'Paid to carriers, USD (flow)'],
  ['METRIC_GROSS_MARGIN', 'SUM(REVENUE.GROSS_MARGIN_USD)', 'Freight revenue - carrier cost, USD (flow)'],
  ['METRIC_GROSS_MARGIN_PCT', 'DIV0(SUM(REVENUE.GROSS_MARGIN_USD), SUM(REVENUE.FREIGHT_REVENUE_USD))', 'Gross margin / freight revenue, 0-1 (ratio)'],
  ['METRIC_SHIPMENT_COUNT', 'SUM(REVENUE.SHIPMENT_COUNT)', 'Shipments delivered (recognized basis) or booked (booked basis) (flow)'],
  ['METRIC_MRR', 'SUM(REVENUE.MRR_USD)', 'Acme Connect MRR, USD (level: one day per period)'],
  ['METRIC_ARR', 'SUM(REVENUE.MRR_USD) * 12', 'Acme Connect ARR = MRR x 12, USD (level)'],
  ['METRIC_ACTIVE_SUBSCRIBER_COUNT', 'SUM(REVENUE.ACTIVE_SUBSCRIBER_COUNT)', 'Accounts with MRR above zero (level)'],
  ['METRIC_NEW_MRR', 'SUM(REVENUE.NEW_MRR_USD)', 'MRR from first-ever subscriptions (flow)'],
  ['METRIC_EXPANSION_MRR', 'SUM(REVENUE.EXPANSION_MRR_USD)', 'MRR added by upgrades (flow)'],
  ['METRIC_CONTRACTION_MRR', 'SUM(REVENUE.CONTRACTION_MRR_USD)', 'MRR lost to downgrades, positive (flow)'],
  ['METRIC_CHURNED_MRR', 'SUM(REVENUE.CHURNED_MRR_USD)', 'MRR lost to cancellations, positive (flow)'],
  ['METRIC_REACTIVATION_MRR', 'SUM(REVENUE.REACTIVATION_MRR_USD)', 'MRR from returning subscribers (flow)'],
  ['METRIC_NET_NEW_MRR', 'SUM(REVENUE.NEW_MRR_USD + REVENUE.EXPANSION_MRR_USD + REVENUE.REACTIVATION_MRR_USD - REVENUE.CONTRACTION_MRR_USD - REVENUE.CHURNED_MRR_USD)', 'New + expansion + reactivation - contraction - churn (flow)'],
  ['METRIC_NEW_SUBSCRIBER_COUNT', 'SUM(REVENUE.NEW_SUBSCRIBER_COUNT)', 'First-ever subscriptions (flow)'],
  ['METRIC_CHURNED_SUBSCRIBER_COUNT', 'SUM(REVENUE.CHURNED_SUBSCRIBER_COUNT)', 'Subscriptions ended (flow)'],
];
export const CUBE_DIMENSION_NAMES = CUBE_DIMENSIONS.map(([n]) => n);
export const CUBE_METRIC_NAMES = CUBE_METRICS.map(([n]) => n);

const CUBE_COMMENT =
  'Daily revenue and Acme Connect MRR cube over FCT_REVENUE_DAILY (test accounts and cancellations excluded). ' +
  "Always filter DIM_REVENUE_BASIS = 'recognized' (the reported basis; 'booked' for bookings): every row exists once per basis. " +
  'Revenue, margin, shipment and MRR-movement metrics are flows: sum them over the days of the period. ' +
  'MRR, ARR and subscriber counts are levels: read one day per period, with DIM_IS_LATEST_RECORD_MONTH = TRUE for a single month or the current value, ' +
  'DIM_IS_LAST_DAY_OF_MONTH = TRUE for month-end trends. Use for: total, freight and subscription revenue, gross margin, shipment volume, MRR, ARR, ' +
  'subscribers and MRR movement by day, month, region or segment. Not for: per-account, carrier, lane or mode detail (use FCT_SHIPMENTS, FCT_SUBSCRIPTIONS), ' +
  'billing and receivables (FCT_INVOICES), or plan figures (FCT_REVENUE_FORECAST).';

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const csvField = (v) => {
  if (v === null || v === undefined) return '';
  if (v === true) return 'TRUE';
  if (v === false) return 'FALSE';
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const sqlString = (s) => "'" + s.replace(/'/g, "''") + "'";
const qualified = (t) => DATABASE + '.' + t.schema + '.' + t.name;

/** Every table's CSV text, keyed by file name. */
export function generateAcmeDataset() {
  const rows = generate();
  const files = {};
  for (const t of TABLES) {
    const names = t.columns.map((col) => col.name);
    const data = rows[t.name];
    const fields = Object.keys(data[0]);
    if (fields.length !== names.length || fields.some((f) => !names.includes(f))) {
      throw new Error(t.name + ': row fields [' + fields.join(', ') + '] do not match its columns');
    }
    files[t.file] = [names.join(','), ...data.map((row) => names.map((n) => csvField(row[n])).join(','))].join('\n') + '\n';
  }
  return files;
}

/** sha256sum format: "shasum -a 256 -c data.sha256" checks a local data/ directory. */
export function renderChecksums(files) {
  const lines = Object.keys(files)
    .sort()
    .map((f) => createHash('sha256').update(files[f]).digest('hex') + '  data/' + f);
  return lines.join('\n') + '\n';
}

export const rowCount = (csv) => csv.split('\n').length - 2;

const HEADER = ['-- GENERATED by scripts/acme/generate.mjs. Do not edit: change the generator and rerun it.', '--'];

export function renderSetupSql() {
  const lines = [
    ...HEADER,
    '-- Acme Freight sample warehouse: database ' + DATABASE + ', schemas RAW, STAGING and MARTS,',
    '-- the CUBE_REVENUE_DAILY semantic view and the read-only role ' + READER_ROLE + '.',
    '-- Steps and prerequisites: packs/acme/warehouse/README.md. In short, from packs/acme/warehouse:',
    '--',
    '--   node ../../../scripts/acme/generate.mjs   # writes data/*.csv',
    '--   snow sql -f setup.sql                       # or: snowsql -f setup.sql',
    '--',
    '-- Needs SYSADMIN (database, data) and SECURITYADMIN (role, grants). Safe to rerun:',
    '-- the database, schemas and role are created if missing; tables, views, the stage',
    '-- and the semantic view are replaced and reloaded, so a rerun restores the data.',
    '-- Account-specific grants (warehouse, service user) are in the README, not here.',
    '',
    'USE ROLE SYSADMIN;',
    'CREATE DATABASE IF NOT EXISTS ' + DATABASE + ' COMMENT = ' + sqlString('Acme Freight: fictional sample data for query.new evals (scripts/acme/generate.mjs, seed ' + SEED + ').') + ';',
    'CREATE SCHEMA IF NOT EXISTS ' + DATABASE + '.RAW COMMENT = ' + sqlString('Source extracts (CRM, TMS) loaded unchanged. Not for reporting.') + ';',
    'CREATE SCHEMA IF NOT EXISTS ' + DATABASE + '.STAGING COMMENT = ' + sqlString('Typed, renamed views over RAW. Intermediate layer, not for reporting.') + ';',
    'CREATE SCHEMA IF NOT EXISTS ' + DATABASE + '.MARTS COMMENT = ' + sqlString('Reporting tables and the CUBE_REVENUE_DAILY semantic view. The answer surface.') + ';',
    '',
    '-- Load files. PUT reads data/ relative to the directory the client runs in.',
    'CREATE OR REPLACE FILE FORMAT ' + DATABASE + '.RAW.ACME_CSV',
    "  TYPE = CSV SKIP_HEADER = 1 FIELD_OPTIONALLY_ENCLOSED_BY = '\"' NULL_IF = ('') EMPTY_FIELD_AS_NULL = TRUE;",
    'CREATE OR REPLACE STAGE ' + DATABASE + '.RAW.ACME_LOAD FILE_FORMAT = ' + DATABASE + '.RAW.ACME_CSV',
    '  COMMENT = ' + sqlString('Load stage for scripts/acme/generate.mjs output.') + ';',
    'PUT file://data/*.csv @' + DATABASE + '.RAW.ACME_LOAD AUTO_COMPRESS = TRUE OVERWRITE = TRUE;',
  ];
  for (const t of TABLES) {
    lines.push('', 'CREATE OR REPLACE TABLE ' + qualified(t) + ' (');
    t.columns.forEach((col, i) => {
      const comment = col.comment ? ' COMMENT ' + sqlString(col.comment) : '';
      lines.push('  ' + col.name + ' ' + col.type + comment + (i < t.columns.length - 1 ? ',' : ''));
    });
    lines.push(') COMMENT = ' + sqlString(t.comment) + ';');
    lines.push('COPY INTO ' + qualified(t) + ' FROM @' + DATABASE + '.RAW.ACME_LOAD FILES = (' + sqlString(t.file + '.gz') + ') ON_ERROR = ABORT_STATEMENT;');
  }
  for (const v of STAGING_VIEWS) {
    lines.push('', 'CREATE OR REPLACE VIEW ' + DATABASE + '.STAGING.' + v.name + ' COMMENT = ' + sqlString(v.comment) + ' AS', ...v.sql.slice(0, -1), v.sql.at(-1) + ';');
  }
  const revenue = TABLES.find((t) => t.name === 'FCT_REVENUE_DAILY');
  const list = (items) => items.map((item, i) => item + (i < items.length - 1 ? ',' : ''));
  lines.push(
    '',
    'CREATE OR REPLACE SEMANTIC VIEW ' + CUBE,
    '  TABLES (',
    '    REVENUE AS ' + qualified(revenue) + ' PRIMARY KEY (DATE_DAY, REVENUE_BASIS, REGION, SEGMENT)',
    "      WITH SYNONYMS = ('revenue', 'mrr', 'arr', 'daily revenue') COMMENT = " + sqlString(revenue.comment),
    '  )',
    '  DIMENSIONS (',
    ...list(CUBE_DIMENSIONS.map(([name, column, comment]) => '    REVENUE.' + name + ' AS REVENUE.' + column + ' COMMENT = ' + sqlString(comment))),
    '  )',
    '  METRICS (',
    ...list(CUBE_METRICS.map(([name, expr, comment]) => '    REVENUE.' + name + ' AS ' + expr + ' COMMENT = ' + sqlString(comment))),
    '  )',
    '  COMMENT = ' + sqlString(CUBE_COMMENT) + ';',
    '',
    '-- Read-only role: USAGE and SELECT, nothing else (docs/SNOWFLAKE_SETUP.md).',
    'USE ROLE SECURITYADMIN;',
    'CREATE ROLE IF NOT EXISTS ' + READER_ROLE + ' COMMENT = ' + sqlString('Read-only access to ' + DATABASE + ' for query.new.') + ';',
    'GRANT ROLE ' + READER_ROLE + ' TO ROLE SYSADMIN;',
    'GRANT USAGE ON DATABASE ' + DATABASE + ' TO ROLE ' + READER_ROLE + ';',
  );
  for (const schema of ['RAW', 'STAGING', 'MARTS']) {
    const s = DATABASE + '.' + schema;
    lines.push(
      'GRANT USAGE ON SCHEMA ' + s + ' TO ROLE ' + READER_ROLE + ';',
      'GRANT SELECT ON ALL TABLES IN SCHEMA ' + s + ' TO ROLE ' + READER_ROLE + ';',
      'GRANT SELECT ON ALL VIEWS IN SCHEMA ' + s + ' TO ROLE ' + READER_ROLE + ';',
      'GRANT SELECT ON FUTURE TABLES IN SCHEMA ' + s + ' TO ROLE ' + READER_ROLE + ';',
      'GRANT SELECT ON FUTURE VIEWS IN SCHEMA ' + s + ' TO ROLE ' + READER_ROLE + ';',
    );
  }
  lines.push(
    'GRANT SELECT ON ALL SEMANTIC VIEWS IN SCHEMA ' + DATABASE + '.MARTS TO ROLE ' + READER_ROLE + ';',
    'GRANT SELECT ON FUTURE SEMANTIC VIEWS IN SCHEMA ' + DATABASE + '.MARTS TO ROLE ' + READER_ROLE + ';',
    '',
  );
  return lines.join('\n');
}

/** Read-only checks to run as the reader role after setup: every row's OK must be TRUE. */
export function renderVerifySql(files) {
  const counts = TABLES.map((t) => "  SELECT '" + qualified(t) + "' AS CHECK_NAME, COUNT(*) AS ACTUAL, " + rowCount(files[t.file]) + ' AS EXPECTED FROM ' + qualified(t));
  const [header, ...lines] = files['fct_revenue_daily.csv'].trimEnd().split('\n');
  const at = Object.fromEntries(header.split(',').map((name, i) => [name, i]));
  let total = 0;
  let endMrr = 0;
  for (const line of lines) {
    const f = line.split(',');
    if (f[at.REVENUE_BASIS] !== 'recognized') continue;
    total += Math.round(Number(f[at.TOTAL_REVENUE_USD]) * 100);
    if (f[at.DATE_DAY] === END) endMrr += Math.round(Number(f[at.MRR_USD]) * 100);
  }
  return [
    ...HEADER,
    '-- Read-only checks after setup.sql, as the reader role: every row must have OK = TRUE.',
    '-- Secondary roles are turned off first, so only ' + READER_ROLE + "'s grants count.",
    '--   snow sql -f verify.sql',
    '',
    'USE SECONDARY ROLES NONE;',
    'USE ROLE ' + READER_ROLE + ';',
    'SELECT CHECK_NAME, ACTUAL, EXPECTED, ACTUAL = EXPECTED AS OK FROM (',
    counts.join('\n  UNION ALL\n'),
    '  UNION ALL',
    "  SELECT 'cube total revenue, recognized', SUM(METRIC_TOTAL_REVENUE), " + cents(total) + ' FROM SEMANTIC_VIEW(',
    '    ' + CUBE + " METRICS METRIC_TOTAL_REVENUE WHERE DIM_REVENUE_BASIS = 'recognized')",
    '  UNION ALL',
    "  SELECT 'cube MRR on " + END + "', SUM(METRIC_MRR), " + cents(endMrr) + ' FROM SEMANTIC_VIEW(',
    '    ' + CUBE + " DIMENSIONS DIM_DATE METRICS METRIC_MRR WHERE DIM_REVENUE_BASIS = 'recognized' AND DIM_DATE = '" + END + "')",
    ')',
    'ORDER BY CHECK_NAME;',
    '',
  ].join('\n');
}

const root = fileURLToPath(new URL('../../', import.meta.url));
export const WAREHOUSE_DIR = join(root, 'packs/acme/warehouse');

/** The committed outputs, by file name under packs/acme/warehouse. */
export function renderWarehouseFiles(files = generateAcmeDataset()) {
  return { 'setup.sql': renderSetupSql(), 'verify.sql': renderVerifySql(files), 'data.sha256': renderChecksums(files) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = generateAcmeDataset();
  const outputs = renderWarehouseFiles(files);
  if (process.argv.includes('--check')) {
    const stale = Object.keys(outputs).filter((f) => {
      try {
        return readFileSync(join(WAREHOUSE_DIR, f), 'utf8') !== outputs[f];
      } catch {
        return true;
      }
    });
    if (stale.length) {
      console.error('packs/acme/warehouse/{' + stale.join(',') + '} stale: run node scripts/acme/generate.mjs');
      process.exit(1);
    }
    console.log('packs/acme/warehouse is up to date');
  } else {
    mkdirSync(join(WAREHOUSE_DIR, 'data'), { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(WAREHOUSE_DIR, 'data', f), text);
    for (const [f, text] of Object.entries(outputs)) writeFileSync(join(WAREHOUSE_DIR, f), text);
    const counts = Object.entries(files).map(([f, text]) => f + ': ' + rowCount(text) + ' rows');
    console.log('Wrote ' + relative(root, WAREHOUSE_DIR) + '/{setup.sql,verify.sql,data.sha256} and data/:\n  ' + counts.join('\n  '));
  }
}
