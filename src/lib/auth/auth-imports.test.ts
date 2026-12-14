import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// A guard on auth() callers. auth() alone does not refuse a copy of a signed-out
// session's cookie when the sign-out can't be checked (the jwt callback fails
// open), so only signedInSession (src/lib/auth/signed-in-session.ts) calls it,
// and only the Auth.js route takes the handlers. Any other import of src/auth.ts
// fails here: use signedInSession or getAuthenticatedUser instead.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');
const AUTH = path.join(SRC, 'auth');

// File -> the names it may import from src/auth.ts.
const ALLOWED: Record<string, string[]> = {
  'src/lib/auth/signed-in-session.ts': ['auth'],
  'src/app/api/auth/[...nextauth]/route.ts': ['handlers'],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(file);
    return /\.(tsx?|jsx?|mjs|cjs)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [file] : [];
  });
}

/** Whether a specifier names src/auth.ts: '@/auth', or a relative path to it. */
function isAuthModule(file: string, spec: string): boolean {
  const target = spec.startsWith('@/') ? path.join(SRC, spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(file), spec) : null;
  return target !== null && target.replace(/\.(ts|js)$/, '').replace(/[\\/]index$/, '') === AUTH;
}

interface Import { file: string; line: number; names: string[] | null }

// Static imports and re-exports (with their names), side-effect imports, and
// dynamic import() / require() (names unknown: null).
const STATIC = /\b(?:import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g;
const DYNAMIC = /\b(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

function namesOf(clause: string): string[] | null {
  const braces = clause.match(/^\{([^}]*)\}$/);
  if (!braces) return null; // a default or namespace import: everything
  return braces[1].split(',').map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean);
}

function authImports(): Import[] {
  const found: Import[] = [];
  for (const file of sourceFiles(SRC)) {
    if (file.replace(/\.ts$/, '') === AUTH) continue;
    const src = readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const lineOf = (i: number) => src.slice(0, i).split('\n').length;
    for (const m of src.matchAll(STATIC)) {
      const spec = m[3] ?? m[4];
      if (isAuthModule(file, spec)) found.push({ file: rel, line: lineOf(m.index!), names: m[3] ? namesOf(m[2]) : [] });
    }
    for (const m of src.matchAll(DYNAMIC)) {
      if (isAuthModule(file, m[1])) found.push({ file: rel, line: lineOf(m.index!), names: null });
    }
  }
  return found;
}

describe('imports of src/auth.ts', () => {
  const found = authImports();

  it('finds the allowed ones', () => {
    expect(found.map((i) => i.file).sort()).toEqual(expect.arrayContaining(Object.keys(ALLOWED).sort()));
  });

  it('come only from signedInSession and the Auth.js route', () => {
    const refused = found.filter((i) => !i.names || !i.names.every((n) => ALLOWED[i.file]?.includes(n)));
    expect(
      refused.map((i) => `${i.file}:${i.line} (${i.names ? i.names.join(', ') || 'side effect' : 'dynamic or whole module'})`),
      "These import src/auth.ts directly. auth() alone lets a copy of a signed-out session's cookie through when the " +
        'sign-out check fails: use signedInSession from src/lib/auth/signed-in-session.ts, or getAuthenticatedUser.',
    ).toEqual([]);
  });

  it.each([
    ["import { auth } from '@/auth';", 'src/app/x/route.ts', ['auth']],
    ['import { auth as a, signIn } from "@/auth"', 'src/app/x/route.ts', ['auth', 'signIn']],
    ["import * as all from '../../auth';", 'src/app/x/route.ts', null],
    ["const { auth } = await import('@/auth');", 'src/lib/x.ts', null],
    ["import { auth } from './auth';", 'src/x.ts', ['auth']],
  ])('recognises %s', (code, file, names) => {
    const abs = path.join(ROOT, file);
    const m = [...code.matchAll(STATIC)][0];
    if (m) {
      expect(isAuthModule(abs, m[3] ?? m[4])).toBe(true);
      expect(namesOf(m[2])).toEqual(names);
    } else {
      expect(isAuthModule(abs, [...code.matchAll(DYNAMIC)][0][1])).toBe(true);
    }
  });

  it('ignores other modules named auth', () => {
    expect(isAuthModule(path.join(SRC, 'app/x/route.ts'), '@/lib/auth')).toBe(false);
    expect(isAuthModule(path.join(SRC, 'app/x/route.ts'), 'next-auth')).toBe(false);
    expect(isAuthModule(path.join(SRC, 'lib/auth/x.ts'), './config')).toBe(false);
  });
});
