import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAppUrl } from '@/lib/app-url';
import { isSameOriginRequest } from './same-origin';

/** The cross-site check behind the proxy's 403. */

const appUrl = process.env.APP_URL;
beforeEach(() => {
  process.env.APP_URL = 'https://app.example.com';
});
afterEach(() => {
  if (appUrl === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = appUrl;
});

function check(headers: Record<string, string>, url = 'https://q.example/api/x') {
  return isSameOriginRequest(new Request(url, { method: 'POST', headers }));
}

describe('isSameOriginRequest', () => {
  it('trusts Sec-Fetch-Site over Origin when it is decisive', () => {
    expect(check({ 'sec-fetch-site': 'cross-site', origin: 'https://q.example', host: 'q.example' })).toBe(false);
    expect(check({ 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' })).toBe(true);
    expect(check({ 'sec-fetch-site': 'Cross-Site' })).toBe(false);
  });

  it('matches Origin against the host the request arrived on', () => {
    expect(check({ origin: 'https://q.example', host: 'q.example' })).toBe(true);
    expect(check({ origin: 'https://evil.q.example', host: 'q.example', 'sec-fetch-site': 'same-site' })).toBe(false);
  });

  it('prefers the first x-forwarded-host and x-forwarded-proto', () => {
    const headers = { host: 'pod.svc', 'x-forwarded-host': 'pr-1.q.example, pod.svc', 'x-forwarded-proto': 'https, http' };
    expect(check({ ...headers, origin: 'https://pr-1.q.example' })).toBe(true);
    expect(check({ ...headers, origin: 'https://pod.svc' })).toBe(false);
    expect(check({ ...headers, origin: 'http://pr-1.q.example' })).toBe(false);
  });

  it('takes the protocol from the request URL without x-forwarded-proto', () => {
    expect(check({ origin: 'http://localhost:3000', host: 'localhost:3000' }, 'http://localhost:3000/api/x')).toBe(true);
    expect(check({ origin: 'https://localhost:3000', host: 'localhost:3000' }, 'http://localhost:3000/api/x')).toBe(false);
  });

  it('accepts the APP_URL origin, trailing slash and all', () => {
    process.env.APP_URL = 'https://Data.Acme.com:443/';
    expect(check({ origin: 'https://data.acme.com', host: 'pod.svc' })).toBe(true);
  });

  it('normalizes the request host and APP_URL, but takes Origin only as browsers serialize it', () => {
    expect(check({ origin: 'https://q.example', host: 'Q.EXAMPLE:443' })).toBe(true);
    expect(check({ origin: 'http://q.example', host: 'q.example:80', 'x-forwarded-proto': 'http' })).toBe(true);
    expect(check({ origin: 'HTTPS://Q.Example:443', host: 'q.example' })).toBe(false);
    expect(check({ origin: 'https://q.example/,x', host: 'q.example' })).toBe(false);
    expect(check({ origin: 'https://q.example:8443', host: 'q.example' })).toBe(false);
    expect(check({ origin: 'https://q.example', host: 'q.example:8443' })).toBe(false);
  });

  it('refuses Origin: null and an unparseable Origin', () => {
    expect(check({ origin: 'null', host: 'q.example' })).toBe(false);
    expect(check({ origin: 'not a url', host: 'q.example' })).toBe(false);
  });

  it('refuses two Origin headers, which arrive joined', () => {
    const headers = new Headers({ host: 'q.example' });
    headers.append('origin', 'https://q.example');
    headers.append('origin', 'https://evil.example');
    expect(isSameOriginRequest(new Request('https://q.example/api/x', { method: 'POST', headers }))).toBe(false);
  });

  it('lets a same-site request through when its Origin is APP_URL', () => {
    expect(check({ origin: 'https://app.example.com', host: 'pod.svc', 'sec-fetch-site': 'same-site' })).toBe(true);
  });

  it('without Origin, refuses same-site and allows none', () => {
    expect(check({ 'sec-fetch-site': 'same-site' })).toBe(false);
    expect(check({ 'sec-fetch-site': 'none' })).toBe(true);
  });

  it('does not trust the production link fallback as an origin on an unconfigured install', () => {
    delete process.env.APP_URL;
    expect(check({ origin: getAppUrl(), host: 'selfhost.example' })).toBe(false);
    expect(check({ origin: 'https://selfhost.example', host: 'selfhost.example' })).toBe(true);
  });

  it('allows a request with neither header: not a browser', () => {
    expect(check({})).toBe(true);
  });
});
