import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { invalidateSlackCredentialsCache } from '@/lib/slack/credentials';

/**
 * The Slack webhooks: /api/slack/webhook/<orgId> verifies with that org's own
 * signing secret and hands the reply to that org; /api/slack/webhook is the
 * deployment's org's. The credential resolver is the real one; the org config
 * and secrets store are stubbed, and so are the event claims, with what
 * src/lib/slack/event-claims.db.test.ts shows the table does.
 */

const SLACK_ORG = '00000000-0000-0000-0000-0000000000c3';
const NO_SLACK_ORG = '00000000-0000-0000-0000-0000000000b2';

const getOrgSection = vi.hoisted(() =>
  vi.fn(async (org: string, name: string) =>
    name === 'integrations' && org === '00000000-0000-0000-0000-0000000000c3'
      ? { slack: { enabled: true, botTokenRef: 'secret:SLACK_BOT', signingSecretRef: 'secret:SLACK_SIGNING' } }
      : undefined,
  ),
);
vi.mock('@/lib/org-config/current', () => ({ getOrgSection }));
/** The organizations table: the org ids that exist. Each lookup is counted. */
const orgLookups = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/lib/db', async () => {
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const existing = ['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000c3'];
  const select = () => ({
    from: () => ({
      where: (cond: import('drizzle-orm').SQL) => ({
        limit: async () => {
          orgLookups.count++;
          const [id] = new PgDialect().sqlToQuery(cond).params;
          return existing.includes(id as string) ? [{ id }] : [];
        },
      }),
    }),
  });
  return { db: { select } };
});
vi.mock('@/lib/org-config/secrets', () => ({
  OrgSecretError: class extends Error {},
  resolveSecretRef: async (ref: string) => (ref === 'secret:SLACK_BOT' ? 'xoxb-c3' : 'org-signing'),
}));
const handleReply = vi.fn(async (_event: object, _orgId: string, _teamId: string) => {});
vi.mock('@/lib/slack/handle-reply', () => ({ handleReply }));
/** The slack_event_claims rows ("org:event"), and the org scope each claim ran in. */
const claims = vi.hoisted(() => ({ rows: new Set<string>(), scopes: [] as unknown[], fail: false }));
vi.mock('@/lib/slack/event-claims', async () => {
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    claimSlackEvent: async (orgId: string, eventId: string) => {
      claims.scopes.push(currentOrg());
      if (claims.fail) throw new Error('connection reset');
      const key = `${orgId}:${eventId}`;
      if (claims.rows.has(key)) return false;
      claims.rows.add(key);
      return true;
    },
  };
});

const perOrg = await import('./[orgId]/route');
const deployment = await import('./route');

const REPLY = { type: 'event_callback', team_id: 'T_ORG', event_id: 'Ev01', event: { type: 'message', user: 'U1', text: 'why?', channel: 'C1', thread_ts: '1.0', ts: '2.0' } };

function signed(secret: string, payload: object, ts: number | string = Math.floor(Date.now() / 1000), headers: Record<string, string> = {}) {
  const body = JSON.stringify(payload);
  const signature = 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  return new NextRequest('http://localhost/api/slack/webhook', {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': signature, ...headers },
    body,
  });
}
function unsigned(payload: object) {
  return new NextRequest('http://localhost/api/slack/webhook', { method: 'POST', body: JSON.stringify(payload) });
}
const toOrg = (orgId: string, request: NextRequest) => perOrg.POST(request, { params: Promise.resolve({ orgId }) });

beforeEach(() => {
  invalidateSlackCredentialsCache();
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-deployment');
  vi.stubEnv('SLACK_SIGNING_SECRET', 'deployment-signing');
  handleReply.mockClear();
  getOrgSection.mockClear();
  orgLookups.count = 0;
  claims.rows.clear();
  claims.scopes = [];
  claims.fail = false;
});

/** Status and body, which must not tell an org that doesn't exist or has no Slack from a bad signature. */
const answer = async (res: Response) => ({ status: res.status, body: await res.json() });
const REFUSED = { status: 401, body: { error: 'Invalid signature' } };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Slack body cap', () => {
  it.each([SLACK_ORG, SINGLE_ORG_ID])('cancels oversized bodies before credentials or HMAC for %s', async (orgId) => {
    let cancelled = false;
    const request = new NextRequest('http://localhost/api/slack/webhook', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)), 'x-slack-signature': 'v0=bad', 'content-length': '1' },
      body: new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(600_000)), cancel: () => { cancelled = true; } }),
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1]);
    const whole = vi.spyOn(request, 'text').mockRejectedValue(new Error('whole body read'));
    const response = orgId === SINGLE_ORG_ID ? await deployment.POST(request) : await toOrg(orgId, request);
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(whole).not.toHaveBeenCalled();
    expect(orgLookups.count).toBe(0);
    expect(getOrgSection).not.toHaveBeenCalled();
    expect(handleReply).not.toHaveBeenCalled();
  });
});

