import type dns from 'node:dns';
import net from 'node:net';
import { createTransport } from 'nodemailer';
import { hostGuard as defaultHostGuard, type HostGuard, type HostPolicy } from '@/lib/net/host-policy';
import type { SmtpSettings } from './settings';

// The two ways out: Resend's HTTP API and SMTP. Each returns the provider's
// message id and throws on any failure.

export interface OutgoingEmail {
  from: { name: string; address: string };
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

// The admin check waits on these, so a dead server fails in seconds, not minutes.
const TIMEOUT_MS = 15_000;

const RESEND_URL = 'https://api.resend.com/emails';

/** "Name" <address>, with the characters that could break out of the quoted name dropped. */
export function formatMailbox({ name, address }: OutgoingEmail['from']): string {
  return `"${name.replace(/["\\\r\n]/g, '')}" <${address}>`;
}

export async function sendWithResend(apiKey: string, email: OutgoingEmail): Promise<string | null> {
  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: formatMailbox(email.from),
      to: [email.to],
      subject: email.subject,
      text: email.text,
      html: email.html,
      ...(email.replyTo ? { reply_to: email.replyTo } : {}),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as { id?: string; message?: string } | null;
  if (!res.ok) throw Object.assign(new Error(`Resend returned ${res.status}${body?.message ? `: ${body.message}` : ''}`), { status: res.status });
  return body?.id ?? null;
}

// The URL form of the rule below: a password without smtps:// requires STARTTLS.
// A URL that doesn't parse here is treated as carrying one.
function urlRequiresTls(url: string): boolean {
  const parsed = URL.parse(url);
  return !parsed || (parsed.protocol !== 'smtps:' && (parsed.username !== '' || parsed.password !== ''));
}

/**
 * The address to connect to for `host`, checked against `policy`,
 * and the name TLS verifies (SNI and the certificate). nodemailer resolves
 * names itself and takes no lookup, so it gets the checked address: what was
 * checked is what it connects to.
 */
async function pinnedSmtpHost(host: string, policy: HostPolicy, guard: HostGuard): Promise<{ host: string; servername?: string }> {
  // Every address, so every one is checked. nodemailer takes one; IPv4 first, as it chose before racing
  // both families, so a host with an AAAA record still works from a network without IPv6.
  const addresses = await new Promise<dns.LookupAddress[]>((resolve, reject) =>
    guard.lookup(policy)(host, { all: true }, (error, all) => (error ? reject(error) : resolve(all as unknown as dns.LookupAddress[]))),
  );
  const chosen = addresses.find((a) => a.family === 4) ?? addresses[0];
  if (!chosen) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  const { address } = chosen;
  // An IP literal has no server name (RFC 6066), as nodemailer itself decides.
  return net.isIP(host) ? { host: address } : { host: address, servername: host };
}

/**
 * `hosts` (the org's policy) when org config picked `smtp.host`; without it,
 * the deployment's env named the server (SMTP_HOST or SMTP_URL, the only
 * source of a URL) and it is used as given.
 */
export async function sendWithSmtp(
  smtp: SmtpSettings,
  email: OutgoingEmail,
  hosts?: { policy: HostPolicy; guard?: HostGuard },
): Promise<string | null> {
  const timeouts = { connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS };
  const target = 'url' in smtp || !hosts ? null : await pinnedSmtpHost(smtp.host, hosts.policy, hosts.guard ?? defaultHostGuard);
  const transport = createTransport(
    'url' in smtp
      ? { url: smtp.url, requireTLS: urlRequiresTls(smtp.url), ...timeouts }
      : {
          host: smtp.host,
          ...target,
          port: smtp.port,
          secure: smtp.secure,
          // A password never goes in clear: without implicit TLS, STARTTLS is required.
          requireTLS: !smtp.secure && smtp.auth !== undefined,
          auth: smtp.auth,
          ...timeouts,
        },
  );
  try {
    const info = await transport.sendMail({
      from: email.from,
      to: email.to,
      replyTo: email.replyTo,
      subject: email.subject,
      text: email.text,
      html: email.html,
    });
    return info.messageId ?? null;
  } finally {
    transport.close();
  }
}
