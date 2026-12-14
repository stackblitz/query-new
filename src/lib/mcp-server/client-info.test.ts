import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clientIpFrom } from './client-info';

const headers = (h: Record<string, string>) => (k: string) => h[k.toLowerCase()] ?? null;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('clientIpFrom', () => {
  beforeEach(() => {
    vi.stubEnv('TRUST_CLIENT_IP_HEADERS', 'true');
  });

  it('prefers x-real-ip, which nginx overwrites and a caller cannot forge', () => {
    expect(
      clientIpFrom(headers({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' })),
    ).toBe('203.0.113.7');
  });

  // The whole point: nginx appends the peer, so a caller who sends their own
  // X-Forwarded-For only prepends noise. Reading the left end would log the
  // attacker's chosen value and be believed during an incident.
  it('takes the entry nginx appended, not the one the caller sent', () => {
    expect(clientIpFrom(headers({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }))).toBe('203.0.113.7');
  });

  it('handles a single-entry chain', () => {
    expect(clientIpFrom(headers({ 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
  });

  it('tolerates whitespace and empty entries', () => {
    expect(clientIpFrom(headers({ 'x-forwarded-for': ' 1.2.3.4 , , 203.0.113.7 ' }))).toBe(
      '203.0.113.7',
    );
  });

  it('returns null when the edge sent nothing', () => {
    expect(clientIpFrom(headers({}))).toBeNull();
  });

  // A forged chain shorter than the configured hop count must not fall off the
  // left end into an attacker-supplied value.
  it('clamps to the first entry rather than indexing past it', () => {
    expect(clientIpFrom(headers({ 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
  });
});

// With nothing in front to overwrite them, a caller picks both headers, so a
// fresh value per request would get a fresh per-IP budget each time.
describe('clientIpFrom without TRUST_CLIENT_IP_HEADERS', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it.each([undefined, '', 'false', '1', 'TRUE'])('reads neither header when it is %j', (value) => {
    vi.stubEnv('TRUST_CLIENT_IP_HEADERS', value);
    expect(clientIpFrom(headers({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }))).toBeNull();
    expect(clientIpFrom(headers({ 'x-forwarded-for': '203.0.113.9' }))).toBeNull();
  });

  // Next never sets X-Real-IP, so one arriving means an undeclared proxy (or a
  // forger): say so once, not on every request.
  it('warns once when an X-Real-IP is ignored, and not for X-Forwarded-For alone', async () => {
    vi.resetModules();
    const fresh = (await import('./client-info')).clientIpFrom;
    vi.stubEnv('TRUST_CLIENT_IP_HEADERS', '');
    fresh(headers({ 'x-forwarded-for': '203.0.113.9' }));
    expect(console.warn).not.toHaveBeenCalled();
    fresh(headers({ 'x-real-ip': '203.0.113.7' }));
    fresh(headers({ 'x-real-ip': '203.0.113.8' }));
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0][0]).toContain('TRUST_CLIENT_IP_HEADERS');
  });
});
