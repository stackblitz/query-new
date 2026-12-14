import { z } from 'zod';
import type { EmailSection } from '@/lib/org-config/schema';
import { usesDeploymentSettings } from '@/lib/orgs/platform';

// Who sends transactional email: the org config's `email` section when one is
// stored, else, for the deployment's own org only, the deployment's sender from
// env (EMAIL_PROVIDER, EMAIL_FROM and the provider's credentials). Never a mix
// of the two. Any other org without a section has no sender
// (src/lib/orgs/platform.ts).

type Env = Record<string, string | undefined>;

/** Where an admin sets up the sender. */
export const EMAIL_SETTINGS_PAGE = 'Settings → Admin → Email';

/** Neither the org config nor (for the deployment's own org) the deployment configures a sender. Features that send email stay off. */
export class EmailNotConfiguredError extends Error {
  constructor(deploymentOrg = false) {
    super(
      deploymentOrg
        ? `Email is not configured: set it up in ${EMAIL_SETTINGS_PAGE}, or set EMAIL_PROVIDER and EMAIL_FROM on the deployment`
        : `Email is not set up for this organization: an owner can set it up in ${EMAIL_SETTINGS_PAGE}`,
    );
    this.name = 'EmailNotConfiguredError';
  }
}

/** The env `orgId`'s sender may fall back to: the deployment's for its own org, none for any other. */
export function emailEnvFor(orgId: string, env: Env = process.env): Env {
  return usesDeploymentSettings(orgId) ? env : {};
}

/** A sender is configured but unusable (a missing env var, an unresolvable secret). Names settings, never values. */
export class EmailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailConfigError';
  }
}

export type EmailProvider = EmailSection['provider'];

/** What the admin may see about the sender: no credentials. */
export interface EmailSender {
  source: 'org-config' | 'env';
  provider: EmailProvider;
  from: string;
  replyTo?: string;
}

export type SmtpSettings =
  | { url: string }
  | { host: string; port: number; secure: boolean; auth?: { user: string; pass: string } };

export type EmailSettings = EmailSender &
  ({ provider: 'resend'; apiKey: string } | { provider: 'smtp'; smtp: SmtpSettings });

const isEmail = (value: string) => z.email().safeParse(value).success;

function envProvider(env: Env): EmailProvider | null {
  const provider = env.EMAIL_PROVIDER?.trim();
  if (!provider) return null;
  if (provider !== 'resend' && provider !== 'smtp') {
    throw new EmailConfigError(`EMAIL_PROVIDER must be "resend" or "smtp", not "${provider}"`);
  }
  return provider;
}

/**
 * The sender, without resolving credentials: `section` is the stored email
 * section (undefined = none). Null when neither configures one; throws
 * EmailConfigError when env names a provider but EMAIL_FROM is unusable.
 */
export function emailSender(section: EmailSection | undefined, env: Env): EmailSender | null {
  if (section) return { source: 'org-config', provider: section.provider, from: section.from, replyTo: section.replyTo };
  const provider = envProvider(env);
  if (!provider) return null;
  const from = env.EMAIL_FROM?.trim();
  if (!from || !isEmail(from)) throw new EmailConfigError('EMAIL_FROM must be set to a bare email address, e.g. noreply@example.com');
  return { source: 'env', provider, from };
}

function requireEnv(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new EmailConfigError(`${name} is not set (EMAIL_PROVIDER=${env.EMAIL_PROVIDER?.trim()})`);
  return value;
}

function envSmtp(env: Env): SmtpSettings {
  if (env.SMTP_URL) return { url: env.SMTP_URL };
  const host = requireEnv(env, 'SMTP_HOST');
  const port = env.SMTP_PORT ? Number(env.SMTP_PORT) : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new EmailConfigError('SMTP_PORT must be a port number');
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASSWORD;
  if (!user !== !pass) throw new EmailConfigError('Set SMTP_USER and SMTP_PASSWORD together, or neither');
  return { host, port, secure: env.SMTP_SECURE === 'true', auth: user && pass ? { user, pass } : undefined };
}

/**
 * The sender with its credentials resolved. Null when nothing is configured.
 * Throws EmailConfigError for unusable env, and whatever resolveSecret throws
 * for an org secret it can't resolve (it names the ref, never a value).
 */
export async function resolveEmailSettings(
  section: EmailSection | undefined,
  env: Env,
  resolveSecret: (ref: string) => Promise<string>,
): Promise<EmailSettings | null> {
  const sender = emailSender(section, env);
  if (!sender) return null;
  if (section) {
    if (section.provider === 'resend') {
      return { ...sender, provider: 'resend', apiKey: await resolveSecret(section.resend!.apiKeyRef) };
    }
    const { host, port, secure, username, passwordRef } = section.smtp!;
    const auth = username && passwordRef ? { user: username, pass: await resolveSecret(passwordRef) } : undefined;
    return { ...sender, provider: 'smtp', smtp: { host, port, secure, auth } };
  }
  return sender.provider === 'resend'
    ? { ...sender, provider: 'resend', apiKey: requireEnv(env, 'AUTH_RESEND_KEY') }
    : { ...sender, provider: 'smtp', smtp: envSmtp(env) };
}

// Only the email section: an invalid section elsewhere (or this one) must not
// reach sign-in, which reads its own sections.
async function storedEmailSection(orgId: string): Promise<EmailSection | undefined> {
  // Imported lazily so this module doesn't open a pool at import.
  const { getOrgSection } = await import('@/lib/org-config/current');
  return getOrgSection(orgId, 'email');
}

/**
 * Server-only: the current sender, credentials resolved. Throws
 * EmailNotConfiguredError when there is none (always, for an org other than
 * the deployment's with no email section); an invalid stored email section
 * throws its OrgConfigError rather than falling back to the deployment's
 * sender, so a broken override is visible instead of silently bypassed.
 */
export async function getEmailSettings(orgId: string): Promise<EmailSettings> {
  const { resolveSecretRef } = await import('@/lib/org-config/secrets');
  const settings = await resolveEmailSettings(await storedEmailSection(orgId), emailEnvFor(orgId), (ref) => resolveSecretRef(ref, orgId));
  if (!settings) throw new EmailNotConfiguredError(usesDeploymentSettings(orgId));
  return settings;
}

export type EmailStatus = { configured: true; sender: EmailSender } | { configured: false; error: string | null };

/**
 * Server-only: whether email can be sent, for features to hide themselves and
 * for the admin check. Never throws; doesn't resolve credentials.
 */
export async function getEmailStatus(orgId: string): Promise<EmailStatus> {
  try {
    const sender = emailSender(await storedEmailSection(orgId), emailEnvFor(orgId));
    return sender ? { configured: true, sender } : { configured: false, error: null };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.warn(`[email] sender unavailable: ${error}`);
    return { configured: false, error };
  }
}
