import dns from 'node:dns';
import net from 'node:net';

/**
 * Which hosts a connection an org admin configures may reach, so
 * "Test connection" and queries can't probe the network query.new runs in.
 *
 * - "internal" is refused for everyone: loopback, link-local (169.254.169.254,
 *   the cloud metadata address, included), unspecified, multicast, reserved,
 *   the cloud metadata endpoints outside link-local (METADATA_V4/V6, even
 *   inside a private range), names such as localhost and
 *   metadata.google.internal, socket paths, and the IPv6 forms that embed one
 *   of these IPv4 addresses.
 * - "private" (RFC 1918, CGNAT, unique-local IPv6, private-use names such as
 *   *.internal and single-label names) is refused unless the policy allows it:
 *   in a single-tenant install and for the deployment's own org
 *   (hostPolicyForOrg, src/lib/orgs/platform.ts). Tenants reaching private
 *   networks is future work.
 *
 * Enforced on the resolved addresses, every one of them, not on the name:
 * HostGuard.check before a driver is created, and HostGuard.lookup inside the
 * socket's own DNS lookup, so a name that resolves public when checked and
 * internal when connected (DNS rebinding) is refused at connect time too.
 */

export type HostRefusal = 'internal' | 'private';

export interface HostPolicy {
  /** Allow private ranges and private-use names. Internal addresses are refused regardless. */
  allowPrivate: boolean;
}

/** Hosted tenants: the default wherever no policy is passed, so a missing one fails closed. */
export const TENANT_HOST_POLICY: HostPolicy = Object.freeze({ allowPrivate: false });

export class HostRefusedError extends Error {
  constructor(
    readonly host: string,
    readonly refusal: HostRefusal,
    /** Whether the name itself was refused or an address it resolves to. */
    readonly by: 'name' | 'address',
  ) {
    // Never the resolved address: echoing it would let an admin map internal DNS.
    const what = by === 'name' ? `"${host}" is` : `"${host}" resolves to`;
    super(
      refusal === 'internal'
        ? `${what} a loopback, link-local, cloud metadata or other internal address. query.new never connects to these.`
        : `${what} a private network address (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fc00::/7, or a private-use name such as *.internal). This deployment doesn't connect to private networks: use a public endpoint.`,
    );
    this.name = 'HostRefusedError';
  }
}

// ---------------------------------------------------------------------------
// Addresses

const V4_RANGES: readonly [base: string, prefix: number, refusal: HostRefusal][] = [
  ['0.0.0.0', 8, 'internal'], // "this" network; 0.0.0.0 reaches the local host
  ['127.0.0.0', 8, 'internal'], // loopback
  ['169.254.0.0', 16, 'internal'], // link-local, cloud metadata
  ['224.0.0.0', 4, 'internal'], // multicast
  ['240.0.0.0', 4, 'internal'], // reserved, broadcast
  ['10.0.0.0', 8, 'private'], // RFC 1918
  ['100.64.0.0', 10, 'private'], // CGNAT
  ['172.16.0.0', 12, 'private'], // RFC 1918
  ['192.0.0.0', 24, 'private'], // IETF protocol assignments
  ['192.168.0.0', 16, 'private'], // RFC 1918
  ['198.18.0.0', 15, 'private'], // benchmarking, used as internal space
];

/**
 * Cloud metadata and platform endpoints that link-local doesn't cover; checked
 * ahead of the ranges, since most sit inside a private one and the deployment's
 * own org may reach private ranges. 169.254.0.0/16 covers the rest: AWS, GCP,
 * Azure, Oracle, DigitalOcean, OpenStack and IBM Cloud at 169.254.169.254,
 * Tencent Cloud's metadata.tencentyun.com, ECS and EKS credentials at 169.254.170.x.
 */
