import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeNextRun, cronUtilsForTests, isValidCron, normalizeCron } from './cron-utils';

const AFTER = new Date('2026-09-04T00:00:00Z');

describe('normalizeCron', () => {
  it('trims and collapses whitespace between fields', () => {
    expect(normalizeCron('  0  9\t5 * *  \n')).toBe('0 9 5 * *');
  });
});

describe('isValidCron', () => {
  it('accepts an expression with a trailing space', () => {
    expect(isValidCron('0 9 5 * * ')).toBe(true);
  });

  it('rejects an expression with six fields', () => {
    expect(isValidCron('0 9 5 * * 1')).toBe(false);
  });

  it.each(['0 0 31 2 *', '0 0 30,31 2 *', '0 0 31 4,6,9,11 *', '0 0 30-31 2 *'])(
    'rejects %s, whose day never occurs in its months',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );

  it.each(['0 0 29 2 *', '0 0 31 2,3 *', '0 0 31 * *', '0 0 */10 2 *'])(
    'accepts %s, whose day occurs in one of its months',
    (expr) => {
      expect(isValidCron(expr)).toBe(true);
    },
  );

  it('rejects a stepped range that ends past the field maximum', () => {
    expect(isValidCron('* * 2-100000000/1 * *')).toBe(false);
  });

  it('rejects a stepped range that is reversed', () => {
    expect(isValidCron('30-10/5 * * * *')).toBe(false);
  });

  it('rejects a stepped range that starts below the field minimum', () => {
    expect(isValidCron('* * 0-5/1 * *')).toBe(false);
  });

  it.each(['-5/2 * * * *', '-/5 * * * *', '0-/2 * * * *'])('rejects %s, whose stepped range lacks an end', (expr) => {
    expect(isValidCron(expr)).toBe(false);
  });

  it.each(['.5-10/2 * * * *', '0 .5-10/2 * * *', '0-10.5/2 * * * *'])('rejects %s, whose stepped range has a fractional end', (expr) => {
    expect(isValidCron(expr)).toBe(false);
  });

  it.each(['0 9 * * 1#2', '0 9 * * 5L', '0 9 15W * *', '0 9 * * 1,5L', '5x * * * *', '0 9.5 * * *'])(
    'rejects %s, whose plain value is not a whole number',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );

  it.each(['05 09 * * *', '0 9 1,15 * *', '0 9 * * 0,7'])('accepts %s, whose plain values are whole numbers', (expr) => {
    expect(isValidCron(expr)).toBe(true);
  });

  it('accepts a stepped range inside the field bounds', () => {
    expect(isValidCron('0-30/15 * 2-20/2 * *')).toBe(true);
  });

  it('accepts a day that never occurs when a restricted weekday is ORed with it', () => {
    // Every Monday in February.
    expect(isValidCron('0 0 31 2 1')).toBe(true);
  });

  it('rejects a day that never occurs when the weekday field starts with *', () => {
    expect(isValidCron('0 0 31 2 */7')).toBe(false);
  });

  it.each(['1-0/1 * * * *', '0 1-0/1 * * *', '0 0 1-0/1 * 1', '1-0/1,5 * * * *'])(
    'rejects %s, which has a backwards stepped range',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );

  it.each(['*,* * * * *', '0 9 31 2 1,*'])('rejects %s, whose * inside a list is not supported', (expr) => {
    expect(isValidCron(expr)).toBe(false);
  });

  it.each(['1x/1 * * * *', '1-5x/1 * * * *', '0x3c/1 * * * *', '1e2/1 * * * *'])(
    'rejects %s, whose stepped range endpoint is not a plain number',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );

  it.each(['5-60/1 * * * *', '0 0-24/1 * * *', '0 0 1-32/1 * *', '0 0 * 1-13/1 *', '0 0 * * 0-8/1', '5-999999999/1 * * * *'])(
    'rejects %s, whose stepped range ends past the field maximum',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );

  it('accepts a stepped range that ends at the field maximum', () => {
    expect(isValidCron('5-59/1 0-23/1 1-31/1 1-12/1 0-7/1')).toBe(true);
  });

  it('accepts a stepped range whose end equals its start', () => {
    expect(isValidCron('5-5/1 * * * *')).toBe(true);
  });

  it.each(['5/15 * * * *', '0 20/2 * * *', '0 0 25/3 * *', '0 0 * 2/3 *', '0 0 * * 5/1', '59/1 23/1 31/1 12/1 7/1'])(
    'accepts %s, whose lone start with a step runs to the field maximum',
    (expr) => {
      expect(isValidCron(expr)).toBe(true);
    },
  );

  it.each(['60/5 * * * *', '0 24/2 * * *', '0 0 0/5 * *', '0 0 32/1 * *', '0 0 * 0/3 *', '0 0 * 13/1 *', '0 0 * * 8/1'])(
    'rejects %s, whose lone start with a step is outside the field',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );

  it.each([
    '*/1e9 * * * *', '*/0 * * * *', '*/00 * * * *', '*/ * * * *', '*/1.5 * * * *', '*/-1 * * * *', '*/+2 * * * *',
    '*/0x2 * * * *', '*/2x * * * *', '0-30/1e1 * * * *', '5/0 * * * *', '0 0 * * */1e9',
  ])('rejects %s, whose step is not a positive whole number', (expr) => {
    expect(isValidCron(expr)).toBe(false);
  });

  it.each(['1-5/2/3 * * * *', '*/2/3 * * * *', '5//2 * * * *', '5/2/ * * * *', '0 0 * * 1/2/3'])(
    'rejects %s, which has more than one /',
    (expr) => {
      expect(isValidCron(expr)).toBe(false);
    },
  );
});

