import { describe, it, expect } from 'vitest';
import { NEW_ITEM_CONFIG, isFiniteThreshold, normalizeReportConfig, thresholdNumber, wouldPost, type ReportConfig } from './report-mode';

const E: ReportConfig = {
  thresholdEnabled: true,
  reportSqlQuery: 'SELECT r',
  slackNotifyAlways: false,
  slackNotifyOnThreshold: true,
};

describe('normalizeReportConfig', () => {
  it('blank report becomes null', () => {
    expect(normalizeReportConfig(E, { reportSqlQuery: '   ' }).reportSqlQuery).toBeNull();
  });
  it('trims report sql', () => {
    expect(normalizeReportConfig(E, { reportSqlQuery: '  SELECT r2 \n' }).reportSqlQuery).toBe('SELECT r2');
  });
  it('clears report on explicit null', () => {
    expect(normalizeReportConfig(E, { reportSqlQuery: null }).reportSqlQuery).toBeNull();
  });
  it('threshold off clears report', () => {
    expect(normalizeReportConfig(E, { thresholdEnabled: false }).reportSqlQuery).toBeNull();
  });
  it('report forces notify flags', () => {
    const r = normalizeReportConfig(E, { slackNotifyAlways: true, slackNotifyOnThreshold: false });
    expect(r.slackNotifyAlways).toBe(false);
    expect(r.slackNotifyOnThreshold).toBe(true);
  });
  it('non-boolean body values keep existing', () => {
    expect(normalizeReportConfig({ ...E, thresholdEnabled: false }, { thresholdEnabled: 'true' }).thresholdEnabled).toBe(false);
  });
  it('non-string report sql keeps existing', () => {
    const r = normalizeReportConfig({ ...E, thresholdEnabled: true, reportSqlQuery: 'SELECT r' }, { reportSqlQuery: 123 });
    expect(r.reportSqlQuery).toBe('SELECT r');
  });
  it('isActive-only body changes nothing', () => {
    expect(normalizeReportConfig(E, { isActive: false })).toEqual(E);
  });
  it('no report leaves flags as sent', () => {
    const r = normalizeReportConfig(NEW_ITEM_CONFIG, { thresholdEnabled: true, slackNotifyAlways: true });
    expect(r.slackNotifyAlways).toBe(true);
    expect(r.reportSqlQuery).toBeNull();
  });
});

describe('thresholdNumber', () => {
  it('reads numbers and decimal text, as exact NUMBER and NUMERIC columns arrive', () => {
    expect([3, -1.5, BigInt('9007199254740993'), '42', '-0.25', ' 7 ', '1.5e3'].map(thresholdNumber)).toEqual([3, -1.5, 9007199254740992, 42, -0.25, 7, 1500]);
  });
  it('reads dates, times and timestamps as no number, not their year', () => {
    const values = ['2024-01-01', '2024-01-01 10:00:00.000 -0800', '2024-01-01T10:00:00.000Z', '10:30:00', new Date('2024-01-01')];
    for (const v of values) expect(thresholdNumber(v)).toBeNaN();
  });
  it('reads other text, blanks and nulls as no number', () => {
    for (const v of ['12%', '1,000', '', '  ', '0x10', 'abc', null, undefined, true, {}]) expect(thresholdNumber(v)).toBeNaN();
  });
});

describe('isFiniteThreshold', () => {
  it('accepts numbers and numeric strings', () => {
    for (const v of [0, -1.5, '42', ' 3.25 ']) expect(isFiniteThreshold(v)).toBe(true);
  });
  it('rejects null, blank, NaN and non-numeric values', () => {
    for (const v of [null, undefined, '', '  ', 'abc', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(isFiniteThreshold(v)).toBe(false);
    }
  });
  it('accepts values just inside numeric(20, 6)', () => {
    for (const v of [99999999999999, -99999999999999, '99999999999999.5']) expect(isFiniteThreshold(v)).toBe(true);
  });
  it('rejects hex, binary and octal strings', () => {
    for (const v of ['0x10', '0b1', '0o7']) expect(isFiniteThreshold(v)).toBe(false);
  });
  it('accepts exponent notation up to e±1000', () => {
    for (const v of ['1.5e3', '2E-4', '0e1000', '1e-1000']) expect(isFiniteThreshold(v)).toBe(true);
  });
  it('rejects exponents beyond e±1000 even when the value rounds to zero', () => {
    for (const v of ['0e1001', '1e-1001', '0e5000', '0e1073741823']) expect(isFiniteThreshold(v)).toBe(false);
  });
  it('rejects a 100k-digit run followed by a non-digit', () => {
    expect(isFiniteThreshold('1'.repeat(100_000) + 'x')).toBe(false);
  });
  it('rejects values that would overflow numeric(20, 6)', () => {
    for (const v of [1e14, -1e14, 1e15, '1e15', '100000000000000']) expect(isFiniteThreshold(v)).toBe(false);
  });
});

describe('wouldPost', () => {
  it('matches the Slack gate across the truth table', () => {
    for (const channels of [[], ['C1']])
      for (const always of [false, true])
        for (const onT of [false, true])
          for (const triggered of [false, true]) {
            const sq = { slackChannels: channels, slackNotifyAlways: always, slackNotifyOnThreshold: onT };
            expect(wouldPost(sq, triggered, true)).toBe(channels.length > 0 && (always || (onT && triggered)));
          }
  });
  it('is false without a token', () => {
    expect(wouldPost({ slackChannels: ['C1'], slackNotifyAlways: true, slackNotifyOnThreshold: true }, true, false)).toBe(false);
  });
});
