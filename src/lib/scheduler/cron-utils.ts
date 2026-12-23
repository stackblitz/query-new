// Field ranges: [min, max] for minute, hour, dom, month, dow
const FIELD_RANGES: [number, number][] = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day-of-month
  [1, 12], // month
  [0, 7],  // day-of-week (0 and 7 both = Sunday)
];

function isValidField(field: string, min: number, max: number): boolean {
  if (field === '*') return true;
  for (const part of field.split(',')) {
    // Vixie reads `1,*` as every value, but matchesCronField never matches a
    // `*` inside a list: refuse it rather than run something else.
    if (part === '*') return false;
    if (part.includes('/')) {
      // Exactly one `/` and a positive whole step: matchesCronField reads the
      // step with parseInt, which would run `*/1e9` every minute and drop the
      // `/3` of `1-5/2/3`.
      const pieces = part.split('/');
      if (pieces.length !== 2) return false;
      const [range, step] = pieces;
      if (!/^\d+$/.test(step) || Number(step) < 1) return false;
      // Check the range like an unstepped one, so a reversed or out-of-bounds
      // range (`2-100000000/1`) is refused rather than stored. A lone start
      // must be plain digits too: matchesCronField reads it with Number, so a
      // parseInt-only check would accept `1x/1` and then match nothing.
      if (range !== '*' && (!/^\d+(-\d+)?$/.test(range) || !isValidField(range, min, max))) return false;
    } else if (part.includes('-')) {
      const ends = part.split('-');
      // Number() reads '' as 0 and '.5' as a fraction no field value ever hits,
      // so either would pass the bounds check; require plain digits.
      if (!ends.every((e) => /^\d+$/.test(e))) return false;
      const [a, b] = ends.map(Number);
      if (isNaN(a) || isNaN(b) || a < min || b > max || a > b) return false;
    } else {
      // Plain digits only: matchesCronField reads the value with parseInt, so
      // `1#2` (second Monday) would run every Monday, `5L` (last Friday) every
      // Friday and `15W` (weekday nearest the 15th) on the 15th, weekends included.
      if (!/^\d+$/.test(part)) return false;
      const n = Number(part);
      if (n < min || n > max) return false;
    }
  }
  return true;
}

/**
 * Canonical form of a cron expression: trimmed, fields separated by single
 * spaces. Pasted expressions often carry stray whitespace.
 */
export function normalizeCron(expr: string): string {
  return expr.trim().split(/\s+/).join(' ');
}

/**
 * Validates a 5-part cron expression. Pure JS — safe for client-side use.
 * Refuses day/month combinations that never occur (`0 0 31 2 *`).
 */
export function isValidCron(expr: string): boolean {
  const parts = normalizeCron(expr).split(' ');
  if (parts.length !== 5) return false;
  if (!parts.every((part, i) => isValidField(part, FIELD_RANGES[i][0], FIELD_RANGES[i][1]))) return false;
  return hasPossibleDate(parts[2], parts[3], parts[4]);
}

/** Whether field `i` of a cron expression matches at least one value in its range. */
function matchesSomeValue(part: string, i: number): boolean {
  const [min, max] = FIELD_RANGES[i];
  for (let value = min; value <= max; value++) {
    if (matchesCronField(part, value, min, max)) return true;
  }
  return false;
}

/**
 * Whether the fields can match at all. isValidCron refuses the syntaxes known
 * to produce fields that match nothing, but rows stored before it did
 * (`1-0/1 * * * *`), or anything it misses, would make the search run to the
 * end of its horizon. An empty day field is harmless when both day fields are
 * restricted and the other one matches: they are ORed. A day of month left
 * alone must still fall in an allowed month (`0 0 31 2 1-0/1` cannot).
 */
function fieldsCanMatch(parts: string[]): boolean {
  const [minute, hour, dom, month, dow] = parts.map(matchesSomeValue);
  const day = isRestricted(parts[2]) && isRestricted(parts[4])
    ? dow || matchesSomeDate(parts[2], parts[3])
    : dom && dow;
  return minute && hour && month && day;
}

// February counts its leap day: `0 0 29 2 *` does fire, in leap years.
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Whether a day-of-month or day-of-week field restricts the day. As in Vixie
 * cron, a field starting with `*` (`*`, `*\/2`) does not.
 */
function isRestricted(field: string): boolean {
  return !field.startsWith('*');
}