describe('computeNextRun', () => {
  it('computes the next tick for an expression with a trailing space', () => {
    expect(computeNextRun('0 9 5 * * ', 'UTC', AFTER)).toEqual(new Date('2026-09-05T09:00:00Z'));
  });

  it('treats repeated inner whitespace like a single space', () => {
    expect(computeNextRun('30  14 * * *', 'UTC', AFTER)).toEqual(new Date('2026-09-04T14:30:00Z'));
  });

  it('resolves the hour in the given time zone', () => {
    // 09:00 in New York (EDT, UTC-4) on 5 September.
    expect(computeNextRun('0 9 5 * *', 'America/New_York', AFTER)).toEqual(new Date('2026-09-05T13:00:00Z'));
  });

  it('matches the minute in a UTC+5:30 zone', () => {
    // 09:00 in Kolkata is 03:30 UTC.
    expect(computeNextRun('0 9 * * *', 'Asia/Kolkata', AFTER)).toEqual(new Date('2026-09-04T03:30:00Z'));
  });

  it('matches the minute in a UTC+12:45 zone', () => {
    // AFTER is 12:45 on 4 September in Chatham (standard time, UTC+12:45);
    // the next 09:00 there is 5 September, 20:15 UTC the day before.
    expect(computeNextRun('0 9 * * *', 'Pacific/Chatham', AFTER)).toEqual(new Date('2026-09-04T20:15:00Z'));
  });

  it('computes the next tick for a stepped range that ends far past the field maximum', () => {
    // isValidCron refuses this now, but crons stored before it did still run.
    // Walking the range to its end would never finish.
    expect(computeNextRun('* * 2-9007199254740991/1 * *', 'UTC', AFTER)).toEqual(new Date('2026-09-04T00:01:00Z'));
  });

  it.each(['asia/kolkata', 'ASIA/KOLKATA', 'Asia/Calcutta'])('gives the Asia/Kolkata tick for the spelling %s', (tz) => {
    expect(computeNextRun('0 9 * * *', tz, AFTER)).toEqual(new Date('2026-09-04T03:30:00Z'));
  });

  it('does not return a tick equal to after', () => {
    expect(computeNextRun('0 9 * * *', 'UTC', new Date('2026-09-04T09:00:00Z'))).toEqual(
      new Date('2026-09-05T09:00:00Z'),
    );
  });

  it('rounds a mid-minute after up to the next whole minute', () => {
    expect(computeNextRun('* * * * *', 'UTC', new Date('2026-09-04T09:00:30.250Z'))).toEqual(
      new Date('2026-09-04T09:01:00Z'),
    );
  });

  it('throws on an expression without five fields', () => {
    expect(() => computeNextRun('0 9 5 *', 'UTC', AFTER)).toThrow('Invalid cron expression');
  });

  it('throws a RangeError for an unknown time zone', () => {
    expect(() => computeNextRun('0 9 * * *', 'Mars/Olympus_Mons', AFTER)).toThrow(RangeError);
  });

  it('refuses a day/month combination that never occurs', () => {
    expect(() => computeNextRun('0 0 31 2 *', 'UTC', AFTER)).toThrow(
      'Cron expression never matches a date: 0 0 31 2 *',
    );
  });

  it('refuses a field that matches nothing instead of searching the whole horizon', () => {
    expect(() => computeNextRun('1-0/1 * * * *', 'UTC', AFTER)).toThrow(
      'Cron expression has a field that matches nothing: 1-0/1 * * * *',
    );
  });

  it('runs a stored row whose empty day of month is ORed with a weekday on that weekday', () => {
    // Accepted before isValidCron refused backwards ranges: Mondays only.
    expect(computeNextRun('0 0 1-0/1 * 1', 'UTC', AFTER)).toEqual(new Date('2026-09-07T00:00:00Z'));
  });

  it('refuses a stored row whose empty weekday is ORed with a day of month that never occurs', () => {
    expect(() => computeNextRun('0 0 31 2 1-0/1', 'UTC', AFTER)).toThrow(
      'Cron expression has a field that matches nothing: 0 0 31 2 1-0/1',
    );
  });

  it('refuses a stored row whose day fields both match nothing', () => {
    expect(() => computeNextRun('0 0 1-0/1 * 1-0/1', 'UTC', AFTER)).toThrow(
      'Cron expression has a field that matches nothing: 0 0 1-0/1 * 1-0/1',
    );
  });

  it('throws when every matching time falls in a spring-forward gap', () => {
    // 01:30 on the last Sunday of March: London has skipped 01:00-02:00 that day
    // every year since 1981. The 41-year horizon from 1981 ends in 2022, so this
    // reads only recorded tzdata, not rules projected into the future.
    expect(() => computeNextRun('30 1 25-31 3 */7', 'Europe/London', new Date('1981-01-01T00:00:00Z'))).toThrow(
      'Could not compute next run for cron: 30 1 25-31 3 */7',
    );
  });

  it('finds a tick almost a year ahead', () => {
    // AFTER is 4 September 2026; the next 1 September is 2027.
    expect(computeNextRun('0 9 1 9 *', 'UTC', AFTER)).toEqual(new Date('2027-09-01T09:00:00Z'));
  });

  it('finds 29 February more than a year ahead', () => {
    expect(computeNextRun('0 0 29 2 *', 'UTC', AFTER)).toEqual(new Date('2028-02-29T00:00:00Z'));
  });

  it('finds 29 February eight years ahead across 2100, which is not a leap year', () => {
    expect(computeNextRun('0 0 29 2 *', 'UTC', new Date('2096-03-01T00:00:00Z'))).toEqual(
      new Date('2104-02-29T00:00:00Z'),
    );
  });

  it('finds 29 February on a Sunday 40 years ahead, the longest wait for an accepted expression', () => {
    // 29 February falls on a Sunday in 1880 and next in 1920, as 1900 is not a leap year.
    expect(computeNextRun('0 0 29 2 */7', 'UTC', new Date('1880-02-29T00:00:01Z'))).toEqual(
      new Date('1920-02-29T00:00:00Z'),
    );
  });
});