const METADATA_V4 = [
  '100.100.100.200', // Alibaba Cloud ECS metadata (in CGNAT 100.64.0.0/10)
  '168.63.129.16', // Azure WireServer: VM agent, DNS, DHCP (a public address)
  '192.0.0.192', // Oracle Cloud Classic / Cloud Machine metadata (in 192.0.0.0/24)
];

const METADATA_V6 = [
  'fd00:ec2::254', // AWS EC2 IMDS
  'fd00:ec2::23', // AWS EKS Pod Identity Agent (credentials)
  'fd20:ce::254', // GCP metadata server, IPv6-only instances
  'fd00:c1::a9fe:a9fe', // Oracle Cloud Infrastructure IMDS
  'fd00:a9fe:a9fe::1', // Akamai (Linode) metadata
];

const METADATA_V4_INTS = new Set(METADATA_V4.map((ip) => v4ToInt(ip.split('.').map(Number))));
const METADATA_V6_KEYS = new Set(METADATA_V6.map((ip) => v6Words(ip).join(':')));

const V4_TABLE = V4_RANGES.map(([base, prefix, refusal]) => ({
  base: v4ToInt(base.split('.').map(Number)),
  mask: prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0,
  refusal,
}));

function v4ToInt(octets: readonly number[]): number {
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function classifyV4Int(value: number): HostRefusal | null {
  if (METADATA_V4_INTS.has(value)) return 'internal';
  // Internal ranges come first in the table, so the stricter answer wins.
  return V4_TABLE.find((r) => ((value & r.mask) >>> 0) === r.base)?.refusal ?? null;
}

/** The 8 16-bit words of a valid IPv6 address (zone already stripped). */
function v6Words(ip: string): number[] {
  let text = ip;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::') as [string, string | undefined];
  const words = (part: string | undefined) => (part ? part.split(':').map((w) => parseInt(w, 16)) : []);
  const left = words(head);
  const right = words(tail);
  return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
}

function classifyV6(ip: string): HostRefusal | null {
  const w = v6Words(ip);
  if (METADATA_V6_KEYS.has(w.join(':'))) return 'internal';
  const zeroUpTo = (n: number) => w.slice(0, n).every((x) => x === 0);
  const embedded = (hi: number, lo: number) => classifyV4Int(((hi << 16) | lo) >>> 0);
  if (zeroUpTo(7) && (w[7] === 0 || w[7] === 1)) return 'internal'; // :: and ::1
  if (zeroUpTo(5) && w[5] === 0xffff) return embedded(w[6], w[7]); // IPv4-mapped ::ffff:a.b.c.d
  if (zeroUpTo(4) && w[4] === 0xffff && w[5] === 0) return embedded(w[6], w[7]); // IPv4-translated
  if (zeroUpTo(6)) return embedded(w[6], w[7]); // IPv4-compatible ::a.b.c.d (deprecated)
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return embedded(w[6], w[7]); // NAT64
  if (w[0] === 0x2002) return embedded(w[1], w[2]); // 6to4
  if (w[0] === 0x2001 && w[1] === 0) return 'internal'; // Teredo: tunnels to an embedded IPv4 address
  if (w[0] === 0x100 && w.slice(1, 4).every((x) => x === 0)) return 'internal'; // discard-only 100::/64
  if ((w[0] & 0xff00) === 0xff00) return 'internal'; // multicast ff00::/8
  if ((w[0] & 0xffc0) === 0xfe80) return 'internal'; // link-local fe80::/10
  if (w[0] === 0x64 && w[1] === 0xff9b && w[2] === 1) return 'private'; // local-use NAT64 64:ff9b:1::/48
  if ((w[0] & 0xffc0) === 0xfec0) return 'private'; // site-local fec0::/10 (deprecated)
  if ((w[0] & 0xfe00) === 0xfc00) return 'private'; // unique local fc00::/7
  return null;
}

/** How the policy treats an address; null when it is public. Anything that isn't an IP address is internal (fail closed). */
export function classifyAddress(ip: string): HostRefusal | null {
  const address = ip.replace(/%.*$/, '');
  switch (net.isIP(address)) {
    case 4:
      return classifyV4Int(v4ToInt(address.split('.').map(Number)));
    case 6:
      return classifyV6(address);
    default:
      return 'internal';
  }
}

const V4_PART = /^(?:0x[0-9a-f]*|[0-9]+)$/i;

/**
 * `host` as a dotted-quad IPv4 address when it is an IPv4 literal in any form
 * inet_aton and the WHATWG URL parser accept: 2130706433, 0x7f.1, 0177.0.0.1,
 * 127.1. 'invalid' for a host that ends in a number but isn't one (DNS would
 * fail on it, URL parsers refuse it); null for a name.
 */
export function parseIpv4Literal(host: string): string | 'invalid' | null {
  const parts = host.replace(/\.$/, '').split('.');
  if (!V4_PART.test(parts[parts.length - 1])) return null;
  if (parts.length > 4 || !parts.every((p) => V4_PART.test(p))) return 'invalid';
  const values: number[] = [];
  for (const part of parts) {
    const value = /^0x/i.test(part) ? (part.length === 2 ? 0 : parseInt(part.slice(2), 16)) : /^0[0-9]/.test(part) ? (/^0[0-7]+$/.test(part) ? parseInt(part, 8) : NaN) : Number(part);
    if (!Number.isFinite(value)) return 'invalid';
    values.push(value);
  }
  const last = values.pop()!;
  if (values.some((v) => v > 255) || last >= 256 ** (4 - values.length)) return 'invalid';
  const total = values.reduce((sum, v, i) => sum + v * 256 ** (3 - i), 0) + last;
  return [24, 16, 8, 0].map((shift) => Math.floor(total / 2 ** shift) % 256).join('.');
}

// ---------------------------------------------------------------------------
// Names

const INTERNAL_NAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.tencentyun.com',
  'api.metadata.cloud.ibm.com',
]);

