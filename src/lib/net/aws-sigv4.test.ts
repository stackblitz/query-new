import { describe, expect, it } from 'vitest';
import { signAwsRequest } from './aws-sigv4';

// SigV4 without the AWS SDK, checked against AWS's own SigV4 test suite
// (aws-sig-v4-test-suite: its credentials, date, region, service and expected signatures).

const SUITE = {
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
  region: 'us-east-1',
  service: 'service',
  now: new Date('2015-08-30T12:36:00Z'),
};
const scope = 'AKIDEXAMPLE/20150830/us-east-1/service/aws4_request';

describe('signAwsRequest', () => {
  it.each([
    ['get-vanilla', 'GET', {}, '', 'host;x-amz-date', '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'],
    ['post-vanilla', 'POST', {}, '', 'host;x-amz-date', '5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b'],
    [
      'post-x-www-form-urlencoded',
      'POST',
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'Param1=value1',
      'content-type;host;x-amz-date',
      'ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a',
    ],
  ])('signs the suite\'s %s as AWS does', (_name, method, headers: Record<string, string>, body, signedHeaders, signature) => {
    expect(signAwsRequest({ method, url: 'https://example.amazonaws.com/', headers, body }, SUITE)).toEqual({
      ...headers,
      'X-Amz-Date': '20150830T123600Z',
      Authorization: `AWS4-HMAC-SHA256 Credential=${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    });
  });

  it('signs a header whatever its case, with its value trimmed', () => {
    const lower = signAwsRequest({ method: 'POST', url: 'https://example.amazonaws.com/', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'Param1=value1' }, SUITE);
    const padded = signAwsRequest({ method: 'POST', url: 'https://example.amazonaws.com/', headers: { 'Content-Type': '  application/x-www-form-urlencoded ' }, body: 'Param1=value1' }, SUITE);
    expect(lower.Authorization).toMatch(/Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a$/);
    expect(padded.Authorization).toBe(lower.Authorization);
  });

  it('never puts the secret access key in a header', () => {
    const headers = signAwsRequest({ method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: '' }, SUITE);
    expect(JSON.stringify(headers)).not.toContain(SUITE.credentials.secretAccessKey);
  });

  it.each(['https://example.amazonaws.com/?Action=List', 'https://example.amazonaws.com/a b', 'https://example.amazonaws.com/#x'])('refuses %s, which it would not encode as AWS does', (url) => {
    expect(() => signAwsRequest({ method: 'GET', url, headers: {}, body: '' }, SUITE)).toThrow('signAwsRequest signs a plain path without a query string');
  });
});