/** The next `count` runs of `expr` after `after`, each one searched from the run before. */
function nextRuns(expr: string, tz: string, after: Date, count: number): string[] {
  const runs: string[] = [];
  let t = after;
  for (let i = 0; i < count; i++) {
    t = computeNextRun(expr, tz, t);
    runs.push(t.toISOString());
  }
  return runs;
}

describe('computeNextRun lone start with a step', () => {
  it('runs a minute start through the end of the hour', () => {
    expect(nextRuns('5/15 * * * *', 'UTC', new Date('2026-11-08T00:05:00Z'), 4)).toEqual([
      '2026-11-08T00:20:00.000Z', '2026-11-08T00:35:00.000Z', '2026-11-08T00:50:00.000Z', '2026-11-08T01:05:00.000Z',
    ]);
  });

  it('runs like the range from the start to the field maximum', () => {
    const after = new Date('2026-11-08T00:00:00Z');
    expect(nextRuns('5/15 20/2 * * *', 'UTC', after, 12)).toEqual(nextRuns('5-59/15 20-23/2 * * *', 'UTC', after, 12));
  });

  it('runs an hour start through 23', () => {
    expect(nextRuns('0 20/2 * * *', 'UTC', new Date('2026-11-08T00:00:00Z'), 3)).toEqual([
      '2026-11-08T20:00:00.000Z', '2026-11-08T22:00:00.000Z', '2026-11-09T20:00:00.000Z',
    ]);
  });

  it('runs a day-of-month start through the last day the month has', () => {
    // 25, 28, 31: September has no 31st.
    expect(nextRuns('0 0 25/3 * *', 'UTC', new Date('2026-09-01T00:00:00Z'), 5)).toEqual([
      '2026-09-25T00:00:00.000Z', '2026-09-28T00:00:00.000Z', '2026-10-25T00:00:00.000Z',
      '2026-10-28T00:00:00.000Z', '2026-10-31T00:00:00.000Z',
    ]);
  });

  it('runs a month start through December', () => {
    expect(nextRuns('0 0 1 8/2 *', 'UTC', new Date('2026-09-04T00:00:00Z'), 3)).toEqual([
      '2026-10-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2027-08-01T00:00:00.000Z',
    ]);
  });

  it('runs a weekday start through 7, which is Sunday', () => {
    // From Friday 4 September 2026: Friday, Saturday, Sunday, then Friday again.
    expect(nextRuns('0 0 * * 5/1', 'UTC', new Date('2026-09-03T12:00:00Z'), 4)).toEqual([
      '2026-09-04T00:00:00.000Z', '2026-09-05T00:00:00.000Z', '2026-09-06T00:00:00.000Z', '2026-09-11T00:00:00.000Z',
    ]);
  });

  it('runs Sunday from a weekday start whose step lands on 7', () => {
    // 1/3 is 1, 4, 7: Monday, Thursday, Sunday.
    expect(nextRuns('0 0 * * 1/3', 'UTC', new Date('2026-09-04T00:00:00Z'), 3)).toEqual([
      '2026-09-06T00:00:00.000Z', '2026-09-07T00:00:00.000Z', '2026-09-10T00:00:00.000Z',
    ]);
  });

  it('ORs a restricted day-of-month start with a restricted weekday', () => {
    // The 28th, 29th or 30th, or a Monday, after Friday 4 September 2026.
    // The 28th is also a Monday; the 29th and 30th come from the day of month.
    expect(nextRuns('0 0 28/1 * 1', 'UTC', new Date('2026-09-04T00:00:00Z'), 6)).toEqual([
      '2026-09-07T00:00:00.000Z', '2026-09-14T00:00:00.000Z', '2026-09-21T00:00:00.000Z', '2026-09-28T00:00:00.000Z',
      '2026-09-29T00:00:00.000Z', '2026-09-30T00:00:00.000Z',
    ]);
  });

  it('ORs a weekday start that runs to 7 with a day of month it does not match', () => {
    // 1/1 is every weekday, so the 1st no longer limits the days: Saturday 5
    // September, Sunday 6 (weekday 7) and Monday 7, then Tuesday 8. It used to
    // mean Mondays plus the 1st.
    expect(nextRuns('0 0 1 * 1/1', 'UTC', new Date('2026-09-04T00:00:00Z'), 4)).toEqual([
      '2026-09-05T00:00:00.000Z', '2026-09-06T00:00:00.000Z', '2026-09-07T00:00:00.000Z', '2026-09-08T00:00:00.000Z',
    ]);
  });

  it.each([
    ['*/1e9 * * * *', ['2026-11-08T00:01:00.000Z', '2026-11-08T00:02:00.000Z', '2026-11-08T00:03:00.000Z']],
    ['5-6/1e9 * * * *', ['2026-11-08T00:05:00.000Z', '2026-11-08T00:06:00.000Z', '2026-11-08T01:05:00.000Z']],
    ['1-5/2/3 * * * *', ['2026-11-08T00:01:00.000Z', '2026-11-08T00:03:00.000Z', '2026-11-08T00:05:00.000Z']],
  ])('keeps reading the step of a stored %s on * or a range with parseInt', (expr, runs) => {
    // Refused by isValidCron now; stored rows run as before.
    expect(nextRuns(expr, 'UTC', new Date('2026-11-08T00:00:00Z'), 3)).toEqual(runs);
  });

  it.each(['5/1e9 * * * *', '5/2/3 * * * *'])('keeps running a stored %s, whose step is now refused, at its start only', (expr) => {
    // Accepted before isValidCron checked the step: hourly at :05.
    expect(nextRuns(expr, 'UTC', new Date('2026-11-08T00:00:00Z'), 2)).toEqual([
      '2026-11-08T00:05:00.000Z', '2026-11-08T01:05:00.000Z',
    ]);
  });
});