const PRIVATE_SUFFIXES = ['.internal', '.local', '.localdomain', '.lan', '.home', '.home.arpa', '.intranet', '.corp', '.private'];

/**
 * How the policy treats `host` from its text alone, before any DNS: IP
 * literals (brackets, zones and every IPv4 form included) by address, names by
 * the lists above. Single-label names count as private: they resolve through
 * the server's search domains (in a cluster, its own services).
 */
export function classifyHostName(host: string): HostRefusal | null {
  const name = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (!name || /[/\\\s]/.test(name)) return 'internal'; // a socket path (pg reads a leading "/" as one), or not a host
  if (net.isIP(name.replace(/%.*$/, ''))) return classifyAddress(name);
  const v4 = parseIpv4Literal(name);
  if (v4 === 'invalid') return 'internal';
  if (v4) return classifyAddress(v4);
  if (name.includes(':')) return 'internal';
  const bare = name.replace(/\.$/, '');
  if (INTERNAL_NAMES.has(bare) || bare.endsWith('.localhost')) return 'internal';
  if (!bare.includes('.') || PRIVATE_SUFFIXES.some((s) => bare.endsWith(s))) return 'private';
  return null;
}

function refused(refusal: HostRefusal | null, policy: HostPolicy): refusal is HostRefusal {
  return refusal === 'internal' || (refusal === 'private' && !policy.allowPrivate);
}

/** Why `policy` refuses `host` by its text alone (no DNS), or null: for a clear error when settings are saved. */
export function hostNameRefusal(host: string, policy: HostPolicy): HostRefusedError | null {
  const refusal = classifyHostName(host);
  return refused(refusal, policy) ? new HostRefusedError(host, refusal, 'name') : null;
}

