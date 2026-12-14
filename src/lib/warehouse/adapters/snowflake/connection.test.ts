import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import snowflake from 'snowflake-sdk';
import { pooledSnowflakeClient, type SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { connectionLoginSecrets, createConnection } from './connection';
import { queryErrorCode } from '../../query-errors';

/**
 * The options handed to snowflake-sdk. The SDK's own createConnection runs (it
 * validates options synchronously); only the network login is stubbed.
 */
function captureOptions(): () => snowflake.ConnectionOptions {
  const realCreate = snowflake.createConnection.bind(snowflake);
  const spy = vi.spyOn(snowflake, 'createConnection').mockImplementation((options) => {
    const connection = realCreate(options);
    vi.spyOn(connection, 'connect').mockImplementation((callback) => {
      callback?.(undefined as unknown as snowflake.SnowflakeError, connection);
      return connection;
    });
    return connection;
  });
  return () => spy.mock.calls[0][0]!;
}

const BASE = { account: 'acme-xy12345', username: 'SVC_ACME', token: 'pat', warehouse: 'WH', database: 'DB', schema: 'S' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createConnection', () => {
  it('passes the role to snowflake-sdk', async () => {
    const options = captureOptions();
    await createConnection({ ...BASE, role: 'ANALYST' });
    expect(options()).toMatchObject({ role: 'ANALYST', authenticator: 'PROGRAMMATIC_ACCESS_TOKEN', token: 'pat' });
  });

  it('without a role, sets none and the SDK accepts the options', async () => {
    const options = captureOptions();
    await expect(createConnection(BASE)).resolves.toBeDefined();
    expect(options().role).toBeUndefined();
  });

  it('logs in with a private key as SNOWFLAKE_JWT, and the SDK accepts the key', async () => {
    const options = captureOptions();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    await expect(createConnection({ ...BASE, token: undefined, privateKey: pem, role: 'ANALYST' })).resolves.toBeDefined();
    expect(options()).toMatchObject({ authenticator: 'SNOWFLAKE_JWT', privateKey: pem, role: 'ANALYST' });
    expect(options().token).toBeUndefined();
    expect(options().password).toBeUndefined();
  });

  it('takes extra SDK options, which never override the credentials', async () => {
    const options = captureOptions();
    await createConnection(BASE, { timeout: 30_000, account: 'other', token: 'other' } as Partial<snowflake.ConnectionOptions>);
    expect(options()).toMatchObject({ timeout: 30_000, account: 'acme-xy12345', token: 'pat' });
  });

  it('keeps the SDK error, with its code, as the cause of a failed login', async () => {
    const realCreate = snowflake.createConnection.bind(snowflake);
    const sdkError = Object.assign(new Error('Incorrect username or password was specified.'), { code: '390100' });
    vi.spyOn(snowflake, 'createConnection').mockImplementation((options) => {
      const connection = realCreate(options);
      vi.spyOn(connection, 'connect').mockImplementation((callback) => {
        callback?.(sdkError as unknown as snowflake.SnowflakeError, connection);
        return connection;
      });
      return connection;
    });
    const error = await createConnection(BASE).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Failed to connect to Snowflake: Incorrect username or password was specified.');
    expect((error as Error).cause).toBe(sdkError);
  });
});

// A pooled connection's client redacts the secret it logged in with, as a connected one does.
describe('connectionLoginSecrets', () => {
  it("is the secret a connection logged in with, and a pooled client's errors leave it out", async () => {
    captureOptions();
    const connection = await createConnection({ ...BASE, token: 'pat-ZZ_SECRET' });
    expect(connectionLoginSecrets(connection)).toEqual(['pat-ZZ_SECRET']);
    vi.spyOn(connection, 'execute').mockImplementation(((options: { sqlText: string; complete: (...args: unknown[]) => void }) => {
      queueMicrotask(() =>
        options.sqlText.startsWith('SHOW PARAMETERS')
          ? options.complete(undefined, {}, [{ value: '172800' }])
          : options.complete(Object.assign(new Error("invalid identifier 'pat-ZZ_SECRET'"), { sqlState: '42000' })),
      );
      return { cancel: () => {} };
    }) as never);
    const error = (await pooledSnowflakeClient(connection).runQuery('SELECT x FROM t', { maxRows: 1, timeoutMs: 10_000 }).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("Query execution failed: invalid identifier '[redacted]'");
    expect(queryErrorCode(error)).toBe('SQLSTATE 42000');
  });

  // list_tables and describe_table run these.
  it.each([
    ['listTables', (client: SnowflakeClient) => client.listTables()],
    ['describeTable', (client: SnowflakeClient) => client.describeTable({ sql: 'MARTS.T' })],
  ])("a pooled client's %s leaves it out of its errors, keeping the error code", async (_, call) => {
    captureOptions();
    const connection = await createConnection({ ...BASE, token: 'pat-ZZ_SECRET' });
    vi.spyOn(connection, 'execute').mockImplementation(((options: { sqlText: string; complete: (...args: unknown[]) => void }) => {
      queueMicrotask(() =>
        options.sqlText.startsWith('SHOW PARAMETERS')
          ? options.complete(undefined, {}, [{ value: '172800' }])
          : options.complete(Object.assign(new Error("invalid identifier 'pat-ZZ_SECRET'"), { sqlState: '42000', code: '000904' })),
      );
      return { cancel: () => {} };
    }) as never);
    const error = (await call(pooledSnowflakeClient(connection)!).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("'[redacted]'");
    expect(error.message).not.toContain('ZZ_SECRET');
    expect(error.stack).not.toContain('ZZ_SECRET');
    expect(queryErrorCode(error)).toBe('SQLSTATE 42000');
  });

  it('is none for a connection it did not open', () => {
    expect(connectionLoginSecrets({} as snowflake.Connection)).toEqual([]);
  });
});

describe('snowflake-sdk configuration', () => {
  it('keeps the fail-open OCSP check that snowflake-sdk 3.4 turns off by default', async () => {
    // Internal module: the OCSP mode is not exposed through the public API.
    const globalConfig = await import('snowflake-sdk/dist/lib/global_config');
    expect(globalConfig.getOcspMode()).toBe('FAIL_OPEN');
  });
});
