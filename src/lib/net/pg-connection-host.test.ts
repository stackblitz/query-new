import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { parse } from 'pg-connection-string';
import { TENANT_HOST_POLICY } from './host-policy';
import { AMBIENT_IDENTITY, startupSent } from './__fixtures__/pg-password-server';
import { STAND_IN_CERT, tlsOutcome } from './__fixtures__/pg-tls-server';
import { pgConfigFromUrl, pgConnectionTarget, pgHostToCheck } from './pg-connection-host';

/** What the installed pg makes of a config, minus the password (see the pgConfigFromUrl tests); functions by name only. */
function pgReads(config: pg.ClientConfig) {
  const params = connectionParameters(config) as unknown as Record<string, unknown>;
  const read = Object.fromEntries(
    ['host', 'port', 'user', 'database', 'ssl', 'sslnegotiation', 'application_name', 'options', 'client_encoding', 'replication', 'binary'].map((k) => [k, params[k]]),
  );
  return JSON.parse(JSON.stringify(read, (_k, v: unknown) => (typeof v === 'function' ? 'function' : v)));
}

/** pg.Client's ConnectionParameters: what it dials, before connecting. @types/pg doesn't declare it. */
function connectionParameters(config: pg.ClientConfig): pg.ClientConfig {
  return (new pg.Client(config) as unknown as { connectionParameters: pg.ClientConfig }).connectionParameters;
}

/**
 * What the installed pg throws while it builds a client from `config` and
 * starts TLS on it, or null. The socket is an in-memory stand-in that answers
 * pg's SSLRequest with 'S' (or connects, for direct negotiation), driven from
 * here, so a throw in pg's socket handlers, which nothing in pg catches and
 * which exits the process on a real socket, surfaces here instead.
 */
function pgThrowsStartingTls(config: pg.ClientConfig): unknown {
  const socket = Object.assign(new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() }), { setNoDelay() {}, setKeepAlive() {}, connect() {} });
  try {
    const client = new pg.Client({ ...config, stream: () => socket } as pg.ClientConfig);
    client.on('error', () => {});
    void client.connect().catch(() => {});
    socket.emit('connect');
    socket.emit('data', Buffer.from('S'));
    return null;
  } catch (error) {
    return error;
  } finally {
    socket.destroy();
  }
}

describe('pgConnectionTarget', () => {
  // Each is compared with pg's own parser: the host checked must be the host pg dials.
  it.each([
    'postgres://u:p@cur.acme.com:5432/db',
    'postgresql://u@[fd12::1]/db',
    'postgres://u@db.acme.com/db?host=10.0.0.5',
    'postgres://u@db.acme.com/db?host=/var/run/postgresql',
    'postgres://u@%2Fvar%2Frun%2Fpostgresql/db',
    'socket:/var/run/postgresql?db=cur',
    '/var/run/postgresql cur',
    'postgres://u:p w@cur.acme.com/db',
    'cur.acme.com',
    'postgres://u@db.acme.com/db?host=db.acme.com&host=169.254.169.254',
    'postgres://u@db.acme.com/db?host=&host=10.0.0.5',
    'postgres://u@db.acme.com/db?%68ost=10.0.0.5',
    'postgres://u@db.acme.com/db?host=%31%30.0.0.5',
    'postgres://u@db.acme.com/db?host=a.acme.com,10.0.0.5',
    'postgres://ro@/cur?host=cur.acme.com',
  ])('reads %s as pg does', (cs) => {
    expect(pgConnectionTarget(cs).host).toBe(parse(cs).host || null);
  });

  it('takes the last host, as pg does, and keeps a host list whole for the policy to check', () => {
    expect(pgConnectionTarget('postgres://u@db.acme.com/x?host=db.acme.com&host=169.254.169.254').host).toBe('169.254.169.254');
    expect(pgConnectionTarget('postgres://u@db.acme.com/x?host=&host=10.0.0.5').host).toBe('10.0.0.5');
    expect(pgConnectionTarget('postgres://u@db.acme.com/x?host=a.acme.com,10.0.0.5').host).toBe('a.acme.com,10.0.0.5');
  });

  it('reads ?host= when the URL itself names none', () => {
    expect(pgConnectionTarget('postgres://ro@/cur?host=cur.acme.com').host).toBe('cur.acme.com');
  });

  it('lists the TLS parameters pg reads as files, by the values pg keeps, without reading them', () => {
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(pgConnectionTarget('postgres://u@h/db?sslmode=verify-full&sslrootcert=/ca.pem&sslkey=/k').fileParams).toEqual(['sslkey', 'sslrootcert']);
      expect(pgConnectionTarget('postgres://u@h/db?sslrootcert=&sslrootcert=/no/such/file').fileParams).toEqual(['sslrootcert']);
      expect(pgConnectionTarget('postgres://u@h/db?%73slcert=/no/such/file').fileParams).toEqual(['sslcert']);
      expect(pgConnectionTarget('postgres://u@h/db?sslrootcert=/no/such/file&sslrootcert=').fileParams).toEqual([]);
      expect(pgConnectionTarget('postgres://u@h/db?sslmode=require').fileParams).toEqual([]);
      expect(read).not.toHaveBeenCalled();
      expect(fs.readFileSync).toBe(read); // put back after each parse
    } finally {
      read.mockRestore();
    }
  });

  it('is null when no host is named, where pg would fall back to PGHOST or localhost', () => {
    expect(pgConnectionTarget('postgres://u:p@/db').host).toBeNull();
    expect(pgConnectionTarget('postgres:///db').host).toBeNull();
    expect(pgConnectionTarget('postgres://u@db.acme.com/db?host=').host).toBe('db.acme.com');
  });

  it('throws for a string that is not a URL', () => {
    expect(() => pgConnectionTarget('postgres://u@[::1/db')).toThrow('is not a postgres:// URL');
  });
});

