import { describe, expect, it } from 'vitest';
import { appUrlFor, inheritedEnv, migrateEnv, newTrustedHeader, serverEnv } from './server-env.js';

const settings = {
  port: 4317,
  databaseUrl: 'postgres://querynew:pw@127.0.0.1:5555/querynew',
  authSecret: 'a'.repeat(64),
  encryptionSecret: 'e'.repeat(64),
  trustedHeader: `X-Query-Desktop-${'0'.repeat(64)}`,
  ownerEmail: 'ada@example.com',
  pyodideCacheDir: '/data/pyodide-packages',
};

describe('appUrlFor', () => {
  it('is the loopback address, never the name localhost', () => {
    expect(appUrlFor(4317)).toBe('http://127.0.0.1:4317');
  });
});

describe('newTrustedHeader', () => {
  it('is a valid header name with 32 random bytes, new each time', () => {
    const a = newTrustedHeader();
    const b = newTrustedHeader();
    expect(a).toMatch(/^X-Query-Desktop-[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    // A header name is a token (RFC 9110): no separators.
    expect(new Headers({ [a]: 'x' }).get(a)).toBe('x');
  });
});

describe('inheritedEnv', () => {
  it("passes what the OS and the network need, and nothing that configures a server", () => {
    const env = inheritedEnv({
      PATH: '/usr/bin',
      HOME: '/home/ada',
      LC_ALL: 'C',
      HTTPS_PROXY: 'http://proxy:3128',
      DATABASE_URL: 'postgres://elsewhere',
      AUTH_SECRET: 'theirs',
      AUTH_TRUSTED_HEADER: 'X-Forwarded-Email',
      AUTH_DEV_LOGIN: 'true',
      ORG_CONFIG_PACK: 'acme',
      MULTI_TENANT: 'true',
      QN_MODE: 'desktop',
      ANTHROPIC_API_KEY: 'sk-ant-x',
      NODE_OPTIONS: '--require ./evil.js',
      UNSET: undefined,
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/ada', LC_ALL: 'C', HTTPS_PROXY: 'http://proxy:3128' });
  });
});

describe('migrateEnv', () => {
  it('holds the database and nothing of the server', () => {
    expect(migrateEnv('postgres://x', { PATH: '/bin', AUTH_SECRET: 's' })).toEqual({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', DATABASE_URL: 'postgres://x' });
    expect(() => migrateEnv('', {})).toThrow('databaseUrl');
  });
});

describe('serverEnv', () => {
  it('is the self-host contract, bound to the loopback, with the shell as the auth proxy', () => {
    expect(serverEnv(settings, { PATH: '/bin', DATABASE_URL: 'postgres://elsewhere', QN_MODE: 'desktop' })).toEqual({
      PATH: '/bin',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      HOSTNAME: '127.0.0.1',
      PORT: '4317',
      APP_URL: 'http://127.0.0.1:4317',
      AUTH_URL: 'http://127.0.0.1:4317',
      AUTH_TRUST_HOST: 'true',
      AUTH_SECRET: settings.authSecret,
      ENCRYPTION_SECRET: settings.encryptionSecret,
      DATABASE_URL: settings.databaseUrl,
      AUTH_TRUSTED_HEADER: settings.trustedHeader,
      BOOTSTRAP_ADMIN_EMAIL: 'ada@example.com',
      PYODIDE_PACKAGE_CACHE_DIR: '/data/pyodide-packages',
    });
  });

  // The desktop app is a server install: nothing may switch a feature off.
  it('sets no runtime mode, dev login or pool size of its own', () => {
    const env = serverEnv(settings, {});
    for (const name of ['QN_MODE', 'AUTH_DEV_LOGIN', 'DB_POOL_MAX', 'DB_LOCK_POOL_MAX', 'MULTI_TENANT', 'ORG_CONFIG_PACK']) expect(env).not.toHaveProperty(name);
  });

  it('refuses to start a server it could not sign in to, or anyone could', () => {
    expect(() => serverEnv({ ...settings, ownerEmail: '' }, {})).toThrow('ownerEmail');
    expect(() => serverEnv({ ...settings, authSecret: '' }, {})).toThrow('authSecret');
    // A well-known header name would let any program on the computer sign in.
    expect(() => serverEnv({ ...settings, trustedHeader: 'X-Forwarded-Email' }, {})).toThrow('trustedHeader');
    expect(() => serverEnv({ ...settings, trustedHeader: 'X-Query-Desktop-short' }, {})).toThrow('trustedHeader');
  });
});
