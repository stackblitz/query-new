import { describe, it, expect } from 'vitest';
import {
  slideConfigSchema, deckThemeSchema, parseSlideConfig,
  storableDeckTitle, storableDeckSubtitle, DECK_TITLE_MAX, DECK_SUBTITLE_MAX,
} from './validation';

describe('slideConfigSchema', () => {
  it('accepts a valid title slide', () => {
    expect(slideConfigSchema.safeParse({ schema_version: 1, type: 'title', headline: 'ARR grew 40%' }).success).toBe(true);
  });
  it('rejects a table with more than 8 rows', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ a: i }));
    expect(slideConfigSchema.safeParse({ schema_version: 1, type: 'table', columns: [{ key: 'a', label: 'A' }], rows }).success).toBe(false);
  });
  it('rejects a bridge where operators length != terms length - 1', () => {
    expect(slideConfigSchema.safeParse({
      schema_version: 1, type: 'bridge',
      terms: [{ value: '1', label: 'a' }, { value: '2', label: 'b' }], operators: ['+', '-'],
    }).success).toBe(false);
  });
  it('rejects a kpi_row with more than 4 stats', () => {
    const stats = Array.from({ length: 5 }, () => ({ value: '1', label: 'x' }));
    expect(slideConfigSchema.safeParse({ schema_version: 1, type: 'kpi_row', stats }).success).toBe(false);
  });
  it('rejects a chart with a non-primitive cell value', () => {
    expect(slideConfigSchema.safeParse({
      schema_version: 1, type: 'chart',
      chart: { type: 'bar', data: [{ x: { nested: true }, y: 1 }], xAxis: 'x', yAxis: 'y' },
    }).success).toBe(false);
  });
  it('keeps a chart series list through parsing', () => {
    const series = [{ key: 'y', type: 'bar' }, { key: 'z', type: 'line', axis: 'right' }];
    const parsed = parseSlideConfig({ schema_version: 1, type: 'chart', chart: { type: 'bar', data: [{ x: 'a', y: 1, z: 2 }], xAxis: 'x', yAxis: ['y', 'z'], series } });
    expect(parsed.ok && parsed.config.type === 'chart' && parsed.config.chart.series).toEqual(series);
  });
  it('accepts a stored chart with series: null, or null fields in an entry', () => {
    const chart = { type: 'bar', data: [{ x: 'a', y: 1 }], xAxis: 'x', yAxis: 'y' };
    expect(parseSlideConfig({ schema_version: 1, type: 'chart', chart: { ...chart, series: null } }).ok).toBe(true);
    expect(parseSlideConfig({ schema_version: 1, type: 'chart', chart: { ...chart, series: [{ key: 'y', type: null, axis: null }] } }).ok).toBe(true);
  });
  it('rejects a chart exceeding the point cap', () => {
    const data = Array.from({ length: 501 }, (_, i) => ({ x: String(i), y: i }));
    expect(slideConfigSchema.safeParse({ schema_version: 1, type: 'chart', chart: { type: 'line', data, xAxis: 'x', yAxis: 'y' } }).success).toBe(false);
  });
});

describe('deckThemeSchema', () => {
  const good = {
    colors: { ink: '#1a2233', muted: '#5b6474', faint: '#8b93a3', accent: '#1c5bd8', warm: '#b7791f', rule: '#e3e6ec', background: '#ffffff' },
    fontStack: 'sans',
  };
  it('accepts hex colors', () => { expect(deckThemeSchema.safeParse(good).success).toBe(true); });
  it('rejects a non-hex color (CSS function / url)', () => {
    expect(deckThemeSchema.safeParse({ ...good, colors: { ...good.colors, accent: 'url(x)' } }).success).toBe(false);
  });
  it('rejects an svg logo media type', () => {
    expect(deckThemeSchema.safeParse({ ...good, logo: { mediaType: 'image/svg+xml', base64: 'x' } }).success).toBe(false);
  });
});

describe('parseSlideConfig', () => {
  it('returns ok:false with a message for malformed config instead of throwing', () => {
    expect(parseSlideConfig({ type: 'title' }).ok).toBe(false);
  });
  it('returns ok:true and the typed config for a valid row', () => {
    expect(parseSlideConfig({ schema_version: 1, type: 'bullets', points: ['a', 'b'] }).ok).toBe(true);
  });
});

// Duplicate and version restore copy a stored title, which may predate the caps.
describe('storableDeckTitle', () => {
  it.each([['empty', ''], ['blank', '   '], ['null', null], ['a number', 42], ['undefined', undefined]])(
    "stores 'Untitled deck' for a title that is %s",
    (_what, raw) => { expect(storableDeckTitle(raw)).toBe('Untitled deck'); },
  );
  it('truncates a title over DECK_TITLE_MAX', () => {
    expect(storableDeckTitle('x'.repeat(DECK_TITLE_MAX + 50))).toBe('x'.repeat(DECK_TITLE_MAX));
  });
  it('drops the lone high surrogate left when the cut splits a surrogate pair', () => {
    // '😀' is two UTF-16 units; placed so the cap falls between them, the plain slice would keep its orphan high half.
    const out = storableDeckTitle('a'.repeat(DECK_TITLE_MAX - 1) + '😀');
    expect(out).toBe('a'.repeat(DECK_TITLE_MAX - 1));
    expect(/[\uD800-\uDBFF]$/.test(out)).toBe(false);
  });
  it('keeps a surrogate pair that ends exactly at the cap', () => {
    const out = storableDeckTitle('a'.repeat(DECK_TITLE_MAX - 2) + '😀');
    expect(out).toBe('a'.repeat(DECK_TITLE_MAX - 2) + '😀');
  });
  it('keeps a valid title as stored', () => {
    expect(storableDeckTitle(' Q3 review ')).toBe(' Q3 review ');
  });

  it('falls back when only whitespace survives the cut', () => {
    expect(storableDeckTitle(' '.repeat(DECK_TITLE_MAX) + 'late text')).toBe('Untitled deck');
    expect(storableDeckTitle(' '.repeat(DECK_TITLE_MAX - 1) + '😀')).toBe('Untitled deck');
  });
});

describe('storableDeckSubtitle', () => {
  it('truncates a subtitle over DECK_SUBTITLE_MAX and keeps a shorter one', () => {
    expect(storableDeckSubtitle('s'.repeat(DECK_SUBTITLE_MAX + 1))).toBe('s'.repeat(DECK_SUBTITLE_MAX));
    expect(storableDeckSubtitle('sub')).toBe('sub');
  });
  it('drops the lone high surrogate left when the subtitle cut splits a surrogate pair', () => {
    const out = storableDeckSubtitle('s'.repeat(DECK_SUBTITLE_MAX - 1) + '😀');
    expect(out).toBe('s'.repeat(DECK_SUBTITLE_MAX - 1));
  });
  it('stores null for a missing or non-string subtitle', () => {
    expect(storableDeckSubtitle(null)).toBeNull();
    expect(storableDeckSubtitle(7)).toBeNull();
  });
});
