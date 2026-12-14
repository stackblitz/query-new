import { createHash, createHmac } from 'node:crypto';

// AWS Signature Version 4 for one request
// (https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html),
// on node:crypto: the app has no AWS SDK. It signs what the
// control-plane readers send: a path with nothing to encode, no query string,
// and a string body. The secret access key only keys the HMAC; it is never sent.

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface AwsSigningOptions {
  credentials: AwsCredentials;
  region: string;
  /** The service's signing name, e.g. "redshift-serverless". */
  service: string;
  now: Date;
}

const sha256Hex = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();

/**
 * `headers` plus X-Amz-Date and Authorization, signing them all and the URL's
 * host. Header names are signed lower-cased and their values trimmed, as AWS
 * canonicalises them, so fetch may send them in any case.
 */
export function signAwsRequest(
  request: { method: string; url: string; headers: Record<string, string>; body: string },
  { credentials, region, service, now }: AwsSigningOptions,
): Record<string, string> {
  const url = new URL(request.url);
  // Anything else would need AWS's own URI encoding, which nothing here sends.
  if (url.search || url.hash || !/^\/[A-Za-z0-9\-._~/]*$/.test(url.pathname)) throw new Error('signAwsRequest signs a plain path without a query string');
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const scope = `${amzDate.slice(0, 8)}/${region}/${service}/aws4_request`;
  const headers = { ...request.headers, 'X-Amz-Date': amzDate };

  const canonical = new Map<string, string>([['host', url.host]]);
  for (const [name, value] of Object.entries(headers)) canonical.set(name.toLowerCase(), value.trim().replace(/ +/g, ' '));
  const names = [...canonical.keys()].sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    request.method,
    url.pathname,
    '',
    names.map((name) => `${name}:${canonical.get(name)}\n`).join(''),
    signedHeaders,
    sha256Hex(request.body),
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  let key = hmac(`AWS4${credentials.secretAccessKey}`, amzDate.slice(0, 8));
  for (const part of [region, service, 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');

  return { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}
