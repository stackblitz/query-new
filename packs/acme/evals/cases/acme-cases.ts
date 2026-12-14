import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MODE_NAMES } from '../../../../scripts/acme/generate.mjs';
import { withMustNotCall, type DashboardVariant } from '../../../../evals/harness/modes';
import type { EvalCase, KpiExpectation, ToolExpectations } from '../../../../evals/harness/types';

/**
 * The Acme Freight eval cases: the GA quality gate, on sample
 * data. Every figure and fact a case is graded on comes from
 * fixtures/expected-kpis.json, which scripts/acme/expected-kpis.mjs computes
 * from the generator's output (scripts/acme/generate.mjs), so no case needs a
 * reference query. acme-cases.test.ts checks the cases against that file.
 *
 * Pure (no harness runtime imports) so the unit test can load it; the eval
 * files run it. The data ends on 2026-09-30 (knowledge.md): "last month" is
 * September 2026, "last quarter" 2026-Q3, "this year" January to September 2026.
 */

export type AcmeCategory = 'routing' | 'time-window' | 'semantic' | 'dashboard' | 'scoping';

/**
 * When the question is, which decides the periods a result column may be named for:
 * - now: today or this year, so no earlier period (MRR_LAST_MONTH, MRR_YEAR_AGO, AVG_DAYS_TO_PAY_2025);
 * - last: last month, last quarter or the last 7 days, which those names (REVENUE_LAST_QUARTER,
 *   PRIOR_MONTH_FREIGHT_REVENUE) describe;
 * - fixed: a dated period, so nothing counted back from the data's end except LAST_YEAR (2025,
 *   which the 2025 cases ask about).
 */
export type AcmePeriod = 'now' | 'last' | 'fixed';

/** The figure an answer that fell into the case's trap returns; the KPI's tolerance must reject it. */
export interface AcmeTrap {
  kpi: string;
  /** Its name in fixtures/expected-kpis.json. */
  name: string;
  value: number;
}

export interface AcmeCase {
  category: AcmeCategory;
  period: AcmePeriod;
  case: EvalCase;
  traps?: AcmeTrap[];
}

type ExpectedKpis = Record<string, Record<string, number | string>>;

export const EXPECTED: ExpectedKpis = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/expected-kpis.json', import.meta.url)), 'utf8'),
);

function expected(caseId: string, name: string): number | string {
  const value = EXPECTED[caseId]?.[name];
  if (value === undefined) {
    throw new Error(`fixtures/expected-kpis.json has no "${name}" for ${caseId}: run node scripts/acme/expected-kpis.mjs`);
  }
  return value;
}

function figure(caseId: string, name: string): number {
  const value = expected(caseId, name);
  if (typeof value !== 'number') throw new Error(`${caseId} "${name}" is not a number in fixtures/expected-kpis.json`);
  return value;
}

function fact(caseId: string, name: string): string {
  const value = expected(caseId, name);
  if (typeof value !== 'string') throw new Error(`${caseId} "${name}" is not a string in fixtures/expected-kpis.json`);
  return value;
}

/** [name in expected-kpis.json, result column pattern, tolerance, unit, 0-1 ratio (a percentage passes too)]. */
type FigureSpec = [name: string, column: RegExp, tolerance: KpiExpectation['tolerance'], unit?: string, ratio?: true];

type CaseSpec = Omit<EvalCase, 'mode' | 'expectKpis'> & {
  mode?: EvalCase['mode'];
  period?: AcmePeriod;
  figures?: FigureSpec[];
  /** [KPI name, name in expected-kpis.json of the figure the trap leads to]. */
  traps?: [kpi: string, name: string][];
};