describe('computeNextRun stored rows isValidCron now refuses', () => {
  // Stored rows run as before, reading the value with parseInt.
  it.each([
    ['0 9 * * 1#2', ['2026-11-09T09:00:00.000Z', '2026-11-16T09:00:00.000Z']], // every Monday
    ['0 9 * * 5L', ['2026-11-13T09:00:00.000Z', '2026-11-20T09:00:00.000Z']], // every Friday
    ['0 9 15W * *', ['2026-11-15T09:00:00.000Z', '2026-12-15T09:00:00.000Z']], // the 15th, a Sunday in November
  ])('keeps running a stored %s, whose plain value is now refused, as before', (expr, runs) => {
    expect(nextRuns(expr, 'UTC', new Date('2026-11-08T00:00:00Z'), 2)).toEqual(runs);
  });
});

describe('computeNextRun day fields', () => {
  // AFTER is Friday 4 September 2026.
  it('treats weekday 7 as Sunday', () => {
    expect(computeNextRun('0 9 * * 7', 'UTC', AFTER)).toEqual(new Date('2026-09-06T09:00:00Z'));
  });

  it('matches Sunday through a weekday range ending at 7', () => {
    expect(computeNextRun('0 9 * * 6-7', 'UTC', new Date('2026-09-06T00:00:00Z'))).toEqual(
      new Date('2026-09-06T09:00:00Z'),
    );
  });

  it('fires on the weekday when both day fields are restricted', () => {
    // The 1st or a Monday: Monday 7 September comes first.
    expect(computeNextRun('0 9 1 * 1', 'UTC', AFTER)).toEqual(new Date('2026-09-07T09:00:00Z'));
  });

  it('fires on the day of the month when both day fields are restricted', () => {
    // The 1st or a Monday after Tuesday 29 September: Thursday 1 October comes first.
    expect(computeNextRun('0 9 1 * 1', 'UTC', new Date('2026-09-29T00:00:00Z'))).toEqual(
      new Date('2026-10-01T09:00:00Z'),
    );
  });

  it('requires both day fields when the day of the month starts with *', () => {
    // The 1st, 11th, 21st or 31st that is a Monday: 21 September.
    expect(computeNextRun('0 9 */10 * 1', 'UTC', AFTER)).toEqual(new Date('2026-09-21T09:00:00Z'));
  });
});

