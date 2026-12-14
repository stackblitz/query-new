import { describe, expect, it } from 'vitest';
import { getEmailDomainError, isAllowedEmailDomain, isAllowedSignInEmail, isAscii, isEmailAddress, isPlusAddressed, normalizeEmail } from './validation';

const SB = ['example.com'];

describe('isAllowedEmailDomain', () => {
  it.each([
    'alice@example.com',
    'Alice@Example.COM',
    '  alice@example.com  ',
    'first.last+tag@example.com',
    // An IdP may assert one; email-link refuses it before the gate (email-link.ts).
    'jos\u00E9@example.com',
  ])('accepts %j', (email) => {
    expect(isAllowedEmailDomain(email, SB)).toBe(true);
  });

  it.each([
    ['double @', 'mallory@evil.com@example.com'],
    ['double @ uppercase', 'MALLORY@EVIL.COM@EXAMPLE.COM'],
    ['empty local part', '@example.com'],
    ['whitespace in local part', 'mal lory@example.com'],
    ['tab in local part', 'mal\tlory@example.com'],
    ['whitespace before @', 'alice @example.com'],
    ['whitespace after @', 'alice@ example.com'],
    ['subdomain', 'x@sub.example.com'],
    ['lookalike suffix', 'x@evilexample.com'],
    ['domain with trailing text', 'x@example.com.evil.io'],
    ['other domain', 'alice@gmail.com'],
    ['no @', 'example.com'],
    ['empty', ''],
    ['whitespace only', '   '],
    ['lookalike non-ASCII domain', 'bob@ex\u0430mple.com'],
  ])('rejects %s (%j)', (_label, email) => {
    expect(isAllowedEmailDomain(email, SB)).toBe(false);
  });

  it('rejects non-string input', () => {
    expect(isAllowedEmailDomain(undefined as unknown as string, SB)).toBe(false);
    expect(isAllowedEmailDomain(null as unknown as string, SB)).toBe(false);
  });

  it('falls back to today\'s domain', () => {
    expect(SB).toEqual(['example.com']);
  });

  it('accepts any of several configured domains, and only those', () => {
    const domains = ['acme.com', 'acme.co.uk'];
    expect(isAllowedEmailDomain('a@acme.com', domains)).toBe(true);
    expect(isAllowedEmailDomain('B@ACME.CO.UK', domains)).toBe(true);
    expect(isAllowedEmailDomain('c@example.com', domains)).toBe(false);
    expect(isAllowedEmailDomain('d@evil.com@acme.com', domains)).toBe(false);
    expect(isAllowedEmailDomain('e@sub.acme.com', domains)).toBe(false);
  });

  it('allows nobody with an empty list', () => {
    expect(isAllowedEmailDomain('alice@example.com', [])).toBe(false);
  });
});

describe('isAllowedSignInEmail', () => {
  it('admits an allowed domain, or exactly an allowed address in any case', () => {
    expect(isAllowedSignInEmail('a@acme.com', ['acme.com'], [])).toBe(true);
    expect(isAllowedSignInEmail(' Boss@Gmail.com ', [], ['boss@gmail.com'])).toBe(true);
    expect(isAllowedSignInEmail('boss2@gmail.com', [], ['boss@gmail.com'])).toBe(false);
    expect(isAllowedSignInEmail('mallory@evil.com@gmail.com', [], ['boss@gmail.com'])).toBe(false);
    expect(isAllowedSignInEmail('boss@gmail.com', [])).toBe(false);
  });
});

describe('isAscii', () => {
  it.each(['', 'alice@example.com', ' !~', 'first.last+tag@example.com'])('accepts printable ASCII %j', (s) => {
    expect(isAscii(s)).toBe(true);
  });

  it.each([
    ['NUL', 'b\u0000ob@acme.com'],
    ['tab', 'b\tob@acme.com'],
    ['newline', 'bob@acme.com\n'],
    ['unit separator U+001F', 'b\u001Fob@acme.com'],
    ['DEL U+007F', 'b\u007Fob@acme.com'],
  ])('rejects a control character: %s', (_label, s) => {
    expect(isAscii(s)).toBe(false);
  });

  it('rejects a non-ASCII character', () => {
    expect(isAscii('b\u043Eb@acme.com')).toBe(false);
  });
});

describe('normalizeEmail', () => {
  it('trims and lowercases', () => {
    expect(normalizeEmail(' Alice@Example.com ')).toBe('alice@example.com');
    expect(normalizeEmail('bob@example.com')).toBe('bob@example.com');
  });

  it('keeps a compatibility form distinct from the ASCII address it resembles', () => {
    expect(normalizeEmail('\uFF41lice@acme.com')).toBe('\uFF41lice@acme.com');
    expect(normalizeEmail('o\uFB03ce@acme.com')).toBe('o\uFB03ce@acme.com');
  });
});

describe('getEmailDomainError', () => {
  it('names the allowed domain', () => {
    expect(getEmailDomainError(SB)).toBe('Only @example.com email addresses are allowed');
  });

  it('lists several domains', () => {
    expect(getEmailDomainError(['a.com', 'b.com'])).toBe('Only @a.com or @b.com email addresses are allowed');
    expect(getEmailDomainError(['a.com', 'b.com', 'c.com'])).toBe('Only @a.com, @b.com or @c.com email addresses are allowed');
  });

  it('says so when no domain is allowed', () => {
    expect(getEmailDomainError([])).toBe('No email domain is allowed to sign in');
  });
});

describe('isEmailAddress (open sign-up)', () => {
  it('takes any domain with a dot', () => {
    expect(isEmailAddress('new@gmail.com')).toBe(true);
    expect(isEmailAddress(' New@Sub.Example.org ')).toBe(true);
  });

  it('refuses what isAllowedEmailDomain refuses for its shape', () => {
    for (const email of ['', 'new', '@gmail.com', 'a@b@gmail.com', 'a b@gmail.com', 'a@localhost', 'a@gmail.', 'a@.com', 'a@gm ail.com', 'address too long@invalid']) {
      expect(isEmailAddress(email)).toBe(false);
    }
  });

  it('refuses mailbox syntax, whose domain the disposable check would misread', () => {
    for (const email of ['<a@mailinator.com>', 'a@mailinator.com>', '<a@mailinator.com', 'a@(x)mailinator.com', 'a@mailinator.com(x)', '"a"@mailinator.com', 'a@[mailinator.com]', 'a@mailinator.com;']) {
      expect(isEmailAddress(email)).toBe(false);
    }
  });

  it('still takes hyphens, digits and Unicode labels', () => {
    for (const email of ['a@my-host.example', 'a@1and1.co.uk', 'a@bücher.example', 'first.last+x@example.com']) {
      expect(isEmailAddress(email)).toBe(true);
    }
  });
});

describe('isPlusAddressed', () => {
  it('finds a "+tag" in the local part only', () => {
    expect(isPlusAddressed('bob+x@acme.com')).toBe(true);
    expect(isPlusAddressed('+@acme.com')).toBe(true);
    expect(isPlusAddressed('bob@acme.com')).toBe(false);
    expect(isPlusAddressed('bob@a+cme.com')).toBe(false);
  });
});
