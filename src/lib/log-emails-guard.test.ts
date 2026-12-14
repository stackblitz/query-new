import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard: no console call in src logs an email variable as is.
 * Narrow on purpose: it flags an identifier ending in "email" (email,
 * profile.email, bootstrapEmail, user?.email), named recipient, or a plural
 * that lists people (emails, owners, admins, invitees, recipients), either
 * interpolated (${email}) or passed as its own argument. Wrap it in
 * redactEmail() or log the profile id instead.
 */

const SRC = path.join(__dirname, '..');
const EMAIL_IDENT = String.raw`[\w$.?]*\b(?:\w*[eE]mails?|recipients?|\w*(?:[oO]wner|[aA]dmin|[iI]nvitee)s)`;
const INTERPOLATED = new RegExp(String.raw`\$\{\s*${EMAIL_IDENT}\s*(?:\}|\?\?|\|\|)`);
const BARE_ARG = new RegExp(String.raw`(?:^\(|,)\s*${EMAIL_IDENT}\s*(?=[,)])`);
const REDACTED = /\bredactEmail\([^()]*\)/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name) || entry.name.endsWith('.generated.ts')) return [];
    return [full];
  });
}

/**
 * Each console.log/info/warn/error/debug call in `source`, from its "(" to the
 * matching ")". Parens inside string literals count too: an unbalanced one
 * cuts the args short (a missed offender, never a false alarm).
 */
export function consoleCalls(source: string): { line: number; args: string }[] {
  const calls: { line: number; args: string }[] = [];
  for (const match of source.matchAll(/\bconsole\.(?:log|info|warn|error|debug)\(/g)) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let end = open;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    calls.push({ line: source.slice(0, match.index).split('\n').length, args: source.slice(open, end + 1) });
  }
  return calls;
}

export function logsRawEmail(args: string): boolean {
  const unredacted = args.replace(REDACTED, 'redacted');
  return INTERPOLATED.test(unredacted) || BARE_ARG.test(unredacted);
}

describe('console calls never log an email as is', () => {
  it('flags the obvious forms and passes redacted ones', () => {
    expect(logsRawEmail("('[x] no Slack user for', profile.email)")).toBe(true);
    expect(logsRawEmail('(`[x] owner: ${email}`)')).toBe(true);
    expect(logsRawEmail('(`[x] (${bootstrapEmail})`)')).toBe(true);
    expect(logsRawEmail('(`[x] ${user?.email}: done`)')).toBe(true);
    expect(logsRawEmail("('[x]', recipient, 'bounced')")).toBe(true);
    expect(logsRawEmail("(`[x] ${user.email ?? '-'}`)")).toBe(true);
    expect(logsRawEmail("(`[x] ${email || 'none'}`)")).toBe(true);
    expect(logsRawEmail('(`[roles] Bootstrapped roles (${result}); owner: ${owners}`)')).toBe(true);
    expect(logsRawEmail("('[x] notified', adminEmails, invitees)")).toBe(true);
    expect(logsRawEmail('(`[x] ${isOwner} ${owner.id} ${ownersCount}`)')).toBe(false);
    expect(logsRawEmail('(`[x] owner: ${redactEmail(email)}`)')).toBe(false);
    expect(logsRawEmail("('[x] no Slack user for profile', run.userId, redactEmail(profile.email))")).toBe(false);
    expect(logsRawEmail("('[slack] Cannot answer a reply without the sender email')")).toBe(false);
  });

  it('finds every call, multi-line ones included', () => {
    const calls = consoleCalls("a();\nconsole.warn(\n  'x',\n  f(email),\n);\nconsole.log(`${email}`);");
    expect(calls).toEqual([{ line: 2, args: "(\n  'x',\n  f(email),\n)" }, { line: 6, args: '(`${email}`)' }]);
  });

  it('holds across src', () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      consoleCalls(readFileSync(file, 'utf8'))
        .filter((call) => logsRawEmail(call.args))
        .map((call) => `${path.relative(SRC, file)}:${call.line}`),
    );
    expect(offenders).toEqual([]);
  });
});