describe('POST /api/slack/webhook/[orgId]', () => {
  it.each([undefined, '', 42])('drops a reply without a valid receiving team (%s)', async (team_id) => {
    const res = await toOrg(SLACK_ORG, signed('org-signing', { ...REPLY, team_id }));
    expect(res.status).toBe(200);
    expect(handleReply).not.toHaveBeenCalled();
    expect(claims.scopes).toEqual([]);
  });

  it('drops a Slack Connect sender from another team before claiming the event', async () => {
    const res = await toOrg(SLACK_ORG, signed('org-signing', { ...REPLY, event: { ...REPLY.event, user_team: 'T_OTHER' } }));
    expect(res.status).toBe(200);
    expect(handleReply).not.toHaveBeenCalled();
    expect(claims.scopes).toEqual([]);
  });

  it('accepts an explicit matching sender team', async () => {
    const event = { ...REPLY.event, user_team: 'T_ORG' };
    await toOrg(SLACK_ORG, signed('org-signing', { ...REPLY, event }));
    expect(handleReply).toHaveBeenCalledExactlyOnceWith(event, SLACK_ORG, 'T_ORG');
  });
  it("hands a reply signed with the org's secret to that org", async () => {
    const res = await toOrg(SLACK_ORG, signed('org-signing', REPLY));
    expect(res.status).toBe(200);
    expect(handleReply).toHaveBeenCalledExactlyOnceWith(REPLY.event, SLACK_ORG, 'T_ORG');
  });

  it("answers Slack's URL verification once signed with the org's secret", async () => {
    const res = await toOrg(SLACK_ORG, signed('org-signing', { type: 'url_verification', challenge: 'abc' }));
    expect(await res.json()).toEqual({ challenge: 'abc' });
  });

  it("refuses a request signed with another org's (the deployment's) secret", async () => {
    const res = await toOrg(SLACK_ORG, signed('deployment-signing', REPLY));
    expect(await answer(res)).toEqual(REFUSED);
    expect(handleReply).not.toHaveBeenCalled();
  });

  // A 404 here told a caller which org ids exist.
  it("refuses an org without Slack like a bad signature, even signed with the deployment's secret", async () => {
    const res = await toOrg(NO_SLACK_ORG, signed('deployment-signing', REPLY));
    expect(await answer(res)).toEqual(REFUSED);
    expect(handleReply).not.toHaveBeenCalled();
  });

  it('refuses an org id that is not one like a bad signature, without a lookup', async () => {
    const res = await toOrg('not-an-org', signed('org-signing', REPLY));
    expect(await answer(res)).toEqual(REFUSED);
    expect(orgLookups.count).toBe(0);
    expect(handleReply).not.toHaveBeenCalled();
  });

  it('gives an org that exists, one that does not, and one without Slack the same answer to a bad signature', async () => {
    for (const org of [SLACK_ORG, NO_SLACK_ORG, '00000000-0000-4000-8000-0000000000ff']) {
      expect(await answer(await toOrg(org, signed('forged', REPLY)))).toEqual(REFUSED);
    }
  });

  // Slack retries an event whose answer was slow or failed, and a
  // captured signed request can be sent again within the replay window.
  it('starts one run for an event Slack delivers again, and acknowledges the retry', async () => {
    expect((await toOrg(SLACK_ORG, signed('org-signing', REPLY))).status).toBe(200);
    const retry = await toOrg(SLACK_ORG, signed('org-signing', REPLY, undefined, { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' }));
    expect(await answer(retry)).toEqual({ status: 200, body: { ok: true } });
    expect(handleReply).toHaveBeenCalledOnce();
  });

  it('starts one run for a replay of the same signed request', async () => {
    // The same bytes, timestamp and signature.
    const ts = Math.floor(Date.now() / 1000);
    const [first, replay] = [signed('org-signing', REPLY, ts), signed('org-signing', REPLY, ts)];
    expect((await toOrg(SLACK_ORG, first)).status).toBe(200);
    expect((await toOrg(SLACK_ORG, replay)).status).toBe(200);
    expect(handleReply).toHaveBeenCalledOnce();
  });

  it('claims the event in the org it was sent to, and runs another event', async () => {
    await toOrg(SLACK_ORG, signed('org-signing', REPLY));
    await toOrg(SLACK_ORG, signed('org-signing', { ...REPLY, event_id: 'Ev02' }));
    expect(handleReply).toHaveBeenCalledTimes(2);
    expect(claims.scopes).toEqual([{ orgId: SLACK_ORG }, { orgId: SLACK_ORG }]);
  });

  it("answers 500 and starts no run when the claim can't be written, so Slack's retry runs it", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    claims.fail = true;
    expect((await toOrg(SLACK_ORG, signed('org-signing', REPLY))).status).toBe(500);
    expect(handleReply).not.toHaveBeenCalled();
    claims.fail = false;
    expect((await toOrg(SLACK_ORG, signed('org-signing', REPLY, undefined, { 'x-slack-retry-num': '1' }))).status).toBe(200);
    expect(handleReply).toHaveBeenCalledOnce();
  });

  it('refuses a reply without an event_id, which could not be told from its repeats', async () => {
    const { event_id: _, ...noId } = REPLY;
    const res = await toOrg(SLACK_ORG, signed('org-signing', noId));
    expect(res.status).toBe(400);
    expect(handleReply).not.toHaveBeenCalled();
  });

  it('claims only the events that start a run', async () => {
    await toOrg(SLACK_ORG, signed('org-signing', { type: 'url_verification', challenge: 'abc' }));
    await toOrg(SLACK_ORG, signed('org-signing', { ...REPLY, event: { ...REPLY.event, bot_id: 'B1' } }));
    expect(claims.scopes).toEqual([]);
  });

  it('refuses a request without a timestamp before reading anything', async () => {
    const res = await toOrg(SLACK_ORG, unsigned(REPLY));
    expect(res.status).toBe(400);
    expect(orgLookups.count).toBe(0);
    expect(getOrgSection).not.toHaveBeenCalled();
    expect(handleReply).not.toHaveBeenCalled();
  });

  it('refuses a request with a timestamp but no signature before reading anything', async () => {
    const request = new NextRequest('http://localhost/api/slack/webhook', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)) },
      body: JSON.stringify(REPLY),
    });
    const res = await toOrg(SLACK_ORG, request);
    expect(res.status).toBe(400);
    expect(orgLookups.count).toBe(0);
    expect(getOrgSection).not.toHaveBeenCalled();
    expect(handleReply).not.toHaveBeenCalled();
  });

  it('refuses a non-numeric timestamp, which no replay window could bound', async () => {
    const res = await toOrg(SLACK_ORG, signed('org-signing', REPLY, 'soon'));
    expect(res.status).toBe(400);
    expect(orgLookups.count).toBe(0);
    expect(handleReply).not.toHaveBeenCalled();
  });

  it("refuses an id that names no org like a bad signature, without reading or caching any org's config", async () => {
    const res = await toOrg('00000000-0000-4000-8000-0000000000ff', signed('org-signing', REPLY));
    expect(await answer(res)).toEqual(REFUSED);
    expect(orgLookups.count).toBe(1);
    expect(getOrgSection).not.toHaveBeenCalled();
  });

  it('refuses a replayed request older than five minutes', async () => {
    const res = await toOrg(SLACK_ORG, signed('org-signing', REPLY, Math.floor(Date.now() / 1000) - 301));
    expect(res.status).toBe(400);
    expect(orgLookups.count).toBe(0);
    expect(handleReply).not.toHaveBeenCalled();
  });
});

describe('POST /api/slack/webhook', () => {
  it("hands a reply signed with the env's secret to the deployment's org", async () => {
    const res = await deployment.POST(signed('deployment-signing', REPLY));
    expect(res.status).toBe(200);
    expect(handleReply).toHaveBeenCalledExactlyOnceWith(REPLY.event, SINGLE_ORG_ID, 'T_ORG');
  });

  it("refuses a request signed with another org's secret", async () => {
    const res = await deployment.POST(signed('org-signing', REPLY));
    expect(res.status).toBe(401);
    expect(handleReply).not.toHaveBeenCalled();
  });

  it("runs an event id another org's app already claimed: each org's app sees its own copy", async () => {
    await toOrg(SLACK_ORG, signed('org-signing', REPLY));
    await deployment.POST(signed('deployment-signing', REPLY));
    expect(handleReply.mock.calls.map(([, org]) => org)).toEqual([SLACK_ORG, SINGLE_ORG_ID]);
  });
});