/** The address of the first refused entry in `addresses`, or null when all pass. */
function refusedAddress(addresses: readonly dns.LookupAddress[], policy: HostPolicy): HostRefusal | null {
  for (const { address } of addresses) {
    const refusal = classifyAddress(address);
    if (refused(refusal, policy)) return refusal;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The guard

/** Every address a name resolves to (dns.lookup with all: true), swappable in tests. */
export type ResolveHost = (hostname: string) => Promise<dns.LookupAddress[]>;

const systemResolve: ResolveHost = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

export interface HostGuard {
  /** Throws HostRefusedError for refusals; tenant DNS failures use the same message as refused resolutions, transient ones (EAI_AGAIN) pass through. */
  check(host: string, policy: HostPolicy): Promise<void>;
  /**
   * For a socket's `lookup` option: resolves, refuses as `check` does, and
   * hands the socket only checked addresses, so what was checked is what it
   * connects to. Sockets skip lookup for IP literals: `check` covers those.
   */
  lookup(policy: HostPolicy): net.LookupFunction;
}

export function createHostGuard(resolve: ResolveHost = systemResolve): HostGuard {
  function resolutionError(host: string, policy: HostPolicy, error: unknown): Error {
    // A transient failure (EAI_AGAIN, as getaddrinfo reports SERVFAIL) says nothing about the answer: keep its code so callers can say "try again".
    if (policy.allowPrivate || (error as { code?: unknown } | null)?.code === 'EAI_AGAIN') return error as Error;
    console.warn('[host-policy] Host resolution refused', host, error);
    // No DNS code or cause: callers must not distinguish missing names from private answers.
    const safe = new HostRefusedError(host, 'internal', 'address');
    safe.message = `"${host}" could not be reached. Check the host and use a public endpoint.`;
    return safe;
  }

  async function checkedAddresses(host: string, policy: HostPolicy): Promise<dns.LookupAddress[]> {
    try {
      const addresses = await resolve(host);
      const refusal = refusedAddress(addresses, policy);
      if (refusal) throw new HostRefusedError(host, refusal, 'address');
      return addresses;
    } catch (error) {
      throw resolutionError(host, policy, error);
    }
  }

  return {
    async check(host, policy) {
      const byName = hostNameRefusal(host, policy);
      if (byName) throw byName;
      const name = host.trim().replace(/^\[(.*)\]$/, '$1');
      if (net.isIP(name.replace(/%.*$/, '')) || parseIpv4Literal(name)) return;
      await checkedAddresses(name, policy);
    },
    lookup(policy) {
      return (hostname, options, callback) => {
        const fail = (error: Error) => callback(error as NodeJS.ErrnoException, '', 0);
        const byName = hostNameRefusal(hostname, policy);
        if (byName) return fail(byName);
        checkedAddresses(hostname, policy).then(
          (all) => {
            const addresses = options.family === 4 || options.family === 6 ? all.filter((a) => a.family === options.family) : all;
            // Node asks for every address when it races IPv4 and IPv6 (autoSelectFamily).
            if (options.all) return (callback as unknown as (error: null, addresses: dns.LookupAddress[]) => void)(null, addresses);
            const [first] = addresses;
            if (!first) return fail(resolutionError(hostname, policy, Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' })));
            callback(null, first.address, first.family);
          },
          (error: Error) => fail(error),
        );
      };
    },
  };
}

export const hostGuard: HostGuard = createHostGuard();

/**
 * A net.Socket whose connect(port, host) resolves through `lookup`, for
 * drivers that open their own socket from a factory (pg's `stream`).
 */
export function guardedSocket(lookup: net.LookupFunction): net.Socket {
  const socket = new net.Socket();
  const connect = socket.connect.bind(socket) as (options: net.TcpSocketConnectOpts, listener?: () => void) => net.Socket;
  socket.connect = ((port: number | net.TcpSocketConnectOpts, host?: string | (() => void), listener?: () => void) => {
    if (typeof port === 'object') return connect({ ...port, lookup }, typeof host === 'function' ? host : listener);
    return connect({ port, host: typeof host === 'string' ? host : undefined, lookup }, typeof host === 'function' ? host : listener);
  }) as net.Socket['connect'];
  return socket;
}
