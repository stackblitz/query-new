import { describe, expect, it } from 'vitest';
import { externalUrl, isAppRequest, isAppUrl, isSignInUrl, signInHeaders } from './request-policy.js';

const origin = 'http://127.0.0.1:4317';
const header = `X-Query-Desktop-${'ab'.repeat(32)}`;
const identity = { origin, header, email: 'ada@example.com' };
const top = { origin, parent: null };

/** @param {Partial<import('./request-policy.js').RequestLike>} over */
const request = (over = {}) => ({ url: `${origin}/api/auth/callback/trusted-header`, webContentsId: 1, frame: top, requestHeaders: { Accept: '*/*' }, ...over });

describe('isAppUrl', () => {
  it('is the app only at its exact origin', () => {
    expect(isAppUrl(`${origin}/chat/1?x=1`, origin)).toBe(true);
    // The name localhost is another origin, and may be another program (server-env.js).
    expect(isAppUrl('http://localhost:4317/', origin)).toBe(false);
    expect(isAppUrl('http://127.0.0.1:4318/', origin)).toBe(false);
    expect(isAppUrl('https://127.0.0.1:4317/', origin)).toBe(false);
    expect(isAppUrl('http://127.0.0.1:4317.evil.example/', origin)).toBe(false);
    expect(isAppUrl('not a url', origin)).toBe(false);
  });
});

describe('isSignInUrl', () => {
  it("is the app's own sign-in page, with whatever it was sent there with", () => {
    expect(isSignInUrl(`${origin}/login`, origin)).toBe(true);
    expect(isSignInUrl(`${origin}/login?error=CredentialsSignin`, origin)).toBe(true);
    expect(isSignInUrl(`${origin}/`, origin)).toBe(false);
    expect(isSignInUrl(`${origin}/get-started`, origin)).toBe(false);
    expect(isSignInUrl('https://idp.example/login', origin)).toBe(false);
    expect(isSignInUrl('', origin)).toBe(false);
  });
});

describe('externalUrl', () => {
  it('hands the system browser web and mail links only', () => {
    expect(externalUrl('https://console.anthropic.com/settings/keys')).toBe('https://console.anthropic.com/settings/keys');
    expect(externalUrl('mailto:ada@example.com')).toBe('mailto:ada@example.com');
    expect(externalUrl('file:///etc/passwd')).toBeNull();
    expect(externalUrl('javascript:alert(1)')).toBeNull();
    expect(externalUrl('vscode://file/x')).toBeNull();
    expect(externalUrl('nonsense')).toBeNull();
  });
});

describe('isAppRequest', () => {
  it("is a request to the app's origin from one of the app's own frames", () => {
    expect(isAppRequest(request(), origin)).toBe(true);
    expect(isAppRequest(request({ frame: { origin, parent: top } }), origin)).toBe(true);
  });

  it('is not one from a third-party frame, a worker, or the browser itself', () => {
    expect(isAppRequest(request({ frame: { origin: 'https://preview.example', parent: top } }), origin)).toBe(false);
    expect(isAppRequest(request({ frame: null }), origin)).toBe(false);
    expect(isAppRequest(request({ frame: undefined }), origin)).toBe(false);
    expect(isAppRequest(request({ webContentsId: undefined }), origin)).toBe(false);
  });

  it('is not one to any other origin', () => {
    expect(isAppRequest(request({ url: 'https://api.example/collect' }), origin)).toBe(false);
    expect(isAppRequest(request({ url: 'http://localhost:4317/api/health' }), origin)).toBe(false);
  });

  it('reads a frame disposed mid-request as not the app', () => {
    const details = request();
    Object.defineProperty(details, 'frame', {
      get() {
        throw new Error('Render frame was disposed');
      },
    });
    expect(isAppRequest(details, origin)).toBe(false);
  });
});

describe('signInHeaders', () => {
  it("signs the app's own requests in as the profile", () => {
    expect(signInHeaders(request(), identity)).toEqual({ Accept: '*/*', [header]: 'ada@example.com' });
  });

  it('sends the header nowhere else', () => {
    expect(signInHeaders(request({ url: 'https://api.example/collect' }), identity)).toEqual({ Accept: '*/*' });
    expect(signInHeaders(request({ frame: { origin: 'https://preview.example', parent: top } }), identity)).toEqual({ Accept: '*/*' });
  });

  it("keeps the sign-in cookie on the app's own port: cookies are kept by host, and another program may hold another port", () => {
    const withCookie = { Accept: '*/*', Cookie: 'authjs.session-token=secret', [header.toLowerCase()]: 'mallory@example.com' };
    for (const url of ['http://127.0.0.1:4318/steal', 'http://127.0.0.1/steal', 'https://127.0.0.1:4317/steal', 'ws://127.0.0.1:9/steal']) {
      expect(signInHeaders(request({ url, requestHeaders: withCookie }), identity), url).toEqual({ Accept: '*/*' });
    }
    expect(signInHeaders(request({ url: 'http://127.0.0.1:4318/steal', requestHeaders: { cookie: 'a=b' } }), identity)).toEqual({});
    // The app's own requests keep it, and other hosts keep theirs.
    expect(signInHeaders(request({ requestHeaders: { Cookie: 'authjs.session-token=secret' } }), identity)).toEqual({ Cookie: 'authjs.session-token=secret', [header]: 'ada@example.com' });
    expect(signInHeaders(request({ url: 'https://preview.example/', requestHeaders: { Cookie: 'theirs=1' } }), identity)).toEqual({ Cookie: 'theirs=1' });
  });

  it("overwrites a copy the page sent, whatever its case, so the server never sees it twice", () => {
    const fromPage = { Accept: '*/*', [header.toLowerCase()]: 'mallory@example.com' };
    expect(signInHeaders(request({ requestHeaders: fromPage }), identity)).toEqual({ Accept: '*/*', [header]: 'ada@example.com' });
    expect(signInHeaders(request({ url: 'https://api.example/collect', requestHeaders: fromPage }), identity)).toEqual({ Accept: '*/*' });
  });
});
