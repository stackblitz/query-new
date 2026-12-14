/**
 * Exactly one '@', a non-empty local part without whitespace, and the domain
 * exactly one of `allowedDomains` (case-insensitive, surrounding whitespace
 * ignored). A suffix check alone would accept 'mallory@evil.com@example.com'.
 * An empty list allows nobody.
 */
export function isAllowedEmailDomain(email: string, allowedDomains: readonly string[]): boolean {
  if (!email || typeof email !== 'string') return false;
  const parts = email.trim().toLowerCase().split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length > 0 && !/\s/.test(local) && allowedDomains.some((d) => d.toLowerCase() === domain);
}

/**
 * isAllowedEmailDomain's shape check with any dotted hostname as the domain:
 * for open sign-up, where no domain list applies. Mailbox syntax
 * ('<a@mailinator.com>', 'a@(x)mailinator.com') is refused: the mailer would
 * deliver to the bare address, while the disposable-domain check
 * would read the domain with the '>' or comment still on it.
 */
export function isEmailAddress(email: string): boolean {
  if (!email || typeof email !== 'string') return false;
  const parts = email.trim().split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length > 0 && !/[\s<>()[\]\\,;:"]/.test(local) && /^[\p{L}\p{M}\p{N}-]+(\.[\p{L}\p{M}\p{N}-]+)+$/u.test(domain);
}

/**
 * Whether `email` may sign in: on one of `allowedDomains`, or exactly one of
 * `allowedEmails` (normalised addresses: a first-run install's owner,
 * src/lib/auth/config.ts).
 */
export function isAllowedSignInEmail(email: string, allowedDomains: readonly string[], allowedEmails: readonly string[] = []): boolean {
  if (isAllowedEmailDomain(email, allowedDomains)) return true;
  return typeof email === 'string' && allowedEmails.includes(normalizeEmail(email));
}

/**
 * Whether the local part has a "+tag" (bob+x@acme.com). Most mail systems
 * deliver it to bob@'s inbox, but it is another profile, so a disabled or
 * removed bob could sign back in through it with a fresh one: no sign-in
 * method admits it.
 */
export function isPlusAddressed(email: string): boolean {
  return email.split('@')[0].includes('+');
}

/**
 * Canonical form of an email. profiles.email is unique case-sensitively, so
 * every path that writes it (sign-in providers, ensureProfile for invites and
 * support sessions) must agree on one spelling or one person gets two profiles.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Printable ASCII only (space to '~'): control characters (\x00-\x1f, \x7f)
 * are no part of an address and pass isAllowedEmailDomain's whitespace check.
 */
export function isAscii(s: string): boolean {
  return /^[\x20-\x7e]*$/.test(s);
}

export function getEmailDomainError(allowedDomains: readonly string[]): string {
  if (allowedDomains.length === 0) return 'No email domain is allowed to sign in';
  const names = allowedDomains.map((d) => `@${d}`);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `Only ${list} email addresses are allowed`;
}