/** Day-of-week match; 7 is Sunday as well as 0. */
function matchesWeekday(dowPart: string, weekday: number): boolean {
  return matchesCronField(dowPart, weekday, 0, 7) || (weekday === 0 && matchesCronField(dowPart, 7, 0, 7));
}

/**
 * Whether a date matches the day fields. When both day-of-month and
 * day-of-week are restricted, either one matching is enough (`0 9 1 * 1` is
 * the 1st and every Monday), as in standard cron; otherwise both must match.
 */
function matchesDay(domPart: string, dowPart: string, day: number, weekday: number): boolean {
  const dom = matchesCronField(domPart, day, 1, 31);
  const dow = matchesWeekday(dowPart, weekday);
  return isRestricted(domPart) && isRestricted(dowPart) ? dom || dow : dom && dow;
}

/**
 * Whether the day fields match some date in a month the month field allows.
 * Every month has every weekday, so a restricted day-of-week ORed with the
 * day-of-month always does.
 */
function hasPossibleDate(domPart: string, monPart: string, dowPart: string): boolean {
  if (isRestricted(domPart) && isRestricted(dowPart)) return true;
  return matchesSomeDate(domPart, monPart);
}

/** Whether the day-of-month field matches some date in a month the month field allows. */
function matchesSomeDate(domPart: string, monPart: string): boolean {
  for (let month = 1; month <= 12; month++) {
    if (!matchesCronField(monPart, month, 1, 12)) continue;
    for (let day = 1; day <= DAYS_IN_MONTH[month - 1]; day++) {
      if (matchesCronField(domPart, day, 1, 31)) return true;
    }
  }
  return false;
}

const MINUTE_MS = 60_000;
// Every date falls on every weekday within the 400-year Gregorian cycle, and
// the longest wait for one an accepted expression allows is 40 years: 29
// February on a given weekday, across 2100 (`0 0 29 2 */7`). The skip search
// covers that in tens of thousands of steps.
const SEARCH_HORIZON_MS = 41 * 366 * 24 * 60 * MINUTE_MS;

/**
 * Computes the next run time after `after` (defaults to now) for the given
 * cron expression and timezone. Returns a Date.
 *
 * Every field is matched against the wall clock in `tz`, never the server's:
 * zones like UTC+5:30 or UTC+12:45 put the cron minute at a different UTC
 * minute. The search skips local days and hours that cannot match, and
 * falls back to whole hours, then single minutes, across a change in the
 * zone's UTC offset, so neither the zone's nor the server's DST change can
 * skip a candidate.
 */
export function computeNextRun(expr: string, tz: string, after?: Date): Date {
  const base = after ?? new Date();
  // Advance 1 second so we don't re-fire the same tick
  const start = base.getTime() + 1000;

  // node-cron doesn't expose a "next date" API so we search for the next tick.
  const parts = normalizeCron(expr).split(' ');
  if (parts.length !== 5) throw new Error(`Invalid cron expression: ${expr}`);

  const [minPart, hourPart, domPart, monPart, dowPart] = parts;
  if (!fieldsCanMatch(parts)) throw new Error(`Cron expression has a field that matches nothing: ${expr}`);
  if (!hasPossibleDate(domPart, monPart, dowPart)) throw new Error(`Cron expression never matches a date: ${expr}`);

  // Round up to the next whole minute
  let candidate = start - (start % MINUTE_MS);
  if (new Date(start).getUTCSeconds() > 0) candidate += MINUTE_MS;

  // Search up to the horizon. A day or hour that cannot match is skipped
  // whole, so a year takes hundreds of steps, plus up to an hour of single
  // minutes per clock change, rather than half a million.
  const end = candidate + SEARCH_HORIZON_MS;
  const format = wallClockFormat(tz);
  let t = wallClockIn(format, candidate);
  while (candidate <= end) {
    let stepMinutes: number;
    if (!matchesCronField(monPart, t.month, 1, 12) || !matchesDay(domPart, dowPart, t.day, t.weekday)) {
      stepMinutes = (24 - t.hour) * 60 - t.minute; // to the next midnight in tz
    } else if (!matchesCronField(hourPart, t.hour, 0, 23)) {
      stepMinutes = 60 - t.minute; // to the next whole hour in tz
    } else if (!matchesCronField(minPart, t.minute, 0, 59)) {
      stepMinutes = 1;
    } else {
      return new Date(candidate);
    }

    let next = candidate + stepMinutes * MINUTE_MS;
    let nextT = wallClockIn(format, next);
    // The zone's clock changes inside the span, so its wall times are not the
    // ones the skip assumed: shorten the step to the next whole hour, and to a
    // single minute if the change falls inside that hour too. Landing short of
    // the skip's target is always safe; only overshooting could miss a tick.
    for (const shorter of [60 - t.minute, 1]) {
      if (nextT.offsetMs === t.offsetMs || shorter >= stepMinutes) continue;
      stepMinutes = shorter;
      next = candidate + stepMinutes * MINUTE_MS;
      nextT = wallClockIn(format, next);
    }
    candidate = next;
    t = nextT;
  }

  throw new Error(`Could not compute next run for cron: ${expr}`);
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Formatters are cached per zone: building one costs far more than a format
// call, and the search makes one or two calls per step (two when a skip
// crosses a clock change). They are keyed by the zone Intl resolves `tz` to,
// so case variants ("asia/kolkata") share one entry, as do link names
// ("Asia/Calcutta") where the engine resolves a link to the same id; the
// spelling -> zone memo is capped because `tz` is user input.
const formatsByZone = new Map<string, Intl.DateTimeFormat>();
const zoneBySpelling = new Map<string, string>();
const MAX_ZONE_SPELLINGS = 1000;

function resolveZone(tz: string): string {
  let zone = zoneBySpelling.get(tz);
  if (zone === undefined) {
    zone = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
    if (zoneBySpelling.size < MAX_ZONE_SPELLINGS) zoneBySpelling.set(tz, zone);
  }
  return zone;
}

/** Formatter for the wall clock in `tz`. Throws RangeError for an unknown zone. */
function wallClockFormat(tz: string): Intl.DateTimeFormat {
  const zone = resolveZone(tz);
  let format = formatsByZone.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatsByZone.set(zone, format);
  }
  return format;
}

