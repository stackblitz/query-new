import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMPERSONATION_MAX_AGE_SECONDS } from '@/lib/admin';
import { signImpersonationToken, signSupportToken, verifyImpersonationToken, verifySupportToken } from './impersonation-token';

const ADMIN = 'admin@example.com';
const TARGET = 'someone@example.com';
const ORG = '00000000-0000-0000-0000-0000000000a1';
const SID = 'sid-1';
const NOW = Date.UTC(2026, 0, 1);

function payloadOf(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf-8'));
}

function withPayload(token: string, payload: unknown) {
  const sig = token.split('.')[1];
  return `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
}

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('impersonation token', () => {
  it('roundtrips target, actor, start org, sign-in, start id and a max-age expiry', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, startId: 'start-1', sid: SID }, NOW);
    expect(verifyImpersonationToken(token, ADMIN, NOW)).toEqual({
      target: TARGET,
      actor: ADMIN,
      orgId: ORG,
      sid: SID,
      startId: 'start-1',
      exp: NOW / 1000 + IMPERSONATION_MAX_AGE_SECONDS,
    });
  });

  it('gives every start its own random start id when none is passed', () => {
    const ids = [1, 2, 3].map(() => verifyImpersonationToken(signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW), ADMIN, NOW)?.startId);
    expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it('rejects a tampered start id', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, startId: 'start-1', sid: SID }, NOW);
    expect(verifyImpersonationToken(withPayload(token, { ...payloadOf(token), startId: 'start-2' }), ADMIN, NOW)).toBeNull();
  });

  it('rejects a correctly signed token from before the start id, or with an empty one', () => {
    // As POST /api/admin/impersonate issued them: no startId, so its stop could not be
    // found by an open stream. Fails closed; the admin starts again.
    const key = createHmac('sha256', 'test-secret').update('query-new:admin-impersonate').digest();
    for (const extra of [{}, { startId: '' }, { startId: 42 }]) {
      const payload = Buffer.from(JSON.stringify({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID, exp: NOW / 1000 + 60, ...extra })).toString('base64url');
      const legacy = `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
      expect(verifyImpersonationToken(legacy, ADMIN, NOW)).toBeNull();
    }
  });

  it('rejects a tampered sign-in, and a correctly signed token from before it was bound, or with an empty one', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, startId: 'start-1', sid: SID }, NOW);
    expect(verifyImpersonationToken(withPayload(token, { ...payloadOf(token), sid: 'sid-2' }), ADMIN, NOW)).toBeNull();
    // As POST /api/admin/impersonate issued them: any later sign-in would honour it. Fails closed.
    const key = createHmac('sha256', 'test-secret').update('query-new:admin-impersonate').digest();
    for (const extra of [{}, { sid: '' }, { sid: 42 }]) {
      const payload = Buffer.from(JSON.stringify({ target: TARGET, actor: ADMIN, orgId: ORG, startId: 'start-1', exp: NOW / 1000 + 60, ...extra })).toString('base64url');
      const legacy = `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
      expect(verifyImpersonationToken(legacy, ADMIN, NOW)).toBeNull();
    }
  });

  it("keeps the target's case", () => {
    const token = signImpersonationToken({ target: 'Jane.Doe@example.com', actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    expect(verifyImpersonationToken(token, ADMIN, NOW)?.target).toBe('Jane.Doe@example.com');
  });

  it('compares the actor case-insensitively', () => {
    const token = signImpersonationToken({ target: TARGET, actor: 'Admin@Example.com', orgId: ORG, sid: SID }, NOW);
    expect(verifyImpersonationToken(token, 'ADMIN@example.com', NOW)?.target).toBe(TARGET);
  });

  it('rejects a tampered payload', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    const forged = withPayload(token, { ...payloadOf(token), target: 'ceo@example.com' });
    expect(verifyImpersonationToken(forged, ADMIN, NOW)).toBeNull();
  });

  it('rejects a tampered start org', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    const forged = withPayload(token, { ...payloadOf(token), orgId: '00000000-0000-0000-0000-0000000000b2' });
    expect(verifyImpersonationToken(forged, ADMIN, NOW)).toBeNull();
  });

  it('rejects a correctly signed token from before the start org was bound', () => {
    // As POST /api/admin/impersonate issued them: no orgId. Fails closed; the admin starts again.
    const key = createHmac('sha256', 'test-secret').update('query-new:admin-impersonate').digest();
    const payload = Buffer.from(JSON.stringify({ target: TARGET, actor: ADMIN, exp: NOW / 1000 + 60 })).toString('base64url');
    const legacy = `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
    expect(verifyImpersonationToken(legacy, ADMIN, NOW)).toBeNull();
  });

  it('rejects a tampered signature', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    const [payload, sig] = token.split('.');
    const flipped = Buffer.from(sig, 'base64url');
    flipped[0] ^= 1;
    expect(verifyImpersonationToken(`${payload}.${flipped.toString('base64url')}`, ADMIN, NOW)).toBeNull();
    expect(verifyImpersonationToken(`${payload}.`, ADMIN, NOW)).toBeNull();
  });

  it('rejects a token signed with a different secret', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    vi.stubEnv('AUTH_SECRET', 'other-secret');
    expect(verifyImpersonationToken(token, ADMIN, NOW)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    const expiry = NOW + IMPERSONATION_MAX_AGE_SECONDS * 1000;
    expect(verifyImpersonationToken(token, ADMIN, expiry - 1000)).not.toBeNull();
    expect(verifyImpersonationToken(token, ADMIN, expiry)).toBeNull();
  });

  it('rejects a token issued to another admin', () => {
    const token = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    expect(verifyImpersonationToken(token, 'other-admin@example.com', NOW)).toBeNull();
  });

  it('rejects plain emails, empty values and garbage', () => {
    for (const value of [TARGET, '', null, undefined, 'a.b.c', '.', 'not-base64!.x']) {
      expect(verifyImpersonationToken(value, ADMIN, NOW)).toBeNull();
    }
  });

  it('throws clearly when AUTH_SECRET is missing', () => {
    vi.stubEnv('AUTH_SECRET', '');
    expect(() => signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW)).toThrow(/AUTH_SECRET/);
    expect(() => verifyImpersonationToken('a.b', ADMIN, NOW)).toThrow(/AUTH_SECRET/);
  });
});