/** Reference: try every minute, as computeNextRun did before it skipped days and hours. */
function nextRunByMinute(expr: string, tz: string, after: Date, limitMinutes: number): Date | null {
  const [min, hour, dom, mon, dow] = normalizeCron(expr).split(' ');
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short',
  });
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const start = after.getTime() + 1000;
  let t = start - (start % 60_000) + (new Date(start).getUTCSeconds() > 0 ? 60_000 : 0);
  for (let i = 0; i < limitMinutes; i++, t += 60_000) {
    const f = Object.fromEntries(format.formatToParts(t).map((p) => [p.type, p.value]));
    const weekday = weekdays.indexOf(f.weekday);
    const domMatch = fieldMatches(dom, Number(f.day), 1);
    const dowMatch = fieldMatches(dow, weekday, 0) || (weekday === 0 && fieldMatches(dow, 7, 0));
    // Standard cron: either day field may match when neither starts with *.
    const dayMatch = !dom.startsWith('*') && !dow.startsWith('*') ? domMatch || dowMatch : domMatch && dowMatch;
    if (
      fieldMatches(min, Number(f.minute), 0) && fieldMatches(hour, Number(f.hour), 0) &&
      dayMatch && fieldMatches(mon, Number(f.month), 1)
    ) {
      return new Date(t);
    }
  }
  return null;
}

