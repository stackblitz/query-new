import fs from 'node:fs';
import { createServer, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';

/** What the deployment's own credentials hold in these tests: neither may ever reach a tenant's host. */
export const AMBIENT_PASSWORDS = { PGPASSWORD: 'env-pgpassword-0451', pgpass: 'pgpass-file-0451' } as const;

export type AmbientCredential = 'PGPASSWORD' | '~/.pgpass';

/** The deployment's own PGUSER / PGDATABASE in these tests: neither may reach a tenant's host either. */
export const AMBIENT_IDENTITY = { PGUSER: 'env-pguser-0451', PGDATABASE: 'env-pgdatabase-0451' } as const;

/**
 * The user and database a pg client built from `config` names in its
 * StartupMessage while the app server has AMBIENT_IDENTITY in its env, read on
 * the wire by the same stand-in as passwordsSent.
 */
export async function startupSent(Client: typeof pg.Client, config: pg.ClientConfig): Promise<{ user?: string; database?: string }> {
  const saved = { PGUSER: process.env.PGUSER, PGDATABASE: process.env.PGDATABASE };
  Object.assign(process.env, AMBIENT_IDENTITY);
  try {
    const { startup } = await talkToStandIn(Client, config, () => {});
    return { user: startup.user, database: startup.database };
  } finally {
    restoreEnv(saved);
  }
}

/**
 * The passwords a pg client built from `config` sends, while the app server
 * has `ambient` set: PGPASSWORD in the env, or a ~/.pgpass (HOME pointed at a
 * temp dir) matching every host. pg reads the passfile only when PGPASSWORD is
 * unset, so each is its own case. The server is a local stand-in that asks for
 * a cleartext password (so the value is on the wire as is), records it, and
 * refuses the sign-in. `config`'s host and port are replaced by the stand-in's.
 * `Client` is passed in so suites that mock pg can hand over the real one.
 */
export async function passwordsSent(Client: typeof pg.Client, config: pg.ClientConfig, ambient: AmbientCredential): Promise<string[]> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pgpass-'));
  const saved = { PGPASSWORD: process.env.PGPASSWORD, PGPASSFILE: process.env.PGPASSFILE, HOME: process.env.HOME };
  try {
    const { passwords } = await talkToStandIn(Client, config, () => {
      delete process.env.PGPASSFILE;
      if (ambient === 'PGPASSWORD') {
        process.env.PGPASSWORD = AMBIENT_PASSWORDS.PGPASSWORD;
      } else {
        delete process.env.PGPASSWORD;
        fs.writeFileSync(path.join(home, '.pgpass'), `*:*:*:*:${AMBIENT_PASSWORDS.pgpass}\n`, { mode: 0o600 });
        process.env.HOME = home;
      }
    });
    return passwords;
  } finally {
    restoreEnv(saved);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Connects a client built from `config` (after `setup`, so pg reads the env it set) to the stand-in, and returns what it sent. */
async function talkToStandIn(Client: typeof pg.Client, config: pg.ClientConfig, setup: () => void): Promise<{ passwords: string[]; startup: Record<string, string> }> {
  const sent = { passwords: [] as string[], startup: {} as Record<string, string> };
  const server = createServer((socket) => answerWithCleartextAuth(socket, sent));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    setup();
    // The stand-in speaks no TLS, so none of it is negotiated.
    const client = new Client({ ...config, host: '127.0.0.1', port, ssl: false, sslnegotiation: undefined, stream: undefined, connectionTimeoutMillis: 5_000 } as pg.ClientConfig);
    client.on('error', () => {});
    await client.connect().then(
      () => client.end(),
      () => {},
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return sent;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function answerWithCleartextAuth(socket: Socket, sent: { passwords: string[]; startup: Record<string, string> }): void {
  let buffer = Buffer.alloc(0);
  let startedUp = false;
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!startedUp) {
      // StartupMessage: Int32 length (self-inclusive), then the protocol version and parameters.
      if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0)) return;
      // After the version: name\0value\0 pairs, then a final \0.
      const pairs = buffer.subarray(8, buffer.readInt32BE(0) - 1).toString('utf8').split('\0');
      for (let i = 0; i + 1 < pairs.length; i += 2) sent.startup[pairs[i]] = pairs[i + 1];
      buffer = buffer.subarray(buffer.readInt32BE(0));
      startedUp = true;
      // AuthenticationCleartextPassword.
      socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
    }
    // PasswordMessage: 'p', Int32 length, the password as a C string.
    if (buffer.length < 5 || buffer.length < 1 + buffer.readInt32BE(1)) return;
    if (buffer[0] === 0x70) sent.passwords.push(buffer.subarray(5, buffer.readInt32BE(1)).toString('utf8'));
    const fields = Buffer.from('SFATAL\0C28P01\0Mpassword authentication failed\0\0');
    const error = Buffer.alloc(5);
    error.write('E');
    error.writeInt32BE(4 + fields.length, 1);
    socket.end(Buffer.concat([error, fields]));
  });
}