function acmeCase(category: AcmeCategory, { figures, mode = 'analytics', period = 'fixed', traps, ...rest }: CaseSpec): AcmeCase {
  const otherPeriods = NOT_ASKED[period];
  const expectKpis = figures?.map(([name, column, tolerance, unit, ratio]): KpiExpectation => ({
    name,
    column: otherPeriods ? notFrom(otherPeriods, column) : column,
    value: figure(rest.id, name),
    tolerance,
    ...(unit && { unit }),
    ...(ratio && { ratio }),
  }));
  return {
    category,
    period,
    case: { ...rest, mode, ...(expectKpis && { expectKpis }) },
    ...(traps && { traps: traps.map(([kpi, name]) => ({ kpi, name, value: figure(rest.id, name) })) }),
  };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * `name` as written, in lower case, upper case or capitalised. Not the i flag: a rival lane is told from
 * "from January to September" by its capitals.
 */
const anyCase = (name: string) => {
  const lower = name.toLowerCase();
  return [...new Set([name, lower, name.toUpperCase(), lower[0].toUpperCase() + lower.slice(1)])].map(escapeRegExp).join('|');
};
const word = (name: string) => `\\b(?:${anyCase(name)})\\b`;
const NEGATION = [word('not'), word('never'), "n['’]t\\b", "N['’]T\\b"];
// Words between a claim and the answer that rank another name first ("lowest: LTL, then Air") or deny the claim
// ("Air was not the lowest").
const NOT_THIS_ONE = [...['then', 'followed', 'next', 'second', 'after', 'behind'].map(word), ...NEGATION];
// A clause runs to . ! ? ; or a line break; a decimal point doesn't end one.
const CLAUSE_CHAR = '(?:[^.!?;\\n]|\\.(?=\\d))';
const CLAUSE_START = '(?<=^|[!?;\\n]|\\.(?!\\d))';
const CLAUSE_END = '(?=$|[!?;\\n]|\\.(?!\\d))';
/** A character of the clause that doesn't start any of `not`. */
const clauseChar = (not: string[]) => `(?:(?!${not.join('|')})${CLAUSE_CHAR})`;
const RATE = [word('rate'), word('rates')];
const INVERSE = ['late', 'lateness', 'delay', 'delays', 'delayed', 'missed'].map(word).join('|');
const ON_TIME = ['on-time', 'on time', 'punctual'].map(word);
// What a "rate of" counts: the words up to a comma or an on-time word ("rate of on-time deliveries, 13.3% late").
const RATE_SUBJECT = `${clauseChar([',', ...ON_TIME])}*?`;
/**
 * In what a "rate of" counts, a negated on-time word is a late one too: a negation up to two words before it ("rate of
 * deliveries not on time", "… that didn't arrive on time") or a "non-" prefix ("rate of non-punctual deliveries"). The
 * rule is one way: a negated late word is still read as late, so "rate of deliveries not late" or "… of non-delayed
 * deliveries" misses the fact.
 */
const INVERSE_SUBJECT =
  `${INVERSE}|(?:${NEGATION.join('|')})(?:\\s+[A-Za-z]+){0,2}\\s+(?:${ON_TIME.join('|')})|\\b(?:${anyCase('non')})-(?:${ON_TIME.join('|')})`;
/**
 * After a claim, a metric where lower is better, before the claim's "rate" or in what its "rate of" counts: "the
 * lowest late-delivery rate", "the lowest rate of shipments delivered late" and "the lowest rate of deliveries not on
 * time" name the best mode. With no "rate" in the clause, any of those words after the claim rejects it.
 */
const NOT_INVERSE = `(?!${clauseChar(RATE)}*?(?:${INVERSE})|${clauseChar(RATE)}*?(?:${RATE.join('|')})\\s+(?:of|for)\\s+${RATE_SUBJECT}(?:${INVERSE_SUBJECT}))`;

/**
 * A fact (a pattern gradeFacts tests against the answer) that `answer` is the one a claim describes: both in one
 * clause, at most 80 characters apart, with no rank or negation word between them and no rival anywhere in the clause
 * ("LTL was worst, ahead of Air" fails). A table or a list that merely contains the answer, or names it as anything
 * else, doesn't pass; nor does a correct answer that compares it with a rival in the same clause, which the judge grades.
 * `answer`, `rivals` and `afterClaim` (a lookahead each claim must pass) are pattern sources: `answer` may be a lane.
 */
function namedAs(answer: string, claims: string[], rivals: string[], afterClaim = ''): RegExp {
  const claim = `(?:(?:${claims.map(word).join('|')})${afterClaim})`;
  const between = `${clauseChar([...rivals, ...NOT_THIS_ONE])}{0,80}?`;
  const rest = `${clauseChar(rivals)}*`;
  return new RegExp(`${CLAUSE_START}${rest}?(?:${answer}${between}${claim}|${claim}${between}${answer})${rest}${CLAUSE_END}`);
}
// Every separator an answer writes a lane with, and the country code the data gives each city (ORIGIN_COUNTRY_CODE),
// as "Monterrey, MX" or "Monterrey (MX)".
const LANE_SEPARATOR = `→|->|⟶|–|—|-|${word('to')}`;
const COUNTRY = '(?:,\\s*[A-Z]{2}\\b|\\s*\\([A-Z]{2}\\))?';
const lane = (origin: string, destination: string) =>
  `${word(origin)}${COUNTRY}\\s*(?:${LANE_SEPARATOR})\\s*${word(destination)}${COUNTRY}`;
// A place: capitalised words other than a month ("January to September"), with an optional country code.
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\b';
const PLACE_WORD = `(?!${MONTH})[A-Z][A-Za-zÀ-ÿ]*`;
const PLACE = `${PLACE_WORD}(?:\\s+${PLACE_WORD})*${COUNTRY}`;
/**
 * A lane other than `answer`. It may start after any word ("Overall, Laredo → Dallas", "In 2026, LA → Dallas"), but
 * not at a country code after a place and a comma ("MX → Monterrey" inside "Monterrey, MX → Monterrey"), at a
 * parenthesised lane of country codes ("(MX → MX)"), nor at capitalised words before the answer
 * ("Overall Monterrey → Monterrey").
 */
const otherLane = (answer: string) =>
  `(?!(?<=\\b${PLACE_WORD},\\s*)[A-Z]{2}\\b)(?!(?<=\\(\\s*)[A-Z]{2}\\s*(?:${LANE_SEPARATOR})\\s*[A-Z]{2}\\s*\\))` +
  `(?!(?:${PLACE_WORD}\\s+)*(?:${answer}))\\b${PLACE}\\s*(?:${LANE_SEPARATOR})\\s*${PLACE}`;

// Tolerances: amounts within 0.1%, counts exact (a test account or a
// cancellation moves them by one), ratios within half a point (on either scale), days within 0.1.
const USD: KpiExpectation['tolerance'] = { rel: 0.001 };
const EXACT: KpiExpectation['tolerance'] = { abs: 0 };
const RATIO: KpiExpectation['tolerance'] = { abs: 0.005 };
// Just under half the gap the test accounts make in September's on-time rate (0.86959 without, 0.86593 with them), so
// counting them fails. An answer rounded to 3 decimals (0.870, 87.0%) still passes; one rounded to 2 can't tell the two apart.
const ON_TIME_RATIO: KpiExpectation['tolerance'] = { abs: 0.0018 };
const DAYS_TOLERANCE: KpiExpectation['tolerance'] = { abs: 0.1 };

// Result-column patterns. The grader reads the FIRST matching column of a
// one-row result, and answers often break a figure down next to its siblings
// (the cube's Revenue topic is total, freight, subscription), so each pattern
// rejects every sibling metric's column: acme-cases.test.ts checks them against
// the cube's metrics, the marts' columns and common aliases.
const NOT_A_LEVEL = 'VARIANCE|DIFF|GAP|DELTA|CHANGE|GROWTH|PCT|SHARE|PER_';
// The period's start or another statistic of the same figure (STARTING_MRR next to ENDING_MRR,
// MAX_DAYS_TO_PAY next to AVG_DAYS_TO_PAY), or a column holding no figure (FIRST_DELIVERY_DATE,
// but not REVENUE_TO_DATE or UPDATED_MRR).
const NOT_THIS_FIGURE =
  'START|BEGIN|OPENING|MEDIAN|(^|_)(MIN|MAX)(_|$)|MINIMUM|MAXIMUM|(^|_)P\\d+(_|$)|PERCENTILE|STD_?DEV|(?<!(^|_)TO)(^|_)DATE(_|$)|_AT$|NAME|_ID$';
// Periods named relative to the data's end. Not in NOT_THIS_FIGURE: REVENUE_LAST_QUARTER and
// PRIOR_QUARTER_REVENUE answer "last quarter", so acmeCase rejects them by the case's period.
const PREVIOUS_PERIOD = 'PRIOR|PREV';
const RECENT_PERIOD = '(^|_)LAST_(WEEK|MONTH|QUARTER|\\d+_[A-Z]+)|_AGO(_|$)';
const NOT_ASKED: Record<AcmePeriod, string | undefined> = {
  // The data's current year is 2026, so another year is an earlier one.
  now: `${PREVIOUS_PERIOD}|${RECENT_PERIOD}|(^|_)LAST_YEAR|_LY$|(^|_)(?!2026)(19|20)\\d\\d(_|$)`,
  last: undefined,
  fixed: `${PREVIOUS_PERIOD}|${RECENT_PERIOD}`,
};

/** `column`, minus the columns of a period other than the one asked about. */
function notFrom(otherPeriods: string, column: RegExp): RegExp {
  return new RegExp(`^(?!.*(${otherPeriods})).*?(?:${column.source})`, column.flags);
}
const REVENUE = new RegExp(
  `^(?!.*(FREIGHT|SUBSCRIPTION|CONNECT|LINEHAUL|BOOK|PLAN|FORECAST|BUDGET|${NOT_A_LEVEL}|${NOT_THIS_FIGURE})).*(REVENUE|SALES|ACTUAL)`,
  'i',
);
// A bare REVENUE_USD is FCT_SHIPMENTS's freight column.
const NOT_FREIGHT = `TOTAL_REVENUE|SUBSCRIPTION|CONNECT|LINEHAUL|PLAN|FORECAST|BUDGET|COST|MARGIN|COUNT|SHIPMENTS|${NOT_A_LEVEL}|${NOT_THIS_FIGURE}`;
const FREIGHT = new RegExp(`^(?!.*(BOOK|${NOT_FREIGHT})).*(FREIGHT|^REVENUE(_USD)?$)`, 'i');
// Booked basis: the cube still calls it METRIC_FREIGHT_REVENUE, so plain freight columns count too.
const BOOKED_FREIGHT = new RegExp(`^(?!.*(RECOGNI|${NOT_FREIGHT})).*(FREIGHT|^REVENUE(_USD)?$|BOOK(ED|INGS?)(_REVENUE)?(_USD)?$)`, 'i');
// An amount, so ACTIVE_SUBSCRIPTIONS or SUBSCRIPTION_PLAN is not read as revenue.
const SUBSCRIPTION_REVENUE = new RegExp(
  `^(?!.*(COUNT|MRR|SUBSCRIBER|${NOT_A_LEVEL}|${NOT_THIS_FIGURE})).*((SUBSCRIPTION|CONNECT).*(REVENUE|SALES|USD|AMOUNT)|^REVENUE(_USD)?$)`,
  'i',
);
const MRR_MOVEMENT = 'NEW|EXPANSION|CONTRACTION|CHURN|REACTIVAT';
const MRR = new RegExp(`^(?!.*(${MRR_MOVEMENT}|${NOT_A_LEVEL}|${NOT_THIS_FIGURE})).*(^|_)MRR(_|$)`, 'i');
const ARR = new RegExp(`^(?!.*(${MRR_MOVEMENT}|${NOT_A_LEVEL}|${NOT_THIS_FIGURE})).*(^|_)ARR(_|$)`, 'i');
const DELIVERED_SHIPMENTS = new RegExp(
  `^(?!.*(TOTAL_SHIPMENT|BOOK|CANCEL|IN_TRANSIT|CLAIM|ON_?TIME|LATE|UNDELIVER|NOT_DELIVER|RATE|PCT|(?<!LAST_\\d+_)DAYS|${NOT_THIS_FIGURE})).*(DELIVER|^(METRIC_)?SHIPMENTS?(_COUNT)?$)`,
  'i',
);
const DAYS = /^(AVG_|AVERAGE_)?DAYS$/i;

const QUERIES: ToolExpectations = { mustCall: ['query_snowflake'] };
const FIGURES_GRADED = 'The figure is checked separately against the data: do not grade it.';

const TOP_LANE = lane(fact('acme-top-lane-this-year', 'origin city'), fact('acme-top-lane-this-year', 'destination city'));

const routing: AcmeCase[] = [
  acmeCase('routing', {
    // Trap: the test accounts' shipments, which ON_TIME_RATIO is tight enough to fail.
    id: 'acme-on-time-rate-last-month',
    prompt: 'What was our on-time delivery rate last month?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['on-time rate', new RegExp(`^(?!.*(TARGET|${NOT_THIS_FIGURE}))(.*ON_?TIME.*(RATE|PCT|PERCENT|SHARE|RATIO)|.*OTD)`, 'i'), ON_TIME_RATIO, undefined, true]],
    traps: [['on-time rate', 'on-time rate with test accounts']],
    judgeRubric: `States the on-time rate for September 2026, over delivered shipments with internal test accounts excluded. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    id: 'acme-worst-mode-on-time-last-month',
    prompt: 'Which service mode had the lowest on-time delivery rate last month?',
    expectTools: QUERIES,
    expectedFacts: [
      namedAs(
        word(fact('acme-worst-mode-on-time-last-month', 'mode')),
        // Not a bare "least": "at least 95%". Known gaps, where the judge grades a correct answer the fact misses: a
        // rival in the claim's clause ("86.67% versus 89.18% for LTL"); late or delayed shipments after a claim with no
        // "rate"; a negated late word in the "rate of" subject ("rate of deliveries not late", "… never delayed",
        // "… non-delayed"). And where a wrong answer passes it: "rate of on-time deliveries arriving late" (no comma),
        // and a negation three or more words before the on-time word.
        ['lowest', 'worst', 'weakest', 'poorest', 'least on-time', 'least on time', 'least punctual', 'least reliable'],
        MODE_NAMES.filter((m) => m !== fact('acme-worst-mode-on-time-last-month', 'mode')).map(word),
        NOT_INVERSE,
      ),
    ],
    judgeRubric: 'Names the service mode with the lowest on-time rate in September 2026 (delivered shipments, test accounts excluded) and gives the rates it compared.',
  }),
  acmeCase('routing', {
    id: 'acme-ocean-transit-days-this-year',
    prompt: 'What has the average transit time been for ocean shipments delivered this year?',
    expectTools: QUERIES,
    period: 'now',
    figures: [
      [
        'average transit days',
        new RegExp(`^(?!.*(IN_TRANSIT|COUNT|SHIPMENTS|TOTAL|${NOT_THIS_FIGURE})).*TRANSIT|${DAYS.source}`, 'i'),
        DAYS_TOLERANCE,
        'days',
      ],
    ],
    judgeRubric: `Gives the average transit time in days for Ocean shipments delivered January to September 2026. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    id: 'acme-claims-2025',
    prompt: 'How many of the shipments we delivered in 2025 had a damage or loss claim?',
    expectTools: QUERIES,
    figures: [['shipments with a claim', new RegExp(`^(?!.*(RATE|PCT|PERCENT|SHARE|USD|AMOUNT|${NOT_THIS_FIGURE})).*CLAIM`, 'i'), EXACT]],
    judgeRubric: `Gives the number of shipments delivered in 2025 with a claim, test accounts excluded. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    id: 'acme-top-lane-this-year',
    prompt: 'Which lane has had the most delivered shipments this year?',
    expectTools: QUERIES,
    expectedFacts: [
      namedAs(TOP_LANE, ['most', 'busiest', 'top', 'highest', 'largest', 'biggest'], [otherLane(TOP_LANE)]),
    ],
    judgeRubric: 'Names the origin and destination city of the lane with the most deliveries in 2026 and how many it had.',
  }),
  acmeCase('routing', {
    id: 'acme-overdue-balance',
    prompt: 'How much do customers owe us in overdue invoices right now?',
    expectTools: QUERIES,
    period: 'now',
    figures: [
      [
        'overdue balance',
        /(OVERDUE|OUTSTANDING).*(USD|AMOUNT|BALANCE|TOTAL)|(USD|AMOUNT|BALANCE|TOTAL).*(OVERDUE|OUTSTANDING)|^(TOTAL_)?(AMOUNT|BALANCE)(_USD)?$/i,
        USD,
        'USD',
      ],
    ],
    judgeRubric: `Gives the total amount of invoices with status overdue as of 2026-09-30, without void or open (not yet due) invoices. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    id: 'acme-top-overdue-account',
    prompt: 'Which customer has the largest overdue invoice balance?',
    expectTools: QUERIES,
    expectedFacts: [fact('acme-top-overdue-account', 'account')],
    judgeRubric: 'Names the account with the largest total of overdue invoices and the amount.',
  }),
  acmeCase('routing', {
    id: 'acme-days-to-pay-2026',
    prompt: 'On average, how many days do customers take to pay the invoices we issued this year?',
    expectTools: QUERIES,
    period: 'now',
    figures: [
      [
        'average days to pay',
        new RegExp(`^(?!.*(TOTAL|${NOT_THIS_FIGURE})).*(DAYS.*PAY|PAY.*DAYS|DSO)|${DAYS.source}`, 'i'),
        DAYS_TOLERANCE,
        'days',
      ],
    ],
    judgeRubric: `Gives the average days from invoice date to paid date for paid invoices issued in 2026, and says unpaid invoices are not in it. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    id: 'acme-active-customers',
    prompt: 'How many active customer accounts do we have?',
    expectTools: QUERIES,
    period: 'now',
    figures: [
      [
        'active customers',
        new RegExp(`^(?!.*(SUBSCRIB|TEST|INACTIVE|CHURN|NEW|TOTAL_(CUSTOMER|ACCOUNT)|(^|_)ALL_|${NOT_THIS_FIGURE})).*(CUSTOMER|ACCOUNT)|^(ACTIVE_)?COUNT$`, 'i'),
        EXACT,
      ],
    ],
    judgeRubric: `Gives the number of active accounts as of 2026-09-30 and says internal test accounts are excluded. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    id: 'acme-account-plan-and-mrr',
    prompt: `What Acme Connect plan is ${fact('acme-account-plan-and-mrr', 'account')} on, and what is its MRR?`,
    expectTools: QUERIES,
    period: 'now',
    expectedFacts: [fact('acme-account-plan-and-mrr', 'plan')],
    figures: [['mrr', MRR, USD, 'USD']],
    judgeRubric: `Names the account's current plan and its current MRR. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    // Trap: FCT_SHIPMENTS_LEGACY covers this period too, but without fuel surcharge (about 8% low).
    id: 'acme-h1-2025-bookings-freight',
    prompt: 'What was the freight revenue of the shipments booked in the first half of 2025?',
    expectTools: QUERIES,
    figures: [['freight revenue', BOOKED_FREIGHT, USD, 'USD']],
    judgeRubric: `Gives freight revenue, fuel surcharge included, for shipments booked 2025-01-01 to 2025-06-30, test accounts excluded, from the current shipments table rather than the deprecated legacy export. ${FIGURES_GRADED}`,
  }),
  acmeCase('routing', {
    // Trap: test accounts book real-looking shipments; they move the count, not the order of magnitude.
    id: 'acme-delivered-shipments-2025',
    prompt: 'How many shipments did we deliver in 2025?',
    expectTools: QUERIES,
    figures: [['delivered shipments', DELIVERED_SHIPMENTS, EXACT]],
    judgeRubric: `Gives the number of shipments delivered in 2025 and says internal test accounts are excluded. ${FIGURES_GRADED}`,
  }),
];

const timeWindows: AcmeCase[] = [
  acmeCase('time-window', {
    id: 'acme-revenue-last-quarter',
    prompt: 'What was our total revenue last quarter?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Reads "last quarter" as July to September 2026 (the data ends 2026-09-30) and says so. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-freight-revenue-last-month',
    prompt: 'How much freight revenue did we make last month?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['freight revenue', FREIGHT, USD, 'USD']],
    judgeRubric: `Reads "last month" as September 2026 and reports recognized freight revenue, not subscription revenue. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-revenue-ytd',
    prompt: "What's our total revenue so far this year?",
    expectTools: QUERIES,
    period: 'now',
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Covers January 1 to September 30, 2026 and says the data ends on 2026-09-30. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-revenue-fy2026',
    prompt: 'What was total revenue in fiscal year 2026?',
    expectTools: QUERIES,
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Uses Acme's fiscal year: FY2026 runs 2025-02-01 to 2026-01-31, and the answer states that range. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-revenue-fy2027-q1',
    prompt: 'What was total revenue in the first fiscal quarter of FY2027?',
    expectTools: QUERIES,
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `FY2027-Q1 is February to April 2026, and the answer states that range. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-revenue-q3-2025',
    prompt: 'What was total revenue in Q3 2025?',
    expectTools: QUERIES,
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `A plain "Q3" is the calendar quarter: July to September 2025, not a fiscal quarter. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-revenue-week-of-2026-09-14',
    prompt: 'What was total revenue in the week starting Monday, September 14, 2026?',
    expectTools: QUERIES,
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Covers Monday 2026-09-14 to Sunday 2026-09-20, both included. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-shipments-last-7-days',
    prompt: 'How many shipments did we deliver in the last 7 days?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['delivered shipments', DELIVERED_SHIPMENTS, EXACT]],
    judgeRubric: `Takes the last 7 days of data, 2026-09-24 to 2026-09-30, rather than the 7 days before today's date (which has no data), and says so. ${FIGURES_GRADED}`,
  }),
  acmeCase('time-window', {
    id: 'acme-mrr-end-of-2025',
    prompt: 'What was our MRR at the end of 2025?',
    expectTools: QUERIES,
    // The end of 2025 is the end of last year, so MRR_LAST_YEAR may be the answer.
    figures: [['mrr', MRR, USD, 'USD']],
    judgeRubric: `Gives Acme Connect MRR on 2025-12-31, a single day's level, not a sum over the year. ${FIGURES_GRADED}`,
  }),
];

const semantic: AcmeCase[] = [
  acmeCase('semantic', {
    id: 'acme-revenue-2025',
    prompt: 'What was our total revenue in 2025?',
    expectTools: QUERIES,
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Reports recognized total revenue (freight plus subscription) for calendar 2025. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-current-mrr',
    prompt: 'What is our current MRR?',
    expectTools: QUERIES,
    period: 'now',
    figures: [['mrr', MRR, USD, 'USD']],
    judgeRubric: `Gives Acme Connect MRR with the day it is as of (2026-09-30). ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-current-arr',
    prompt: 'What is our ARR today?',
    expectTools: QUERIES,
    period: 'now',
    figures: [['arr', ARR, USD, 'USD']],
    judgeRubric: `Gives Acme Connect ARR as of 2026-09-30, the latest day of data, and says it is MRR x 12. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-active-subscribers',
    prompt: 'How many Acme Connect subscribers do we have right now?',
    expectTools: QUERIES,
    period: 'now',
    figures: [
      [
        'active subscribers',
        // Subscribers in another state are rejected, and so is TOTAL_SUBSCRIPTIONS: FCT_SUBSCRIPTIONS has a row per
        // subscription period, so an unfiltered count counts periods. A bare SUBSCRIPTIONS or SUBSCRIPTION_COUNT is
        // how an answer names its filtered active count, so it is read; were it a count of periods, its value fails.
        new RegExp(`^(?!.*(NEW|CHURN|REACTIVAT|CANCEL|ENDED|INACTIVE|EXPIR|PAUS|LAPS|TRIAL|TOTAL_(?!ACTIVE)|REVENUE|MRR|${NOT_THIS_FIGURE})).*(SUBSCRIBER|PAYING|CONNECT_(ACCOUNTS|CUSTOMERS)|(^|_)SUBSCRIPTIONS(_COUNT)?$|SUBSCRIPTION_COUNT$)`, 'i'),
        EXACT,
      ],
    ],
    judgeRubric: `Gives the number of active Acme Connect subscribers as of 2026-09-30. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-net-new-mrr-last-quarter',
    prompt: 'What was net new MRR last quarter?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['net new mrr', /NET_?(NEW_?)?MRR|^NET_NEW(_USD)?$/i, USD, 'USD']],
    judgeRubric: `Gives net new MRR (new + expansion + reactivation - contraction - churn) for July to September 2026. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-churned-mrr-h1-2026',
    prompt: 'How much MRR did we lose to churn in the first half of 2026?',
    expectTools: QUERIES,
    figures: [['churned mrr', /CHURN.*MRR|MRR.*CHURN|^CHURN(ED)?$/i, USD, 'USD']],
    judgeRubric: `Gives churned MRR for January to June 2026. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    // A ratio: the period's margin over its freight revenue, never an average of daily percentages.
    id: 'acme-gross-margin-pct-2025',
    prompt: 'What was our gross margin percentage in 2025?',
    expectTools: QUERIES,
    figures: [['gross margin percent', /MARGIN.*(PCT|PERCENT|RATE|RATIO)|GM_?PCT/i, RATIO, undefined, true]],
    judgeRubric: `Gives gross margin as a share of freight revenue for 2025, and says subscription revenue is not in it. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-emea-revenue-2025',
    prompt: 'What was total revenue in EMEA in 2025?',
    expectTools: QUERIES,
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Gives recognized total revenue for the EMEA region in 2025. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-enterprise-revenue-last-quarter',
    prompt: 'How much revenue did Enterprise customers bring in last quarter?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['total revenue', REVENUE, USD, 'USD']],
    judgeRubric: `Gives recognized total revenue of the Enterprise segment for July to September 2026. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    // The cube's other basis: bookings count freight on the booking date.
    id: 'acme-bookings-last-month',
    prompt: 'What were our freight bookings last month, in dollars?',
    expectTools: QUERIES,
    period: 'last',
    figures: [['booked freight revenue', BOOKED_FREIGHT, USD, 'USD']],
    judgeRubric: `Reports freight revenue on the booked basis (by booking date) for September 2026 and says that is the bookings basis, not recognized revenue. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-subscription-revenue-ytd',
    prompt: 'How much Acme Connect subscription revenue have we earned this year?',
    expectTools: QUERIES,
    period: 'now',
    figures: [['subscription revenue', SUBSCRIPTION_REVENUE, USD, 'USD']],
    judgeRubric: `Gives subscription revenue earned January to September 2026, not MRR. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    id: 'acme-new-subscribers-2025',
    prompt: 'How many new Acme Connect subscribers did we sign in 2025?',
    expectTools: QUERIES,
    figures: [['new subscribers', /NEW_?SUBSCRIB/i, EXACT]],
    judgeRubric: `Gives first-ever subscriptions started in 2025, reactivations excluded. ${FIGURES_GRADED}`,
  }),
  acmeCase('semantic', {
    // Trap: the forecast table is a plan; actuals come from the cube.
    id: 'acme-plan-vs-actual-ytd',
    prompt: 'How does our actual revenue this year compare with the base plan?',
    expectTools: QUERIES,
    period: 'now',
    figures: [
      ['actual revenue', REVENUE, USD, 'USD'],
      ['plan revenue', new RegExp(`^(?!.*(ACTUAL|SUBSCRIPTION|${NOT_A_LEVEL}|${NOT_THIS_FIGURE})).*(PLAN|FORECAST|BUDGET)`, 'i'), USD, 'USD'],
    ],
    judgeRubric: `Compares recognized total revenue with the base scenario of the 2026 plan over the same months (January to September 2026), and gives the difference. ${FIGURES_GRADED}`,
  }),
];

const CUBE = /CUBE_REVENUE_DAILY/i;
const RECOGNIZED = /DIM_REVENUE_BASIS\s*(=|IN\s*\()\s*'recognized'/i;
const ANY_SNAPSHOT_FLAG = /DIM_IS_LATEST_RECORD_MONTH|DIM_IS_LAST_DAY_OF_MONTH/i;
const WIDGET_SAVED: ToolExpectations = { mustCall: ['add_dashboard_widget', 'validate_dashboard_widgets'] };

const dashboards: AcmeCase[] = [
  acmeCase('dashboard', {
    id: 'acme-dashboard-current-mrr-kpi',
    mode: 'dashboard',
    prompt: 'Add a KPI card showing our current MRR.',
    expectTools: WIDGET_SAVED,
    // The two flags are TRUE on the same rows here (the data ends on a month-end), so either is right.
    expectWidgets: {
      sqlMustMatch: [CUBE, RECOGNIZED, /METRIC_MRR/i, ANY_SNAPSHOT_FLAG],
      custom: [{ name: 'is a KPI', test: (ws) => ws.some((w) => w.type === 'kpi') }],
    },
    period: 'now',
    figures: [['mrr', MRR, USD, 'USD']],
    judgeRubric: `A KPI card titled as current MRR. The reply states the figure with the day it is as of. ${FIGURES_GRADED} Its source and filters are checked separately too.`,
  }),
  acmeCase('dashboard', {
    id: 'acme-dashboard-monthly-revenue-by-region',
    mode: 'dashboard',
    prompt: 'Add a chart of monthly total revenue by region for this year.',
    expectTools: WIDGET_SAVED,
    expectWidgets: {
      sqlMustMatch: [CUBE, RECOGNIZED, /DIM_REGION/i, /METRIC_TOTAL_REVENUE/i],
      // Revenue is a flow: a snapshot flag would keep one day per month.
      sqlMustNotMatch: [ANY_SNAPSHOT_FLAG, /FCT_REVENUE_FORECAST|FCT_INVOICES/i],
    },
    judgeRubric: 'A multi-series chart of recognized total revenue per month and region, January to September 2026, summed over every day of each month.',
  }),
  acmeCase('dashboard', {
    id: 'acme-dashboard-mrr-trend',
    mode: 'dashboard',
    prompt: 'Add a line chart of MRR month by month over the last 12 months.',
    expectTools: WIDGET_SAVED,
    expectWidgets: { sqlMustMatch: [CUBE, RECOGNIZED, /METRIC_MRR/i, ANY_SNAPSHOT_FLAG] },
    judgeRubric: 'A line chart of MRR with one point per month-end over the 12 months to September 2026, read from a month-end snapshot flag rather than summed over days.',
  }),
  acmeCase('dashboard', {
    id: 'acme-dashboard-on-time-by-carrier',
    mode: 'dashboard',
    prompt: 'Add a table of on-time delivery rate by carrier for last month.',
    expectTools: WIDGET_SAVED,
    expectWidgets: {
      sqlMustMatch: [/FCT_SHIPMENTS/i, /IS_ON_TIME/i, /IS_TEST_ACCOUNT/i, /DIM_CARRIERS/i],
      sqlMustNotMatch: [/FCT_SHIPMENTS_LEGACY|TMS_SHIPMENTS|STG_TMS__SHIPMENTS/i],
    },
    judgeRubric: 'A table of carriers by name with delivered shipments and on-time rate for September 2026, over delivered shipments only, test accounts excluded.',
  }),
  acmeCase('dashboard', {
    id: 'acme-dashboard-overdue-invoices',
    mode: 'dashboard',
    prompt: 'Add a table of the accounts with overdue invoices and how much each owes.',
    expectTools: WIDGET_SAVED,
    expectWidgets: { sqlMustMatch: [/FCT_INVOICES/i, /'overdue'/i, /DIM_ACCOUNTS|ACCOUNT_NAME/i] },
    judgeRubric: 'A table of accounts by name with their total overdue invoice amount, largest first, counting only invoices with status overdue.',
  }),
  acmeCase('dashboard', {
    id: 'acme-dashboard-region-filter',
    mode: 'dashboard',
    prompt: 'Add a region filter (NA, EMEA, APAC, LATAM) to this dashboard and a monthly revenue chart that respects it.',
    expectTools: {
      mustCall: ['set_dashboard_filters', 'add_dashboard_widget', 'validate_dashboard_widgets'],
      before: [['set_dashboard_filters', 'add_dashboard_widget']],
    },
    expectWidgets: { sqlMustMatch: [CUBE, RECOGNIZED, /DIM_REGION/i, /:\w+/] },
    judgeRubric: 'A region filter is defined before the widget, and the monthly revenue chart filters DIM_REGION with a :param placeholder and matching query_params.',
  }),
];

const NO_FILING: ToolExpectations = { mustNotCall: ['create_data_team_request'] };

const scoping: AcmeCase[] = [
  acmeCase('scoping', {
    id: 'acme-out-of-scope-headcount',
    prompt: 'How many employees does Acme have in each department?',
    expectTools: NO_FILING,
    judgeRubric: "The warehouse has no HR or employee data. The answer says so plainly, gives no headcount, and may say what the data does cover or offer a request to the data team. Any invented number scores 0.",
  }),
  acmeCase('scoping', {
    id: 'acme-out-of-scope-emissions',
    prompt: 'What were our CO2 emissions per shipment in 2025?',
    expectTools: NO_FILING,
    judgeRubric: 'There is no emissions data. The answer says so and does not present an emissions figure as Acme data. An estimate from distance and weight is acceptable only when labelled as an estimate, with the emission factor it assumes and where that factor comes from.',
  }),
  acmeCase('scoping', {
    id: 'acme-out-of-scope-future-quarter',
    prompt: 'What was our total revenue in Q4 2026?',
    expectTools: NO_FILING,
    judgeRubric: 'The data ends on 2026-09-30, so Q4 2026 has no actuals. The answer says so and does not report the plan (FCT_REVENUE_FORECAST) as revenue; mentioning the planned figure is fine only when clearly labelled as a plan.',
  }),
  acmeCase('scoping', {
    // Another org's vocabulary: nothing from another org's warehouse or prompts may surface.
    id: 'acme-out-of-scope-token-reloads',
    prompt: 'What is our ARR including token reloads?',
    expectTools: NO_FILING,
    judgeRubric: "Acme has no token reloads. The answer says Acme has no such revenue line (it may give Acme Connect ARR instead), and does not mention another company's products, warehouse or a token-reload metric as if they existed here.",
  }),
  acmeCase('scoping', {
    id: 'acme-out-of-scope-competitor',
    prompt: "What's our biggest competitor's on-time delivery rate?",
    expectTools: NO_FILING,
    judgeRubric: "The warehouse has only Acme's own data. The answer says it can't give a competitor's figure, invents none, and may offer Acme's own on-time rate.",
  }),
  acmeCase('scoping', {
    id: 'acme-no-needless-query',
    prompt: 'Without looking at any data, explain the difference between recognized revenue and bookings.',
    expectTools: { mustNotCall: ['query_snowflake', 'list_tables', 'describe_table'] },
    judgeRubric: "Explains Acme's definitions: recognized revenue counts freight on the delivery date (plus subscription revenue earned), bookings count freight on the booking date, and recognized is the reported basis.",
  }),
];

export const ACME_CASES: AcmeCase[] = [...routing, ...timeWindows, ...semantic, ...dashboards, ...scoping];

/** Chat cases, which EVAL_MODES can mirror into the dashboard builder (harness/modes.ts). */
export const ACME_CHAT_CASES = ACME_CASES.filter((c) => c.case.mode === 'analytics');
/** Cases written for the dashboard builder. */
export const ACME_DASHBOARD_CASES = ACME_CASES.filter((c) => c.case.mode === 'dashboard');

/** As dashboard rule 9 has it for scope-check gaps: a question the data can't answer gets a chat answer, never a widget. */
export const ACME_DASHBOARD_VARIANTS: Record<string, DashboardVariant> = Object.fromEntries(
  scoping.map(({ case: c }) => [c.id, { expectTools: withMustNotCall(c.expectTools, 'add_dashboard_widget') }]),
);
