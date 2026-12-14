import net, { createServer, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';
import type { HostGuard } from '@/lib/net/host-policy';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import { sendWithSmtp } from './transports';

/**
 * An SMTP host from org config, through real nodemailer. The host
 * is resolved and checked before nodemailer opens anything, and nodemailer
 * connects to the checked address, not to its own lookup of the name.
 */

const TENANT = '00000000-0000-0000-0000-0000000000b2';
const email = { from: { name: 'Acme', address: 'mail@acme.com' }, to: 'user@acme.com', subject: 'Hi', text: 'Hi', html: '<p>Hi</p>' };

let server: Server | undefined;
const sockets = new Set<Socket>();
let accepted = 0;

beforeEach(() => {
  vi.stubEnv('MULTI_TENANT', 'true');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  accepted = 0;
  const closing = server;
  server = undefined;
  if (closing) await new Promise<void>((resolve, reject) => closing.close((err) => (err ? reject(err) : resolve())));
});

/** A minimal SMTP server on 127.0.0.1 that accepts any message; returns its port. */
async function smtpServer(): Promise<number> {
  server = createServer((socket) => {
    accepted++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 test ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\r\n'); i >= 0; i = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued as <m1>\r\n');
          }
        } else if (/^EHLO/i.test(line)) socket.write('250 test\r\n');
        else if (/^DATA/i.test(line)) {
          inData = true;
          socket.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server!.address() as { port: number }).port;
}

const smtp = (host: string, port: number) => ({ host, port, secure: false });

describe('sendWithSmtp host policy', () => {
  it('refuses a host that resolves to loopback, even for the deployment org: the server sees no connection', async () => {
    const port = await smtpServer();
    answerDns({ 'smtp.acme.dev': '127.0.0.1' });
    await expect(sendWithSmtp(smtp('smtp.acme.dev', port), email, { policy: hostPolicyForOrg(SINGLE_ORG_ID) })).rejects.toThrow(
      /"smtp\.acme\.dev" resolves to a loopback, link-local, cloud metadata or other internal address/,
    );
    await expect(sendWithSmtp(smtp('127.0.0.1', port), email, { policy: hostPolicyForOrg(SINGLE_ORG_ID) })).rejects.toThrow(/"127\.0\.0\.1" is a loopback/);
    expect(accepted).toBe(0);
  });

  it("refuses a tenant's host that resolves to a private address, before any socket opens", async () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    answerDns({ 'smtp.acme.dev': '10.0.0.5' });
    await expect(sendWithSmtp(smtp('smtp.acme.dev', 587), email, { policy: hostPolicyForOrg(TENANT) })).rejects.toThrow(/"smtp\.acme\.dev" could not be reached/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('lets the deployment org reach a private address: the socket dials the checked one', async () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      process.nextTick(() => this.destroy(Object.assign(new Error('connect ECONNREFUSED (stub)'), { code: 'ECONNREFUSED' })));
      return this;
    } as never);
    answerDns({ 'smtp.acme.dev': '10.0.0.5' });
    await expect(sendWithSmtp(smtp('smtp.acme.dev', 587), email, { policy: hostPolicyForOrg(SINGLE_ORG_ID) })).rejects.toThrow(/ECONNREFUSED/);
    expect(connect).toHaveBeenCalled();
    // net.connect hands connect its normalized [options, listener].
    expect([connect.mock.calls[0][0]].flat()[0]).toMatchObject({ host: '10.0.0.5', port: 587 });
  });

  it('checks every address, and dials an IPv4 one when the host has both families', async () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      process.nextTick(() => this.destroy(Object.assign(new Error('connect ECONNREFUSED (stub)'), { code: 'ECONNREFUSED' })));
      return this;
    } as never);
    const policy = hostPolicyForOrg(SINGLE_ORG_ID);
    answerDns({ 'smtp.acme.dev': ['2001:db8::25', '203.0.113.25'], 'v6.acme.dev': ['2001:db8::26'], 'mixed.acme.dev': ['203.0.113.27', '169.254.169.254'] });
    await expect(sendWithSmtp(smtp('smtp.acme.dev', 587), email, { policy })).rejects.toThrow(/ECONNREFUSED/);
    await expect(sendWithSmtp(smtp('v6.acme.dev', 587), email, { policy })).rejects.toThrow(/ECONNREFUSED/);
    await expect(sendWithSmtp(smtp('mixed.acme.dev', 587), email, { policy })).rejects.toThrow(/cloud metadata/);
    expect(connect.mock.calls.map((call) => ([call[0]].flat()[0] as unknown as { host: string }).host)).toEqual(['203.0.113.25', '2001:db8::26']);
  });

  it("connects to the address the guard checked, not nodemailer's own lookup of the name", async () => {
    const port = await smtpServer();
    const asked: string[] = [];
    // A stand-in guard that passes smtp.acme.dev as 127.0.0.1 (the real one refuses loopback); the name itself doesn't resolve.
    const guard: HostGuard = {
      check: async () => {},
      lookup: () => (hostname, options, callback) => {
        asked.push(hostname);
        if (options.all) (callback as unknown as (error: null, all: { address: string; family: number }[]) => void)(null, [{ address: '127.0.0.1', family: 4 }]);
        else callback(null, '127.0.0.1', 4);
      },
    };
    expect(await sendWithSmtp(smtp('smtp.acme.dev.invalid', port), email, { policy: hostPolicyForOrg(SINGLE_ORG_ID), guard })).toMatch(/^</);
    expect(asked).toEqual(['smtp.acme.dev.invalid']);
    expect(accepted).toBe(1);
  });

  it("uses the deployment env's host as given (no policy passed)", async () => {
    const port = await smtpServer();
    expect(await sendWithSmtp(smtp('127.0.0.1', port), email)).toMatch(/^</);
    expect(accepted).toBe(1);
  });
});