/** Wall-clock fields of the instant `ms` as `format` renders them, plus the zone's UTC offset then. */
function wallClockIn(format: Intl.DateTimeFormat, ms: number) {
  const fields: Record<string, string> = {};
  for (const p of format.formatToParts(ms)) fields[p.type] = p.value;
  const weekday = WEEKDAYS[fields.weekday];
  // Defaulting would silently treat the day as Sunday and fire on the wrong day.
  if (weekday === undefined) throw new Error(`Unexpected weekday from Intl: ${fields.weekday}`);
  const year = parseInt(fields.year, 10);
  const month = parseInt(fields.month, 10);
  const day = parseInt(fields.day, 10);
  const hour = parseInt(fields.hour, 10);
  const minute = parseInt(fields.minute, 10);
  return {
    minute,
    hour,
    day,
    month,
    weekday,
    offsetMs: Date.UTC(year, month - 1, day, hour, minute) - ms,
  };
}

/** Test-only seam over the module's formatter cache. */
export const cronUtilsForTests = {
  MAX_ZONE_SPELLINGS,
  /** Number of zones with cached formatters. */
  cachedZoneCount(): number {
    return formatsByZone.size;
  },
  /** Number of remembered zone spellings. */
  cachedSpellingCount(): number {
    return zoneBySpelling.size;
  },
  /** Forgets every cached formatter and spelling. */
  reset(): void {
    formatsByZone.clear();
    zoneBySpelling.clear();
  },
};

function matchesCronField(field: string, value: number, min: number, max: number): boolean {
  if (field === '*') return true;

  for (const part of field.split(',')) {
    if (part.includes('/')) {
      const [range, step] = part.split('/');
      const stepNum = parseInt(step, 10);
      // A lone start runs to the field maximum, as in cronie: `5/15` is
      // `5-59/15`, and `1/3` in day-of-week reaches 7, which is Sunday. A
      // stored row whose step isValidField now refuses (`5/1e9`, `5/2/3`)
      // keeps matching its start only, as it did before. A refused step on `*`
      // or a range is still read with parseInt and any second `/` dropped, as
      // before: `*/1e9` runs every minute and `1-5/2/3` is 1, 3 and 5.
      const toMax = /^\d+\/\d+$/.test(part);
      const [start, end = toMax ? max : start] = range === '*'
        ? [min, max]
        : range.split('-').map(Number);
      // Values past max never match; stop there so a stored range end the old
      // validator accepted (`2-100000000/1`) cannot stall the search.
      for (let v = start; v <= Math.min(end, max); v += stepNum) {
        if (v === value) return true;
      }
    } else if (part.includes('-')) {
      const [start, end] = part.split('-').map(Number);
      if (value >= start && value <= end) return true;
    } else {
      if (parseInt(part, 10) === value) return true;
    }
  }
  return false;
}
