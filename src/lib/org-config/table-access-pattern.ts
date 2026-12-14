// A table pattern of org config's tableAccess: DATABASE.SCHEMA.TABLE,
// SCHEMA.TABLE or TABLE. Each part is a name with * wildcards, or a "quoted" name
// matched exactly as written. A part left out on the left matches anything.
// No imports: schema.ts validates with it, and the org config docs generator
// loads schema.ts with Node's type stripping (docs.test.ts).

export interface TablePatternPart {
  text: string;
  /** Written in double quotes: matched exactly as written, `*` included. */
  quoted: boolean;
}

/** At most this many parts: a database (catalog, project), a schema (dataset), a table. */
export const TABLE_PATTERN_MAX_PARTS = 3;

/** The parts of `pattern`, database first, left-padded with `*` to three; null when it isn't a table pattern. */
export function parseTablePattern(pattern: string): TablePatternPart[] | null {
  const parts: TablePatternPart[] = [];
  let i = 0;
  for (;;) {
    if (pattern[i] === '"') {
      let text = '';
      let j = i + 1;
      for (;;) {
        if (j >= pattern.length) return null;
        if (pattern[j] === '"') {
          if (pattern[j + 1] !== '"') break;
          text += '"';
          j += 2;
        } else {
          text += pattern[j++];
        }
      }
      if (!text) return null;
      parts.push({ text, quoted: true });
      i = j + 1;
    } else {
      let j = i;
      while (j < pattern.length && pattern[j] !== '.' && pattern[j] !== '"') j++;
      const text = pattern.slice(i, j);
      if (!text || /\s/.test(text)) return null;
      parts.push({ text, quoted: false });
      i = j;
    }
    if (i === pattern.length) break;
    if (pattern[i] !== '.') return null;
    i++;
  }
  if (parts.length > TABLE_PATTERN_MAX_PARTS) return null;
  while (parts.length < TABLE_PATTERN_MAX_PARTS) parts.unshift({ text: '*', quoted: false });
  return parts;
}
