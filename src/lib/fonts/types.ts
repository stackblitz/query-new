/**
 * Shared shapes for the custom-font feature. Pure types + constants so both the
 * API routes and the browser can import this without pulling in Node modules.
 */

export type FontStyle = 'normal' | 'italic';

export type FontMediaType = 'font/ttf' | 'font/otf' | 'font/woff' | 'font/woff2';

/** The `format()` hint a browser expects in `@font-face src` for each container. */
export const FONT_FORMAT_BY_MEDIA_TYPE: Record<FontMediaType, string> = {
  'font/ttf': 'truetype',
  'font/otf': 'opentype',
  'font/woff': 'woff',
  'font/woff2': 'woff2',
};

export const FONT_MEDIA_TYPES = Object.keys(FONT_FORMAT_BY_MEDIA_TYPE) as FontMediaType[];

export function isFontMediaType(value: unknown): value is FontMediaType {
  return typeof value === 'string' && (FONT_MEDIA_TYPES as string[]).includes(value);
}

export function isFontStyle(value: unknown): value is FontStyle {
  return value === 'normal' || value === 'italic';
}

/** Hard cap on a single upload. Variable TTFs are typically 100–400 KB. */
export const MAX_FONT_BYTES = 5 * 1024 * 1024;

/** Fonts per org: any member may upload, so without a cap one could fill the database 5 MB at a time. */
export const MAX_FONTS_PER_ORG = 50;

export const MAX_FAMILY_NAME_LENGTH = 80;

/** One uploaded face, as returned by `GET /api/fonts` (no binary). */
export interface CustomFontSummary {
  id: string;
  family: string;
  style: FontStyle;
  /** `font-weight` descriptor: "400" or a variable range like "100 900". */
  weight: string;
  file_name: string;
  media_type: FontMediaType;
  byte_size: number;
  uploaded_by: { id: string | null; email: string | null };
  created_at: string;
  /** Whether the current user may delete or rename this face. */
  can_manage: boolean;
}

/**
 * Which uploaded family (by name) is applied to each slot. `null` means the
 * app's built-in font. Stored per browser, like the theme.
 */
export interface FontSelection {
  body: string | null;
  heading: string | null;
}

export const EMPTY_FONT_SELECTION: FontSelection = { body: null, heading: null };

/** CSS `font-weight` descriptor: "400", "100 900". */
const WEIGHT_PATTERN = /^([1-9]\d{0,2})(?: ([1-9]\d{0,2}))?$/;

/**
 * Validates a `font-weight` descriptor. Returns the normalised string, or an
 * error message. Accepts a single value (1–1000) or an ascending range.
 */
export function normalizeFontWeight(value: unknown): { weight: string } | { error: string } {
  if (typeof value !== 'string') return { error: 'Weight must be a string' };
  const trimmed = value.trim().replace(/\s+/g, ' ');
  const match = WEIGHT_PATTERN.exec(trimmed);
  if (!match) {
    return { error: 'Weight must be a number like "400" or a range like "100 900"' };
  }
  const lo = Number(match[1]);
  const hi = match[2] === undefined ? undefined : Number(match[2]);
  if (lo < 1 || lo > 1000 || (hi !== undefined && (hi > 1000 || hi < lo))) {
    return { error: 'Weight values must be between 1 and 1000, low before high' };
  }
  return { weight: hi === undefined ? String(lo) : `${lo} ${hi}` };
}

/**
 * Validates a family name for use in CSS. Rejects the characters that would
 * let a name break out of a quoted `font-family` string or a CSS rule.
 */
export function normalizeFontFamily(value: unknown): { family: string } | { error: string } {
  if (typeof value !== 'string') return { error: 'Family name must be a string' };
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return { error: 'Family name is required' };
  if (trimmed.length > MAX_FAMILY_NAME_LENGTH) {
    return { error: `Family name must be ${MAX_FAMILY_NAME_LENGTH} characters or fewer` };
  }
  if (/["'\\;{}<>\u0000-\u001f\u007f]/.test(trimmed)) {
    return { error: 'Family name contains characters that are not allowed' };
  }
  return { family: trimmed };
}
