import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fmt, parseDate } from '../../../webcontainer-template/src/qn/format';

// Node applies a changed process.env.TZ only on the main thread of a process, so
// under --pool=threads a stub leaves the zone at UTC. Probe once so that pool
// reports these tests as skipped instead of passing them as UTC.
function zoneFollowsTzStub(): boolean {
  vi.stubEnv('TZ', 'Europe/Berlin');
  try {
    return new Date(0).getTimezoneOffset() === -60;
  } finally {
    vi.unstubAllEnvs();
  }
}

// App queries return TIMESTAMP_NTZ as the session's zone-less text.
// vitest.global-setup.ts pins TZ=UTC; a viewer east of UTC is what broke.
describe.skipIf(!zoneFollowsTzStub())('fmt dates for a viewer east of UTC (template)', () => {
  beforeEach(() => {
    vi.stubEnv('TZ', 'Europe/Berlin');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads a zone-less timestamp as UTC, as the ISO instant it replaced', () => {
    for (const v of ['2024-01-01 00:00:00.000', '2024-01-01T00:00:00.000', '2024-01-01 00:00', '2024-01-01 00:00:00.123456789']) {
      expect(parseDate(v).toISOString(), v).toBe(v.startsWith('2024-01-01 00:00:00.123') ? '2024-01-01T00:00:00.123Z' : '2024-01-01T00:00:00.000Z');
    }
    expect(fmt.date('2024-01-01 00:00:00.000')).toBe(fmt.date('2024-01-01T00:00:00.000Z'));
    expect(fmt.date('2024-01-01 00:00:00.000')).toMatch(/Jan 1, 2024/);
    // A monthly chart's x labels (charts.tsx guessXFormat).
    expect(fmt.date('2024-01-01 00:00:00.000', 'month')).toMatch(/Jan 24/);
  });

  it('leaves values that carry a zone, and DATE text, as they were', () => {
    expect(parseDate('2024-01-01T00:00:00.000Z').toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(parseDate('2024-01-01T00:00:00.000+01:00').toISOString()).toBe('2023-12-31T23:00:00.000Z');
    expect(parseDate('2024-01-01').toISOString()).toBe('2024-01-01T00:00:00.000Z');
    const d = new Date('2024-06-01T12:00:00Z');
    expect(parseDate(d)).toBe(d);
  });

  it('fmt.auto formats a space-separated timestamp cell as a date', () => {
    expect(fmt.auto('2024-01-01 00:00:00.000')).toBe(fmt.date('2024-01-01'));
    expect(fmt.auto('2024-01-01')).toBe(fmt.date('2024-01-01'));
    expect(fmt.auto('2024-01-01x')).toBe('2024-01-01x');
  });
});