describe('pgConfigFromUrl', () => {
  afterEach(() => vi.unstubAllEnvs());

  const rootcert = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pgca-')), 'ca.pem');
  fs.writeFileSync(rootcert, 'not a real CA');

  // pg with a plain connectionString is the reference: the same host, port, user, database and TLS, string ssl values included.
  const urls = [
    'postgres://u:p@cur.acme.com/cur',
    'postgres://u:p@cur.acme.com:6543/cur?application_name=cur&options=-c%20search_path%3Dbilling',
    ...['true', '1', '0', '', 'no-verify'].map((v) => `postgres://u:p@cur.acme.com/cur?ssl=${v}`),
    'postgres://u:p@cur.acme.com/cur?ssl=require&sslmode=require',
    ...['disable', 'prefer', 'require', 'verify-ca', 'verify-full', 'no-verify'].map((m) => `postgres://u:p@cur.acme.com/cur?sslmode=${m}`),
    ...['disable', 'prefer', 'require', 'verify-full'].map((m) => `postgres://u:p@cur.acme.com/cur?uselibpqcompat=true&sslmode=${m}`),
    `postgres://u:p@cur.acme.com/cur?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=${rootcert}`,
    'postgres://u:p@cur.acme.com/cur?ssl=no-verify&sslmode=disable',
    'postgres://u:p@cur.acme.com/cur?sslnegotiation=direct',
    'postgres://u:p@cur.acme.com/cur?sslnegotiation=direct&sslmode=require',
    'postgres://u@cur.acme.com/cur?host=db.acme.com&port=6000&user=v&password=q',
    'postgres://u@/cur?host=cur.acme.com',
    'postgres://cur.acme.com/cur?user=u',
  ];
  it.each(['', 'require', 'disable', 'no-verify'])('connects as pg does with the same connectionString, PGSSLMODE=%j', (sslmode) => {
    vi.stubEnv('PGSSLMODE', sslmode);
    for (const url of urls) {
      expect({ url, ...pgReads(pgConfigFromUrl(url)) }).toEqual({ url, ...pgReads({ connectionString: url }) });
    }
  });

  it('keeps the TLS of ?ssl=no-verify and ?ssl=true, which parseIntoClientConfig dropped', () => {
    vi.stubEnv('PGSSLMODE', '');
    expect(connectionParameters(pgConfigFromUrl('postgres://u@cur.acme.com/cur?ssl=no-verify')).ssl).toEqual({ rejectUnauthorized: false });
    expect(connectionParameters(pgConfigFromUrl('postgres://u@cur.acme.com/cur?ssl=true')).ssl).toBe(true);
  });

  it('starts TLS without pg throwing for every URL it accepts', () => {
    for (const url of urls) expect({ url, thrown: pgThrowsStartingTls(pgConfigFromUrl(url)) }).toEqual({ url, thrown: null });
  });

  // pg keeps these ssl strings as is and throws on them in a socket handler, crashing the process, with a plain connectionString too.
  it.each(['require', 'false', 'verify-full', 'disable', 'prefer', 'no-verify&sslnegotiation=direct&ssl=require'])(
    'refuses ssl=%s, on which pg would throw while starting TLS, at save and at connect',
    (value) => {
      const url = `postgres://u:p@cur.acme.com/cur?ssl=${value}`;
      expect(pgThrowsStartingTls({ connectionString: url })).toBeInstanceOf(TypeError);
      const message = /^sets ssl="\w[\w-]*", which pg can't use \(it would throw while starting TLS\)\. Use ssl=no-verify to encrypt without verifying the certificate, sslmode=verify-full to verify it \(in node-postgres, sslmode=require verifies it too\), or ssl=0 or sslmode=disable for no TLS\.$/;
      expect(() => pgConfigFromUrl(url)).toThrow(message);
      expect(() => pgHostToCheck(url, { allowPrivate: true })).toThrow(message);
      expect(() => pgHostToCheck(url, TENANT_HOST_POLICY)).toThrow(message);
    },
  );

  // Each form the ssl refusal names, against a stand-in with a self-signed certificate: TLS without verifying, TLS that verifies, or no TLS, as the hint says.
  const unverified = { asked: true, encrypted: true, error: 'stand-in refuses every sign-in' };
  const verified = { asked: true, encrypted: false, error: expect.stringMatching(/self[- ]signed certificate/) };
  const plaintext = { asked: false, encrypted: false, error: 'stand-in refuses every sign-in' };
  it.each([
    ['ssl=no-verify', unverified],
    ['sslmode=verify-full', verified],
    ['sslmode=require', verified],
    ['ssl=0', plaintext],
    ['sslmode=disable', plaintext],
    // parse reads '' as no TLS, and any sslmode replaces ssl.
    ['ssl=', plaintext],
    ['ssl=require&sslmode=require', verified],
  ])('accepts %s at save and at connect, and pg does what the ssl refusal says of it', async (query, outcome) => {
    vi.stubEnv('PGSSLMODE', '');
    expect(pgHostToCheck(`postgres://u:p@cur.acme.com/cur?${query}`, TENANT_HOST_POLICY)).toBe('cur.acme.com');
    expect(await tlsOutcome(pg.Client, (port) => pgConfigFromUrl(`postgres://u:p@127.0.0.1:${port}/cur?${query}`))).toEqual(outcome);
  });

  it('verifies the certificate for sslmode=verify-full and sslmode=require: given as the root, it is accepted', async () => {
    vi.stubEnv('PGSSLMODE', '');
    const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pgca-')), 'stand-in.pem');
    fs.writeFileSync(root, STAND_IN_CERT);
    for (const mode of ['verify-full', 'require']) {
      const outcome = await tlsOutcome(pg.Client, (port) => pgConfigFromUrl(`postgres://u:p@127.0.0.1:${port}/cur?sslmode=${mode}&sslrootcert=${root}`));
      expect({ mode, outcome }).toEqual({ mode, outcome: unverified });
    }
  });

  it.each([
    ['sslnegotiation=bogus', /^sets sslnegotiation="bogus", which pg refuses/],
    ['ssl=0&sslnegotiation=direct', /^sets sslnegotiation=direct with TLS turned off/],
    ['sslmode=disable&sslnegotiation=direct', /^sets sslnegotiation=direct with TLS turned off/],
    ['port=abc', /^sets port "abc", which is not a TCP port/],
    ['port=0', /^sets port "0"/],
    ['port=65536', /^sets port "65536"/],
  ])('refuses %s, which pg throws on, at save and at connect', (query, message) => {
    const url = `postgres://u:p@cur.acme.com/cur?${query}`;
    expect(() => pgConfigFromUrl(url)).toThrow(message);
    expect(() => pgHostToCheck(url, { allowPrivate: true })).toThrow(message);
  });

  // Every combination of the TLS parameters, plus odd ssl strings and ports: pgConfigFromUrl refuses it (as pgHostToCheck does, so save and connect agree) or pg takes its config without throwing.
  it('never hands pg a config it throws on, for any ssl, sslmode, uselibpqcompat, sslnegotiation or port', () => {
    vi.stubEnv('PGSSLMODE', '');
    let seed = 1624;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const odd = Array.from({ length: 60 }, () => Array.from({ length: 1 + Math.floor(random() * 10) }, () => 'atrue01-noverifyKEY%20 .'[Math.floor(random() * 25)]).join(''));
    const param = (key: string, values: (string | undefined)[]) => values.map((v) => (v === undefined ? '' : `&${key}=${v}`));
    const ssl = param('ssl', [undefined, 'true', '1', '0', '', 'false', 'require', 'no-verify', 'verify-full', 'TRUE', 'no-verify%20', 'key', 'no-verify&ssl=require', 'require&ssl=no-verify', ...odd]);
    const sslmode = param('sslmode', [undefined, '', 'disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full', 'no-verify', 'bogus']);
    const compat = param('uselibpqcompat', [undefined, 'true', 'false', '']);
    const negotiation = param('sslnegotiation', [undefined, '', 'postgres', 'direct', 'Direct']);
    const port = param('port', [undefined, '', '6543', 'abc', '0', '-1', '65536', '12abc', '%20']);
    const tried = { refused: 0, accepted: 0 };
    const started = new Set<string>();
    for (const s of ssl) for (const m of sslmode) for (const c of compat) for (const n of negotiation) {
      for (const p of s === '' && m === '' ? port : [port[0]]) {
        const url = `postgres://u:p@cur.acme.com/cur?a=${s}${m}${c}${n}${p}`.replace('?a=&', '?').replace('?a=', '');
        let config: pg.ClientConfig;
        try {
          config = pgConfigFromUrl(url);
        } catch (refusal) {
          expect(refusal).toBeInstanceOf(Error);
          expect(() => pgHostToCheck(url, { allowPrivate: true })).toThrow((refusal as Error).message);
          tried.refused++;
          continue;
        }
        expect({ url, host: pgHostToCheck(url, { allowPrivate: true }) }).toEqual({ url, host: 'cur.acme.com' });
        // Starting TLS depends only on these two, so each distinct pair is started once.
        const shape = JSON.stringify(pgReads({ ssl: config.ssl, sslnegotiation: config.sslnegotiation } as pg.ClientConfig));
        if (!started.has(shape)) {
          started.add(shape);
          expect({ url, thrown: pgThrowsStartingTls(config) }).toEqual({ url, thrown: null });
        }
        const dialled = connectionParameters(config).port;
        expect({ url, port: Number.isInteger(dialled) && dialled! >= 1 && dialled! <= 65535 }).toEqual({ url, port: true });
        tried.accepted++;
      }
    }
    expect(tried.refused).toBeGreaterThan(1000);
    expect(tried.accepted).toBeGreaterThan(1000);
  }, 30_000);

  it("dials the host pgHostToCheck returned, and keeps the URL's own password", () => {
    for (const url of urls) {
      const config = pgConfigFromUrl(url);
      expect(connectionParameters(config).host).toBe(pgHostToCheck(url, { allowPrivate: true }));
      expect(config).not.toHaveProperty('connectionString');
    }
    expect(pgConfigFromUrl('postgres://u:p%40ss@cur.acme.com/cur').password).toBe('p@ss');
    expect(pgConfigFromUrl('postgres://u@cur.acme.com/cur?password=q').password).toBe('q');
    expect(pgConfigFromUrl('postgres://u@cur.acme.com/cur').password).toBeTypeOf('function');
  });

  // pg would fill these from the server's PGUSER / PGDATABASE (or its OS user) and send them to the URL's host.
  it.each([
    ['postgres://cur.acme.com', 'user or database'],
    ['postgres://cur.acme.com/', 'user or database'],
    ['postgres://:p@cur.acme.com/cur', 'user'],
    ['postgres://cur.acme.com/cur?user=', 'user'],
    ['postgres://u@cur.acme.com', 'database'],
    ['postgres://u:p@cur.acme.com/', 'database'],
    ['postgres://u@cur.acme.com?database=cur', 'database'],
  ])('refuses %s, which names no %s, at save and at connect', (url, missing) => {
    const message = new RegExp(`^names no ${missing}, so pg would fill (it|them) from query\\.new's own server \\(PGUSER, PGDATABASE or its OS user\\)`);
    expect(() => pgConfigFromUrl(url)).toThrow(message);
    expect(() => pgHostToCheck(url, { allowPrivate: true })).toThrow(message);
    expect(() => pgHostToCheck(url, TENANT_HOST_POLICY)).toThrow(message);
  });

  it("passes the URL's own user and database, never the server's PGUSER / PGDATABASE", async () => {
    vi.stubEnv('PGUSER', AMBIENT_IDENTITY.PGUSER);
    vi.stubEnv('PGDATABASE', AMBIENT_IDENTITY.PGDATABASE);
    for (const url of urls) {
      const { user, database } = parse(url);
      expect({ url, ...(await startupSent(pg.Client, pgConfigFromUrl(url))) }).toEqual({ url, user, database });
    }
  });

  it('refuses a nested connectionString, which pg would parse again over the checked host and password', () => {
    const nested = 'postgres://u@cur.acme.com/cur?connectionString=postgres%3A%2F%2Fu%4010.0.0.5%2Fcur';
    expect(() => pgConfigFromUrl(nested)).toThrow(/^sets connectionString, which query\.new doesn't pass to pg/);
  });
});

describe('pgHostToCheck', () => {
  it('refuses a nested connectionString and every other parameter it would not pass to pg, for every org', () => {
    for (const policy of [TENANT_HOST_POLICY, { allowPrivate: true }]) {
      for (const [url, params] of [
        ['postgres://u@cur.acme.com/cur?connectionString=postgres%3A%2F%2Fu%4010.0.0.5%2Fcur', 'connectionString'],
        ['postgres://u@cur.acme.com/cur?%63onnectionString=postgres%3A%2F%2F10.0.0.5', 'connectionString'],
        ['postgres://u@cur.acme.com/cur?client_encoding=LATIN1&replication=database', 'client_encoding, replication'],
        ['postgres://u@cur.acme.com/cur?binary=true&statement_timeout=1&idleTimeoutMillis=1', 'binary, statement_timeout, idleTimeoutMillis'],
      ] as const) {
        expect(() => pgHostToCheck(url, policy)).toThrow(`sets ${params}, which query.new doesn't pass to pg.`);
      }
    }
  });

  it('accepts the parameters it passes and the TLS ones parse turns into ssl', () => {
    expect(pgHostToCheck('postgres://u:p@cur.acme.com:1/cur?host=db.acme.com&port=2&user=v&password=q&ssl=no-verify&sslmode=require&uselibpqcompat=true&sslnegotiation=direct&application_name=a&options=-c%20x%3D1', TENANT_HOST_POLICY)).toBe('db.acme.com');
  });

  it("refuses a tenant's TLS file parameters, and leaves them to the deployment org", () => {
    expect(() => pgHostToCheck('postgres://u@h/db?sslrootcert=&sslrootcert=/dev/zero', TENANT_HOST_POLICY)).toThrow(/^sets sslrootcert, which pg reads/);
    expect(pgHostToCheck('postgres://u@h/db?sslrootcert=/ca.pem', { allowPrivate: true })).toBe('h');
  });

  it('refuses a string naming no host, for every org', () => {
    expect(() => pgHostToCheck('postgres://u:p@/db', { allowPrivate: true })).toThrow(/^names no host/);
  });
});