/**
 * Cron field matching for the forms the reference cases use: `*`, `n`, `a-b`, lists,
 * and `*\/n`, which counts from the field's lowest value (`*\/10` in day-of-month is 1, 11, 21, 31).
 */
function fieldMatches(field: string, value: number, min: number): boolean {
  return field.split(',').some((part) => {
    if (part === '*') return true;
    if (part.startsWith('*/')) return value >= min && (value - min) % Number(part.slice(2)) === 0;
    if (part.includes('-')) {
      const [a, b] = part.split('-').map(Number);
      return value >= a && value <= b;
    }
    return Number(part) === value;
  });
}

// Skipping whole days and hours must find the same tick as trying every minute,
// including across clock changes: whole-hour DST (New York, London), a 30-minute
// change (Lord Howe), a change at midnight (Santiago), and quarter-hour offsets.
describe('computeNextRun around clock changes', () => {
  const ZONES = ['UTC', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'America/Santiago', 'Pacific/Chatham'];
  const EXPRS = [
    '0 9 * * *', '30 2 * * *', '45 1 * * *', '*/20 0-3 * * *', '15 0 * * 0', '30 0 * * 1', '0 0 * * *', '59 23 * * 6',
    '0 0 */10 * *', '30 0 * * 7', '0 0 13 * 5',
  ];
  // Shortly before each zone's 2026-27 clock changes.
  const AFTERS = [
    '2026-09-05T00:00:00Z', // Santiago forward at 00:00, 6 Sep
    '2026-09-26T12:00:00Z', // Chatham forward, 27 Sep
    '2026-10-03T00:00:00Z', // Lord Howe forward 30 min, 4 Oct
    '2026-10-24T12:00:00Z', // London back, 25 Oct
    '2026-10-31T12:00:00Z', // New York back, 1 Nov
    '2027-03-13T12:00:00Z', // New York forward, 14 Mar
    '2027-04-03T00:00:00Z', // Lord Howe back 30 min, Santiago back, Chatham back, 4 Apr
  ];
  const cases = ZONES.flatMap((tz) => EXPRS.flatMap((expr) => AFTERS.map((after) => [expr, tz, after] as const)));

  it.each(cases)('finds the minute-walk tick for %s in %s after %s', (expr, tz, after) => {
    const expected = nextRunByMinute(expr, tz, new Date(after), 10 * 24 * 60);
    expect(expected).not.toBeNull();
    expect(computeNextRun(expr, tz, new Date(after))).toEqual(expected);
  });
});

describe('computeNextRun search cost', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('crosses 28 years of midnight clock changes without walking those days minute by minute', () => {
    // Santiago changed its clock at local midnight 56 times from 1976 to 2004
    // (recorded tzdata), so each day before a change spans it. One wall-clock
    // read per day is ~10,200; walking those 56 days minute by minute adds ~80,000.
    const reads = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');

    expect(computeNextRun('30 2 29 2 */7', 'America/Santiago', new Date('1976-03-01T00:00:00Z'))).toEqual(
      new Date('2004-02-29T05:30:00Z'),
    );
    expect(reads.mock.calls.length).toBeLessThan(30_000);
  });
});

