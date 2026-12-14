import { describe, expect, it } from 'vitest';
import { isToolInputError, ToolApiError, toolInfrastructureCode } from './tool-failure';

describe('toolInfrastructureCode', () => {
  it.each([
    ['direct Node error', Object.assign(new Error('connect ECONNREFUSED 10.4.1.7:443'), { code: 'ECONNREFUSED' }), 'code ECONNREFUSED'],
    ['fetch cause chain', new TypeError('fetch failed', { cause: new Error('connection failed', { cause: { code: 'ENOTFOUND' } }) }), 'code ENOTFOUND'],
    ['socket timeout', new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }), 'code ETIMEDOUT'],
    ['fetch deadline', new DOMException('request timed out', 'TimeoutError'), 'timeout'],
    ['Linear login', new ToolApiError('Linear API 401: invalid token', 401), 'http 401'],
    ['Linear outage', new ToolApiError('Linear API 503: Service Unavailable', 503), 'http 503'],
    ['Front outage', new ToolApiError('Front API 502 for https://api2.frontapp.com/x: Bad gateway', 502), 'http 502'],
    ['Mintlify rate limit', new ToolApiError('Mintlify API 429 for https://api.mintlify.com/x: slow down', 429), 'http 429'],
    ['Linear GraphQL login', new ToolApiError('Linear GraphQL error: You need to authenticate to access this operation.', 401), 'http 401'],
    ['Sentry outage', new ToolApiError('Sentry API 503 Service Unavailable: upstream unavailable', 503), 'http 503'],
    ['incident.io login', new ToolApiError('incident.io API 401 Unauthorized: invalid key', 401), 'http 401'],
  ])('reads a %s as the infrastructure\'s', (_name, error, code) => {
    expect(toolInfrastructureCode(error)).toBe(code);
    expect(isToolInputError(error)).toBe(false);
  });

  it.each([
    ['tool input error', new ToolApiError('Linear API 400: Invalid filter project', 400)],
    // The status decides, not the text.
    ['plain Error quoting an outage', new Error('Linear API 503: Service Unavailable')],
    // Nor for a GraphQL login failure, which linear.ts throws as a 401.
    ['plain Error quoting a GraphQL login', new Error('Linear GraphQL error: Authentication required')],
    ["tool's own words", new Error('list_linear_issues is not configured for this org')],
    ['unknown code', Object.assign(new Error('nope'), { code: 'ENOENT' })],
    ['code past the bounded walk', new Error('a', { cause: new Error('b', { cause: new Error('c', { cause: new Error('d', { cause: { code: 'ECONNREFUSED' } }) }) }) })],
    ['non-object', 'ECONNREFUSED'],
  ])("reads a %s as the tool's own", (_name, error) => {
    expect(toolInfrastructureCode(error)).toBeUndefined();
    expect(isToolInputError(error)).toBe(true);
  });
});