describe('support token', () => {
  const OTHER_ORG = '00000000-0000-4000-8000-0000000000b2';
  const exp = Math.floor(NOW / 1000) + 3600;
  const support = { sessionId: 's-1', target: TARGET, actor: 'Ops@Example.com', orgId: ORG, sid: SID, exp };

  it('roundtrips session, target, actor (lowercased), org, sign-in and expiry for its actor only', () => {
    const token = signSupportToken(support);
    expect(verifySupportToken(token, 'ops@example.com', NOW)).toEqual({ ...support, actor: 'ops@example.com' });
    expect(verifySupportToken(token, ADMIN, NOW)).toBeNull();
  });

  it('expires at exp', () => {
    const token = signSupportToken(support);
    expect(verifySupportToken(token, 'ops@example.com', exp * 1000 - 1)).not.toBeNull();
    expect(verifySupportToken(token, 'ops@example.com', exp * 1000)).toBeNull();
  });

  it("can't be rebound to another org, session, sign-in or target: the signature covers them", () => {
    const token = signSupportToken(support);
    const payload = payloadOf(token);
    for (const change of [{ orgId: OTHER_ORG }, { sessionId: 's-2' }, { sid: 'sid-2' }, { target: 'boss@acme.com' }, { exp: exp + 3600 }]) {
      expect(verifySupportToken(withPayload(token, { ...payload, ...change }), 'ops@example.com', NOW)).toBeNull();
    }
  });

  it('is never accepted as an impersonation token, nor the other way round (separate keys)', () => {
    const asSupport = signSupportToken({ ...support, actor: ADMIN });
    expect(verifyImpersonationToken(asSupport, ADMIN, NOW)).toBeNull();
    const asImpersonation = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID }, NOW);
    // Every support field, validly signed with the impersonation key: still refused.
    const impersonationKey = createHmac('sha256', 'test-secret').update('query-new:admin-impersonate').digest();
    const payload = Buffer.from(JSON.stringify({ ...payloadOf(asImpersonation), sessionId: 's-1' })).toString('base64url');
    const forged = `${payload}.${createHmac('sha256', impersonationKey).update(payload).digest('base64url')}`;
    expect(verifyImpersonationToken(forged, ADMIN, NOW)).not.toBeNull();
    expect(verifySupportToken(asImpersonation, ADMIN, NOW)).toBeNull();
    expect(verifySupportToken(forged, ADMIN, NOW)).toBeNull();
  });

  it('rejects garbage and a payload missing the session', () => {
    for (const value of [TARGET, '', null, undefined, 'a.b.c']) expect(verifySupportToken(value, ADMIN, NOW)).toBeNull();
    const key = createHmac('sha256', 'test-secret').update('query-new:platform-support').digest();
    const payload = Buffer.from(JSON.stringify({ target: TARGET, actor: ADMIN, orgId: ORG, sid: SID, exp })).toString('base64url');
    const noSession = `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
    expect(verifySupportToken(noSession, ADMIN, NOW)).toBeNull();
  });

  it('rejects a correctly signed token from before it was bound to the sign-in, or with an empty one', () => {
    // As POST /api/platform/orgs/[id]/support-session issued them: any later sign-in would honour it. Fails closed.
    const key = createHmac('sha256', 'test-secret').update('query-new:platform-support').digest();
    for (const extra of [{}, { sid: '' }, { sid: 42 }]) {
      const payload = Buffer.from(JSON.stringify({ sessionId: 's-1', target: TARGET, actor: ADMIN, orgId: ORG, exp, ...extra })).toString('base64url');
      const legacy = `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
      expect(verifySupportToken(legacy, ADMIN, NOW)).toBeNull();
    }
  });
});