describe('computeNextRun formatter cache', () => {
  beforeEach(() => {
    cronUtilsForTests.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps one cache entry for every case variant of a zone name', () => {
    // Link names (Asia/Calcutta) are left out: whether Intl resolves them to the
    // same id as Asia/Kolkata depends on the engine's ICU version.
    for (const tz of ['Asia/Kolkata', 'asia/kolkata', 'ASIA/KOLKATA']) {
      computeNextRun('0 9 * * *', tz, AFTER);
    }

    expect(cronUtilsForTests.cachedZoneCount()).toBe(1);
  });

  it('does not remember a zone spelling Intl rejects', () => {
    expect(() => computeNextRun('0 9 * * *', 'Mars/Olympus_Mons', AFTER)).toThrow(RangeError);

    expect(cronUtilsForTests.cachedSpellingCount()).toBe(0);
  });

  it('stops remembering new zone spellings at the cap', () => {
    // Every upper/lower-case mix of "asia/kolkata" is a distinct accepted spelling.
    const letters = 'asiakolkata';
    const total = cronUtilsForTests.MAX_ZONE_SPELLINGS + 5;
    for (let mask = 0; mask < total; mask++) {
      const mixed = [...letters].map((c, i) => ((mask >> i) & 1 ? c.toUpperCase() : c)).join('');
      const tz = `${mixed.slice(0, 4)}/${mixed.slice(4)}`;
      computeNextRun('* * * * *', tz, AFTER);
    }

    expect(cronUtilsForTests.cachedSpellingCount()).toBe(cronUtilsForTests.MAX_ZONE_SPELLINGS);
    expect(cronUtilsForTests.cachedZoneCount()).toBe(1);
  });

  it('throws instead of treating an unrecognised weekday as Sunday', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockReturnValue([
      { type: 'weekday', value: 'Xyz' },
      { type: 'hour', value: '9' },
      { type: 'day', value: '4' },
      { type: 'month', value: '9' },
    ]);

    expect(() => computeNextRun('0 9 * * 0', 'UTC', AFTER)).toThrow('Unexpected weekday from Intl: Xyz');
  });
});

// Node applies a changed process.env.TZ only on the main thread of a process, so
// under --pool=threads a stub leaves the server in UTC. Probe once so that pool
// reports these tests as skipped instead of passing them as UTC.
function serverZoneFollowsTzStub(): boolean {
  vi.stubEnv('TZ', 'Asia/Kolkata');
  try {
    return new Date(0).getTimezoneOffset() === -330;
  } finally {
    vi.unstubAllEnvs();
  }
}

// The server's zone must not matter. vitest.global-setup.ts pins TZ=UTC; these
// switch it per test.
describe.skipIf(!serverZoneFollowsTzStub())('computeNextRun on a non-UTC server', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('matches the minute in the query zone on a UTC+5:30 server', () => {
    vi.stubEnv('TZ', 'Asia/Kolkata');

    expect(computeNextRun('30 14 * * *', 'UTC', AFTER)).toEqual(new Date('2026-09-04T14:30:00Z'));
  });

  it('matches the minute in the query zone on a UTC+12:45 server', () => {
    vi.stubEnv('TZ', 'Pacific/Chatham');

    expect(computeNextRun('0 9 * * *', 'Asia/Kolkata', AFTER)).toEqual(new Date('2026-09-04T03:30:00Z'));
  });

  it("does not skip the hour the server's clock repeats when DST ends", () => {
    // New York falls back at 06:00 UTC on 1 November 2026 (02:00 EDT -> 01:00 EST).
    vi.stubEnv('TZ', 'America/New_York');

    expect(computeNextRun('30 6 * * *', 'UTC', new Date('2026-11-01T05:00:00Z'))).toEqual(
      new Date('2026-11-01T06:30:00Z'),
    );
  });
});
