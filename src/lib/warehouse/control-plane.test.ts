import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlPlaneError, readControlPlane, xmlTexts } from './control-plane';
import { controlPlaneSecretRefs, type ControlPlane } from './settings/control-plane';

// A serverless engine's compute state from its provider's API. No real provider is called.

const NEON: ControlPlane = { provider: 'neon', apiKeyRef: 'secret:NEON_API_KEY', projectId: 'shiny-wind-028834', endpointId: 'ep-little-smoke-851426' };
const KEY = 'napi_s3cr3t-key-value';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const endpoint = (over: Record<string, unknown> = {}) => json({ endpoint: { id: 'ep-little-smoke-851426', host: 'ep-little-smoke-851426.us-east-2.aws.neon.tech', current_state: 'active', disabled: false, ...over } });

function read(response: Response | (() => Promise<Response>)) {
  const fetch = vi.fn(typeof response === 'function' ? response : async () => response);
  const promise = readControlPlane(NEON, { apiKey: KEY }, { fetch, signal: AbortSignal.timeout(5_000) });
  return { fetch, promise };
}

/** The error `promise` rejects with, checked to carry nothing secret or provider-sent. */
async function failure(promise: Promise<void>, ...alsoAbsent: string[]): Promise<ControlPlaneError> {
  const error = await promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ControlPlaneError);
  const message = (error as Error).message;
  for (const leak of [KEY, 'shiny-wind', 'ep-little-smoke', ...alsoAbsent]) expect(message).not.toContain(leak);
  return error as ControlPlaneError;
}

describe('readControlPlane: neon', () => {
  it('reads the compute endpoint from the Neon API with the key as a bearer token', async () => {
    const { fetch, promise } = read(endpoint());
    await promise;
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://console.neon.tech/api/v2/projects/shiny-wind-028834/endpoints/ep-little-smoke-851426');
    expect(init.headers).toEqual({ Authorization: `Bearer ${KEY}`, Accept: 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method ?? 'GET').toBe('GET');
  });

  it.each(['active', 'idle', 'init'])('is reachable when the endpoint is %s: idle is scaled to zero, and the next query wakes it', async (state) => {
    await expect(read(endpoint({ current_state: state })).promise).resolves.toBeUndefined();
  });

  it('fails on a disabled endpoint, which refuses connections', async () => {
    expect((await failure(read(endpoint({ disabled: true, current_state: 'idle' })).promise)).message).toMatch(/disabled/);
  });

  it.each([
    ['an unknown state', endpoint({ current_state: 'hibernating-weirdly' }), 'hibernating'],
    ['no state', endpoint({ current_state: undefined }), 'current_state'],
    ['no endpoint', json({ project: { id: 'shiny-wind-028834' } }), 'project'],
    ['null', json(null), 'null'],
  ])('fails on %s, without echoing it', async (_label, response, echoed) => {
    expect((await failure(read(response).promise, echoed)).message).toBe('Neon API answered without a known compute endpoint state');
  });

  it.each([401, 403, 404, 429, 500])('fails on HTTP %i with the status only, never the reply', async (status) => {
    const reply = json({ code: '', message: `API key ${KEY} has no access to project shiny-wind-028834 (internal host db-7.neon.internal)` }, status);
    expect((await failure(read(reply).promise, 'neon.internal', 'no access')).message).toBe(`Neon API answered HTTP ${status}`);
  });

  it('fails on a reply that is not JSON, without the parser quoting it', async () => {
    const html = new Response(`<html>gateway error for ${KEY} at 10.0.0.7</html>`, { status: 200 });
    expect((await failure(read(html).promise, '10.0.0.7', '<html>')).message).toBe('Neon API answered something other than JSON');
  });

  it('stops reading a reply past 1 MiB', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    expect((await failure(read(new Response(body, { status: 200 })).promise)).message).toMatch(/more than 1048576 bytes/);
    expect(pulled).toBeLessThan(40);
  });

  it.each([['a line break', 'napi_s3cr3t\nkey-value'], ['a NUL', 'napi_s3cr3t\0key-value']])('fails on a key with %s without sending it, where fetch would quote it', async (_label, key) => {
    const fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => Promise.resolve(new Response(new Request(input, init).url)));
    const error = await readControlPlane(NEON, { apiKey: key }, { fetch, signal: AbortSignal.timeout(5_000) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect((error as Error).message).toBe('Neon API key is not a valid header value');
    expect(fetch).not.toHaveBeenCalled();
    // What it guards against: the Request fetch builds refuses the header, quoting it.
    expect(() => new Request('https://console.neon.tech/', { headers: { Authorization: `Bearer ${key}` } })).toThrow('s3cr3t');
  });

  it('sends a key with a trailing line break, which a header value drops', async () => {
    await expect(readControlPlane(NEON, { apiKey: `${KEY}\n` }, { fetch: async () => endpoint(), signal: AbortSignal.timeout(5_000) })).resolves.toBeUndefined();
  });

  it('passes a refused host or a network failure through as the fetch threw it', async () => {
    const refused = new Error('"console.neon.tech" resolves to a loopback, link-local, cloud metadata or other internal address.');
    await expect(read(() => Promise.reject(refused)).promise).rejects.toBe(refused);
  });
});

describe('readControlPlane: clickhouse-cloud', () => {
  const ORG = '4a1b2c3d-1111-4222-8333-444455556666';
  const SERVICE = '9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff';
  const CLICKHOUSE: ControlPlane = { provider: 'clickhouse-cloud', keyIdRef: 'secret:CH_KEY_ID', keySecretRef: 'secret:CH_KEY_SECRET', organizationId: ORG, serviceId: SERVICE };
  const KEY_ID = 'ckKeyIdAbC123';
  const KEY_SECRET = 'ck_s3cr3t-key-secret';
  const BASIC = `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString('base64')}`;
  const service = (over: Record<string, unknown> = {}) => json({ status: 200, requestId: 'r-1', result: { id: SERVICE, name: 'prod-events', state: 'running', ...over } });

  function readClickHouse(response: Response | (() => Promise<Response>), keyId = KEY_ID, keySecret = KEY_SECRET) {
    const fetch = vi.fn(typeof response === 'function' ? response : async () => response);
    const promise = readControlPlane(CLICKHOUSE, { keyId, keySecret }, { fetch, signal: AbortSignal.timeout(5_000) });
    return { fetch, promise };
  }
  const never = [KEY_ID, KEY_SECRET, BASIC.slice(6), ORG, SERVICE, 'prod-events'];

  it('reads the service from the ClickHouse Cloud API with the key ID and secret as basic auth', async () => {
    const { fetch, promise } = readClickHouse(service());
    await promise;
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.clickhouse.cloud/v1/organizations/${ORG}/services/${SERVICE}`);
    expect(init.headers).toEqual({ Authorization: BASIC, Accept: 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method ?? 'GET').toBe('GET');
  });

  it.each(['running', 'idle', 'awaking', 'starting'])('is reachable when the service is %s: idle is paused, and the next query wakes it', async (state) => {
    await expect(readClickHouse(service({ state })).promise).resolves.toBeUndefined();
  });

  it.each(['stopped', 'stopping', 'partially_running', 'degraded', 'failed', 'provisioning', 'terminating', 'terminated', 'softdeleting', 'softdeleted'])(
    'fails when the service is %s, which a query does not bring up, naming only that state',
    async (state) => {
      const error = await failure(readClickHouse(service({ state })).promise, ...never);
      expect(error.message).toBe(`ClickHouse Cloud reports the service ${state}: not running, idle or starting`);
    },
  );

  it.each([
    ['an unknown state', service({ state: 'hibernating-weirdly' }), 'hibernating'],
    ['a state that is not a string', service({ state: { running: true } }), 'running'],
    ['no state', service({ state: undefined }), 'undefined'],
    ['no result', json({ status: 200, requestId: 'r-1' }), 'r-1'],
    ['null', json(null), 'null'],
  ])('fails on %s, without echoing it', async (_label, response, echoed) => {
    expect((await failure(readClickHouse(response).promise, echoed, ...never)).message).toBe('ClickHouse Cloud API answered without a known service state');
  });

  it.each([400, 401, 403, 404, 429, 500])('fails on HTTP %i with the status only, never the reply', async (status) => {
    const reply = json({ status, error: `key ${KEY_ID} has no access to service ${SERVICE} in organization ${ORG} (cell ch-7.internal)`, requestId: 'r-2' }, status);
    expect((await failure(readClickHouse(reply).promise, 'ch-7.internal', 'no access', ...never)).message).toBe(`ClickHouse Cloud API answered HTTP ${status}`);
  });

  it('fails on a reply that is not JSON, without the parser quoting it', async () => {
    const html = new Response(`<html>gateway error for ${KEY_ID} at 10.0.0.7</html>`, { status: 200 });
    expect((await failure(readClickHouse(html).promise, '10.0.0.7', '<html>', ...never)).message).toBe('ClickHouse Cloud API answered something other than JSON');
  });

  it('stops reading a reply past 1 MiB', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    expect((await failure(readClickHouse(new Response(body, { status: 200 })).promise, ...never)).message).toMatch(/more than 1048576 bytes/);
    expect(pulled).toBeLessThan(40);
  });

  it('sends a key ID and secret read with a trailing line break without it: base64 would carry it', async () => {
    const { fetch, promise } = readClickHouse(service(), `${KEY_ID}\n`, `${KEY_SECRET}\r\n`);
    await promise;
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: BASIC });
  });

  it.each([
    ['a key ID with a colon, which basic auth would split at', `${KEY_ID}:x`, KEY_SECRET],
    ['an empty key ID', ' ', KEY_SECRET],
    ['an empty key secret', KEY_ID, '\n'],
  ])('fails on %s without sending anything', async (_label, keyId, keySecret) => {
    const { fetch, promise } = readClickHouse(service(), keyId, keySecret);
    expect((await failure(promise, ...never)).message).toBe('ClickHouse Cloud API key ID or key secret is empty or not usable in basic auth');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes a refused host or a network failure through as the fetch threw it', async () => {
    const refused = new Error('"api.clickhouse.cloud" resolves to a loopback, link-local, cloud metadata or other internal address.');
    await expect(readClickHouse(() => Promise.reject(refused)).promise).rejects.toBe(refused);
  });

  it('names its key ID and key secret refs', () => {
    expect(controlPlaneSecretRefs(CLICKHOUSE)).toEqual({ keyId: 'secret:CH_KEY_ID', keySecret: 'secret:CH_KEY_SECRET' });
  });
});

describe('readControlPlane: redshift-serverless', () => {
  const REDSHIFT: ControlPlane = { provider: 'redshift-serverless', accessKeyIdRef: 'secret:AWS_KEY_ID', secretAccessKeyRef: 'secret:AWS_SECRET', region: 'eu-west-1', workgroupName: 'analytics' };
  const KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
  const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  const NOW = new Date('2026-12-02T10:11:12.345Z');
  // Signed for NOW by the AWS SDK's own signer (@smithy/signature-v4), the request below.
  const SIGNATURES: Record<string, string> = {
    'eu-west-1': '2544d01f3cd2bbfa8489733c2f58cb482f423758869e02280560c07e99410808',
    'cn-north-1': 'e1546f01920e494ad32afd3fe9f64bef17826c8f3f47560f523c0f6fd1d5714a',
    'us-gov-west-1': '3078046020f3fa37668516c0d0682f02dee82e56fe2aa17c709737bcefb9b208',
  };
  const authorization = (region: string) =>
    `AWS4-HMAC-SHA256 Credential=${KEY_ID}/20261202/${region}/redshift-serverless/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=${SIGNATURES[region]}`;
  const workgroup = (over: Record<string, unknown> = {}) =>
    json({ workgroup: { workgroupName: 'analytics', workgroupId: 'wg-1', namespaceName: 'prod', endpoint: { address: 'analytics.123456789012.eu-west-1.redshift-serverless.amazonaws.com', port: 5439 }, status: 'AVAILABLE', ...over } });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function readRedshift(response: Response | (() => Promise<Response>), { keyId = KEY_ID, secret = SECRET, controlPlane = REDSHIFT } = {}) {
    const fetch = vi.fn(typeof response === 'function' ? response : async () => response);
    const promise = readControlPlane(controlPlane, { accessKeyId: keyId, secretAccessKey: secret }, { fetch, signal: AbortSignal.timeout(5_000) });
    return { fetch, promise };
  }
  const never = [KEY_ID, SECRET, 'analytics', '123456789012', 'prod', 'wg-1'];

  it('sends GetWorkgroup to the region\'s Redshift Serverless API, signed with SigV4, the secret never sent', async () => {
    const { fetch, promise } = readRedshift(workgroup());
    await promise;
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://redshift-serverless.eu-west-1.amazonaws.com/');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"workgroupName":"analytics"}');
    expect(init.headers).toEqual({
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': 'RedshiftServerless.GetWorkgroup',
      'X-Amz-Date': '20261202T101112Z',
      Authorization: authorization('eu-west-1'),
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(init)).not.toContain(SECRET);
  });

  it.each([
    ['cn-north-1', 'https://redshift-serverless.cn-north-1.amazonaws.com.cn/'],
    ['us-gov-west-1', 'https://redshift-serverless.us-gov-west-1.amazonaws.com/'],
  ])('signs for %s and sends to its partition\'s host', async (region, endpoint) => {
    const { fetch, promise } = readRedshift(workgroup(), { controlPlane: { ...REDSHIFT, region } as ControlPlane });
    await promise;
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(endpoint);
    expect(init.headers).toMatchObject({ Authorization: authorization(region) });
  });

  it('is reachable when the workgroup is AVAILABLE', async () => {
    await expect(readRedshift(workgroup()).promise).resolves.toBeUndefined();
  });

  it.each(['CREATING', 'MODIFYING', 'DELETING'])('fails when the workgroup is %s, naming only that status', async (status) => {
    const error = await failure(readRedshift(workgroup({ status })).promise, ...never);
    expect(error.message).toBe(`Redshift Serverless reports the workgroup ${status}: not AVAILABLE`);
  });

  it.each([
    ['an unknown status', workgroup({ status: 'HIBERNATING' }), 'HIBERNATING'],
    ['a status in another case', workgroup({ status: 'available' }), 'available'],
    ['a status that is not a string', workgroup({ status: { AVAILABLE: true } }), 'AVAILABLE'],
    ['no status', workgroup({ status: undefined }), 'undefined'],
    ['no workgroup', json({ namespace: { namespaceName: 'prod' } }), 'namespace'],
    ['null', json(null), 'null'],
  ])('fails on %s, without echoing it', async (_label, response, echoed) => {
    expect((await failure(readRedshift(response).promise, echoed, ...never)).message).toBe('Redshift Serverless API answered without a known workgroup status');
  });

  it.each([400, 403, 404, 429, 500])('fails on HTTP %i with the status only, never the reply', async (status) => {
    const reply = json({ __type: 'com.amazon.coral.service#AccessDeniedException', message: `User arn:aws:iam::123456789012:user/svc with key ${KEY_ID} is not authorized on workgroup analytics (cell rs-7.internal)` }, status);
    expect((await failure(readRedshift(reply).promise, 'rs-7.internal', 'AccessDenied', 'arn:aws', ...never)).message).toBe(`Redshift Serverless API answered HTTP ${status}`);
  });

  it('fails on a reply that is not JSON, without the parser quoting it', async () => {
    const html = new Response(`<html>gateway error for ${KEY_ID} at 10.0.0.7</html>`, { status: 200 });
    expect((await failure(readRedshift(html).promise, '10.0.0.7', '<html>', ...never)).message).toBe('Redshift Serverless API answered something other than JSON');
  });

  it('stops reading a reply past 1 MiB', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    expect((await failure(readRedshift(new Response(body, { status: 200 })).promise, ...never)).message).toMatch(/more than 1048576 bytes/);
    expect(pulled).toBeLessThan(40);
  });

  it('signs a key ID and secret read with a trailing line break without it', async () => {
    const { fetch, promise } = readRedshift(workgroup(), { keyId: `${KEY_ID}\n`, secret: `${SECRET}\r\n` });
    await promise;
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: authorization('eu-west-1') });
  });

  it.each([
    ['a key ID with a slash, which would change the credential scope', `${KEY_ID}/x`, SECRET],
    ['a key ID with a comma, which would add an Authorization field', `${KEY_ID}, Signature=0`, SECRET],
    ['a key ID too short to be one', 'AKIA1', SECRET],
    ['an empty key ID', ' ', SECRET],
    ['an empty secret access key', KEY_ID, '\n'],
  ])('fails on %s without sending anything', async (_label, keyId, secret) => {
    const { fetch, promise } = readRedshift(workgroup(), { keyId, secret });
    expect((await failure(promise, ...never)).message).toBe('AWS secret access key is empty, or the access key ID is not an IAM access key ID (16 to 128 letters, digits or _)');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails on a temporary (STS) key ID without sending anything: it would need a session token', async () => {
    const { fetch, promise } = readRedshift(workgroup(), { keyId: 'ASIAIOSFODNN7EXAMPLE' });
    expect((await failure(promise, 'ASIAIOSFODNN7EXAMPLE', ...never)).message).toBe("AWS access key ID is a temporary one, which needs a session token: use an IAM user's access key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['evil.example.com/x', 'us-east-1.attacker.net#', 'localhost', 'eu-west-1.'])('refuses a region %j the schema would have refused, without a request', async (region) => {
    const { fetch, promise } = readRedshift(workgroup(), { controlPlane: { ...REDSHIFT, region } as ControlPlane });
    expect((await failure(promise, ...never)).message).toBe('Redshift Serverless region is not an AWS region');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes a refused host or a network failure through as the fetch threw it', async () => {
    const refused = new Error('"redshift-serverless.eu-west-1.amazonaws.com" resolves to a loopback, link-local, cloud metadata or other internal address.');
    await expect(readRedshift(() => Promise.reject(refused)).promise).rejects.toBe(refused);
  });

  it('names its access key ID and secret access key refs', () => {
    expect(controlPlaneSecretRefs(REDSHIFT)).toEqual({ accessKeyId: 'secret:AWS_KEY_ID', secretAccessKey: 'secret:AWS_SECRET' });
  });
});

describe('readControlPlane: aurora', () => {
  const AURORA: ControlPlane = { provider: 'aurora', accessKeyIdRef: 'secret:AWS_KEY_ID', secretAccessKeyRef: 'secret:AWS_SECRET', region: 'eu-west-1', dbClusterIdentifier: 'analytics-cluster' };
  const KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
  const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  const NOW = new Date('2026-12-02T10:11:12.345Z');
  const BODY = 'Action=DescribeDBClusters&Version=2014-10-31&DBClusterIdentifier=analytics-cluster';
  const INSTANCE_BODY = 'Action=DescribeDBInstances&Version=2014-10-31&DBInstanceIdentifier=analytics-writer';
  // INSTANCE_BODY signed for NOW in eu-west-1 by @smithy/signature-v4, as SIGNATURES below.
  const INSTANCE_SIGNATURE = '5649d39984eb26ef0c2a7e14538dba3791c3f6aad065bfd25d3b60121f031453';
  // Signed for NOW by the AWS SDK's own signer (@smithy/signature-v4), the request below.
  const SIGNATURES: Record<string, string> = {
    'eu-west-1': '27e83ffd9d7d3d2a779e42b71828894ab2d491fc1e2a09ace3bc120b167027d4',
    'cn-north-1': 'c744145227121532371941af9c70facd049123b16f0a371392b9cf14032817ac',
    'us-gov-west-1': '81243a233afda804827c9616a607d7e23be5a9164eae0f7b722a59f95a9e414f',
  };
  const authorization = (region: string) =>
    `AWS4-HMAC-SHA256 Credential=${KEY_ID}/20261202/${region}/rds/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=${SIGNATURES[region]}`;
  const xml = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/xml' } });
  const member = (id: string, writer: string) =>
    `<DBClusterMember><IsClusterWriter>${writer}</IsClusterWriter><DBInstanceIdentifier>${id}</DBInstanceIdentifier><DBClusterParameterGroupStatus>in-sync</DBClusterParameterGroupStatus><PromotionTier>1</PromotionTier></DBClusterMember>`;
  const MEMBERS = `<DBClusterMembers>${member('analytics-reader', 'false')}${member('analytics-writer', 'true')}</DBClusterMembers>`;
  // The shape of the API reference's sample reply, with the nested Status elements a cluster carries.
  const clusterXml = (status: string, extra = '', members = MEMBERS) => `<DBCluster>
        <AssociatedRoles><DBClusterRole><RoleArn>arn:aws:iam::123456789012:role/sample-role</RoleArn><Status>ACTIVE</Status></DBClusterRole></AssociatedRoles>
        <Engine>aurora-postgresql</Engine>
        <VpcSecurityGroups><VpcSecurityGroupMembership><VpcSecurityGroupId>sg-0abc</VpcSecurityGroupId><Status>active</Status></VpcSecurityGroupMembership></VpcSecurityGroups>
        ${status}
        <Endpoint>analytics-cluster.cluster-cbfvmgb0y5fy.eu-west-1.rds.amazonaws.com</Endpoint>
        <DBClusterIdentifier>analytics-cluster</DBClusterIdentifier>
        <ServerlessV2ScalingConfiguration><MinCapacity>0.0</MinCapacity><MaxCapacity>4.0</MaxCapacity><SecondsUntilAutoPause>300</SecondsUntilAutoPause></ServerlessV2ScalingConfiguration>
        ${members}
        ${extra}
      </DBCluster>`;
  const describeReply = (clusters: string) => `<?xml version="1.0" encoding="UTF-8"?>
<DescribeDBClustersResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/">
  <DescribeDBClustersResult>
    <DBClusters>
      ${clusters}
    </DBClusters>
  </DescribeDBClustersResult>
  <ResponseMetadata><RequestId>d682b02c-1383-11b4-a6bb-172dfac7f170</RequestId></ResponseMetadata>
</DescribeDBClustersResponse>`;
  const cluster = (status: string) => xml(describeReply(clusterXml(`<Status>${status}</Status>`)));
  // The API reference's sample DescribeDBInstances reply, trimmed, with the nested Status elements an instance carries.
  const instanceReply = (instances: string) => `<?xml version="1.0" encoding="UTF-8"?>
<DescribeDBInstancesResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/">
  <DescribeDBInstancesResult>
    <DBInstances>
      ${instances}
    </DBInstances>
  </DescribeDBInstancesResult>
  <ResponseMetadata><RequestId>d682b02c-1383-11b4-a6bb-172dfac7f170</RequestId></ResponseMetadata>
</DescribeDBInstancesResponse>`;
  const instanceXml = (status: string) => `<DBInstance>
        <DBInstanceIdentifier>analytics-writer</DBInstanceIdentifier>
        <DBClusterIdentifier>analytics-cluster</DBClusterIdentifier>
        <DBInstanceClass>db.serverless</DBInstanceClass>
        <VpcSecurityGroups><VpcSecurityGroupMembership><VpcSecurityGroupId>sg-0abc</VpcSecurityGroupId><Status>active</Status></VpcSecurityGroupMembership></VpcSecurityGroups>
        <DBParameterGroups><DBParameterGroup><DBParameterGroupName>default.aurora-postgresql16</DBParameterGroupName><ParameterApplyStatus>in-sync</ParameterApplyStatus></DBParameterGroup></DBParameterGroups>
        ${status}
      </DBInstance>`;
  const instance = (status: string) => xml(instanceReply(instanceXml(`<DBInstanceStatus>${status}</DBInstanceStatus>`)));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** fetch answers DescribeDBClusters with `response`, then DescribeDBInstances with `writer`, then with `more`. */
  function readAurora(
    response: Response | (() => Promise<Response>),
    { keyId = KEY_ID, secret = SECRET, controlPlane = AURORA, writer = instance('available'), more = [] as Response[] } = {},
  ) {
    const replies = [response, writer, ...more];
    const fetch = vi.fn(typeof response === 'function' ? response : async () => replies.shift() as Response);
    const promise = readControlPlane(controlPlane, { accessKeyId: keyId, secretAccessKey: secret }, { fetch, signal: AbortSignal.timeout(5_000) });
    return { fetch, promise };
  }
  const never = [KEY_ID, SECRET, 'analytics-cluster', 'analytics-writer', 'analytics-reader', '123456789012', 'cbfvmgb0y5fy', 'd682b02c', 'sg-0abc'];

  it('sends DescribeDBClusters as a form body to the region\'s RDS API, signed with SigV4, the secret never sent', async () => {
    const { fetch, promise } = readAurora(cluster('available'));
    await promise;
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://rds.eu-west-1.amazonaws.com/');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(BODY);
    expect(init.headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      'X-Amz-Date': '20261202T101112Z',
      Authorization: authorization('eu-west-1'),
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(init)).not.toContain(SECRET);
  });

  it.each([
    ['cn-north-1', 'https://rds.cn-north-1.amazonaws.com.cn/'],
    ['us-gov-west-1', 'https://rds.us-gov-west-1.amazonaws.com/'],
  ])('signs for %s and sends to its partition\'s host', async (region, endpoint) => {
    const { fetch, promise } = readAurora(cluster('available'), { controlPlane: { ...AURORA, region } as ControlPlane });
    await promise;
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(endpoint);
    expect(init.headers).toMatchObject({ Authorization: authorization(region) });
  });

  it.each(['available', 'backing-up', 'storage-optimization'])('is reachable when the cluster is %s: an auto-paused one still reports available', async (status) => {
    await expect(readAurora(cluster(status)).promise).resolves.toBeUndefined();
  });

  it('reads the cluster\'s own Status, wherever it sits among its fields, and none nested deeper', async () => {
    // Only nested Status elements: the security group's "active" and the role's "ACTIVE" are not the cluster's.
    const error = await failure(readAurora(xml(describeReply(clusterXml('')))).promise, ...never);
    expect(error.message).toBe('RDS API answered without a known DB cluster status');
    await expect(readAurora(xml(describeReply(clusterXml('', '<Status>available</Status>')))).promise).resolves.toBeUndefined();
  });

  it.each(['stopped', 'stopping', 'starting', 'creating', 'deleting', 'modifying', 'failing-over', 'maintenance', 'upgrading', 'inaccessible-encryption-credentials', 'upgrade-failed'])(
    'fails when the cluster is %s, naming only that status',
    async (status) => {
      const error = await failure(readAurora(cluster(status)).promise, ...never);
      expect(error.message).toBe(`RDS reports the DB cluster ${status}: not available`);
    },
  );

  it.each([
    ['an unknown status', cluster('hibernating-weirdly'), 'hibernating'],
    ['a status in another case', cluster('Available'), 'Available'],
    ['a status with markup in it', cluster('<b>available</b>'), '<b>'],
    ['an empty status', xml(describeReply(clusterXml('<Status/>'))), 'Status'],
    ['no cluster', xml(describeReply('')), 'DBCluster'],
    ['two clusters', xml(describeReply(clusterXml('<Status>available</Status>') + clusterXml('<Status>available</Status>'))), 'DBCluster'],
    ['two statuses on one cluster', xml(describeReply(clusterXml('<Status>available</Status><Status>stopped</Status>'))), 'stopped'],
    ['the cluster outside DescribeDBClustersResult', xml(`<DescribeDBClustersResponse><DBClusters>${clusterXml('<Status>available</Status>')}</DBClusters></DescribeDBClustersResponse>`), 'DBClusters'],
    ['another action\'s reply', xml('<DescribeDBInstancesResponse><DescribeDBInstancesResult><DBInstances/></DescribeDBInstancesResult></DescribeDBInstancesResponse>'), 'DBInstances'],
  ])('fails on %s, without echoing it', async (_label, response, echoed) => {
    expect((await failure(readAurora(response).promise, echoed, ...never)).message).toBe('RDS API answered without a known DB cluster status');
  });

  it.each([
    ['JSON', JSON.stringify({ DBClusters: [{ Status: 'available' }] })],
    ['HTML', `<html>gateway error for ${KEY_ID} at 10.0.0.7</html><p>`],
    ['a cut-off reply', describeReply(clusterXml('<Status>available</Status>')).slice(0, -40)],
    ['a mismatched closing tag', describeReply(clusterXml('<Status>available</Statuz>'))],
    ['a comment', describeReply(clusterXml('<!-- x --><Status>available</Status>'))],
    ['CDATA', describeReply(clusterXml('<Status><![CDATA[available]]></Status>'))],
    ['a DOCTYPE', `<!DOCTYPE x [<!ENTITY a "available">]>${describeReply(clusterXml('<Status>&a;</Status>'))}`],
    ['a second root element', `${describeReply(clusterXml('<Status>stopped</Status>'))}<DescribeDBClustersResponse/>`],
    ['text after the root', `${describeReply(clusterXml('<Status>available</Status>'))}trailing`],
    ['an empty body', ''],
  ])('fails on %s as not XML, without quoting it', async (_label, body) => {
    expect((await failure(readAurora(xml(body)).promise, '10.0.0.7', '<html>', 'trailing', ...never)).message).toBe('RDS API answered something other than XML');
  });

  it.each([400, 403, 404, 429, 500])('fails on HTTP %i with the status only, never the reply', async (status) => {
    const reply = xml(
      `<ErrorResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/"><Error><Type>Sender</Type><Code>DBClusterNotFoundFault</Code><Message>User arn:aws:iam::123456789012:user/svc with key ${KEY_ID}: DBCluster analytics-cluster not found (cell rds-7.internal)</Message></Error><RequestId>d682b02c</RequestId></ErrorResponse>`,
      status,
    );
    expect((await failure(readAurora(reply).promise, 'rds-7.internal', 'DBClusterNotFound', 'arn:aws', ...never)).message).toBe(`RDS API answered HTTP ${status}`);
  });

  describe('the writer instance', () => {
    it('reads the writer named by DBClusterMembers with DescribeDBInstances, signed the same way, after the cluster', async () => {
      const { fetch, promise } = readAurora(cluster('available'));
      await promise;
      const [url, init] = fetch.mock.calls[1] as unknown as [string, RequestInit];
      expect(url).toBe('https://rds.eu-west-1.amazonaws.com/');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(INSTANCE_BODY);
      expect(init.headers).toEqual({
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'X-Amz-Date': '20261202T101112Z',
        Authorization: `AWS4-HMAC-SHA256 Credential=${KEY_ID}/20261202/eu-west-1/rds/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=${INSTANCE_SIGNATURE}`,
      });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.stringify(init)).not.toContain(SECRET);
    });

    it.each(['available', 'backing-up', 'storage-optimization', 'storage-initialization'])('is reachable when the writer is %s: an auto-paused one still reports available', async (status) => {
      await expect(readAurora(cluster('available'), { writer: instance(status) }).promise).resolves.toBeUndefined();
    });

    it.each(['storage-full', 'incompatible-parameters', 'incompatible-network', 'failed', 'stopped', 'rebooting', 'modifying', 'inaccessible-encryption-credentials'])(
      'fails when the cluster is available but its writer is %s, naming only that status',
      async (status) => {
        const error = await failure(readAurora(cluster('available'), { writer: instance(status) }).promise, ...never);
        expect(error.message).toBe(`RDS reports the writer DB instance ${status}: not available`);
      },
    );

    it('doesn\'t read the writer when the cluster already fails', async () => {
      const { fetch, promise } = readAurora(cluster('stopped'));
      expect((await failure(promise, ...never)).message).toBe('RDS reports the DB cluster stopped: not available');
      expect(fetch).toHaveBeenCalledOnce();
    });

    it.each([
      ['no members', ''],
      ['an empty member list', '<DBClusterMembers/>'],
    ])('fails without a second request when the cluster has %s: no instance to serve', async (_label, members) => {
      const { fetch, promise } = readAurora(xml(describeReply(clusterXml('<Status>available</Status>', '', members))));
      expect((await failure(promise, ...never)).message).toBe('RDS reports no DB instance in the DB cluster: not available');
      expect(fetch).toHaveBeenCalledOnce();
    });

    describe('a cluster with no writer, such as a global database\'s secondary', () => {
      const READERS = `<DBClusterMembers>${member('analytics-reader', 'false')}${member('analytics-reader-2', 'false')}</DBClusterMembers>`;
      const writerless = () => xml(describeReply(clusterXml('<Status>available</Status>', '', READERS)));
      const bodyFor = (id: string) => `Action=DescribeDBInstances&Version=2014-10-31&DBInstanceIdentifier=${id}`;
      const bodies = (fetch: ReturnType<typeof readAurora>['fetch']) => fetch.mock.calls.slice(1).map((call) => (call as unknown as [string, RequestInit])[1].body);

      it('is reachable when a reader is available, reading members in order until one serves', async () => {
        const { fetch, promise } = readAurora(writerless(), { writer: instance('rebooting'), more: [instance('available')] });
        await expect(promise).resolves.toBeUndefined();
        expect(bodies(fetch)).toEqual([bodyFor('analytics-reader'), bodyFor('analytics-reader-2')]);
      });

      it('stops at the first reader that serves', async () => {
        const { fetch, promise } = readAurora(writerless(), { writer: instance('available') });
        await expect(promise).resolves.toBeUndefined();
        expect(bodies(fetch)).toEqual([bodyFor('analytics-reader')]);
      });

      it('fails when no reader is available, naming no status or instance', async () => {
        const { fetch, promise } = readAurora(writerless(), { writer: instance('stopped'), more: [instance('storage-full')] });
        expect((await failure(promise, 'stopped', 'storage-full', ...never)).message).toBe('RDS reports no available DB instance in the DB cluster, which has no writer: not available');
        expect(fetch).toHaveBeenCalledTimes(3);
      });

      it('fails on an unknown reader status, without echoing it', async () => {
        const { fetch, promise } = readAurora(writerless(), { writer: instance('hibernating-weirdly'), more: [instance('stopped')] });
        expect((await failure(promise, 'hibernating', 'stopped', ...never)).message).toBe('RDS API answered without a known DB instance status');
        expect(fetch).toHaveBeenCalledTimes(3);
      });

      it('fails on HTTP 403 reading a reader with the status only', async () => {
        const denied = () => xml('<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>', 403);
        const { fetch, promise } = readAurora(writerless(), { writer: denied(), more: [denied()] });
        expect((await failure(promise, 'AccessDenied', ...never)).message).toBe('RDS API answered HTTP 403 reading a DB instance');
        expect(fetch).toHaveBeenCalledTimes(3);
      });

      // A reader being deleted answers 404 DBInstanceNotFound: whether the cluster is ok can't depend on member order.
      it.each([
        ['HTTP 404', () => xml('<ErrorResponse><Error><Code>DBInstanceNotFound</Code></Error></ErrorResponse>', 404)],
        ['an unknown status', () => instance('hibernating-weirdly')],
      ])('is reachable when a reader fails on %s but a later one is available', async (_label, failing) => {
        const { fetch, promise } = readAurora(writerless(), { writer: failing(), more: [instance('available')] });
        await expect(promise).resolves.toBeUndefined();
        expect(bodies(fetch)).toEqual([bodyFor('analytics-reader'), bodyFor('analytics-reader-2')]);
      });

      it('fails with the first reader\'s failure when it fails and no later reader is available', async () => {
        const notFound = xml('<ErrorResponse><Error><Code>DBInstanceNotFound</Code></Error></ErrorResponse>', 404);
        const { fetch, promise } = readAurora(writerless(), { writer: notFound, more: [instance('stopped')] });
        expect((await failure(promise, 'DBInstanceNotFound', 'stopped', ...never)).message).toBe('RDS API answered HTTP 404 reading a DB instance');
        expect(fetch).toHaveBeenCalledTimes(3);
      });

      it('ends the check on a network failure reading a reader, reading no further', async () => {
        const replies = [writerless()];
        const fetch = vi.fn(async () => {
          const next = replies.shift();
          if (!next) throw new TypeError('fetch failed');
          return next;
        });
        const promise = readControlPlane(AURORA, { accessKeyId: KEY_ID, secretAccessKey: SECRET }, { fetch, signal: AbortSignal.timeout(5_000) });
        await expect(promise).rejects.toThrow(new TypeError('fetch failed'));
        expect(fetch).toHaveBeenCalledTimes(2);
      });

      it('fails without a second request on a member identifier that would add a parameter', async () => {
        const members = `<DBClusterMembers>${member('analytics-reader', 'false')}${member('a&amp;Action=DeleteDBInstance', 'false')}</DBClusterMembers>`;
        const { fetch, promise } = readAurora(xml(describeReply(clusterXml('<Status>available</Status>', '', members))));
        expect((await failure(promise, 'DeleteDBInstance', ...never)).message).toBe('RDS API answered without a known DB cluster member');
        expect(fetch).toHaveBeenCalledOnce();
      });
    });

    it.each([
      ['two writers', `<DBClusterMembers>${member('analytics-reader', 'true')}${member('analytics-writer', 'true')}</DBClusterMembers>`],
      ['a writer flag other than true or false', `<DBClusterMembers>${member('analytics-writer', 'yes')}</DBClusterMembers>`],
      ['a member without its identifier', '<DBClusterMembers><DBClusterMember><IsClusterWriter>true</IsClusterWriter></DBClusterMember></DBClusterMembers>'],
      ['a member without its writer flag', '<DBClusterMembers><DBClusterMember><DBInstanceIdentifier>analytics-writer</DBInstanceIdentifier></DBClusterMember></DBClusterMembers>'],
      ['an identifier that would add a parameter', `<DBClusterMembers>${member('a&amp;Action=DeleteDBInstance', 'true')}</DBClusterMembers>`],
      ['an identifier with markup in it', `<DBClusterMembers>${member('<b>analytics-writer</b>', 'true')}</DBClusterMembers>`],
    ])('fails without a second request on %s, without echoing it', async (_label, members) => {
      const { fetch, promise } = readAurora(xml(describeReply(clusterXml('<Status>available</Status>', '', members))));
      expect((await failure(promise, 'DeleteDBInstance', ...never)).message).toBe('RDS API answered without a known DB cluster writer');
      expect(fetch).toHaveBeenCalledOnce();
    });

    it.each([
      ['an unknown status', instance('hibernating-weirdly'), 'hibernating'],
      ['a status in another case', instance('Storage-Full'), 'Storage-Full'],
      ['only nested statuses', xml(instanceReply(instanceXml(''))), 'active'],
      ['no instance', xml(instanceReply('')), 'DBInstance'],
      ['two instances', xml(instanceReply(instanceXml('<DBInstanceStatus>available</DBInstanceStatus>').repeat(2))), 'DBInstance'],
      ['the cluster reply again', cluster('available'), 'DBCluster'],
    ])('fails on %s from DescribeDBInstances, without echoing it', async (_label, writer, echoed) => {
      expect((await failure(readAurora(cluster('available'), { writer }).promise, echoed, ...never)).message).toBe('RDS API answered without a known writer DB instance status');
    });

    it('fails on a DescribeDBInstances reply that isn\'t XML, without quoting it', async () => {
      const writer = xml(`<html>gateway error for ${KEY_ID} at 10.0.0.7</html><p>`);
      expect((await failure(readAurora(cluster('available'), { writer }).promise, '10.0.0.7', '<html>', ...never)).message).toBe('RDS API answered something other than XML');
    });

    it.each([403, 500])('fails on HTTP %i from DescribeDBInstances with the status only, never the reply', async (status) => {
      const writer = xml(
        `<ErrorResponse><Error><Code>AccessDenied</Code><Message>User arn:aws:iam::123456789012:user/svc is not authorized to perform rds:DescribeDBInstances on analytics-writer</Message></Error></ErrorResponse>`,
        status,
      );
      expect((await failure(readAurora(cluster('available'), { writer }).promise, 'AccessDenied', 'arn:aws', ...never)).message).toBe(
        `RDS API answered HTTP ${status} reading the writer DB instance`,
      );
    });
  });

  it('stops reading a reply past 1 MiB', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    expect((await failure(readAurora(new Response(body, { status: 200 })).promise, ...never)).message).toMatch(/more than 1048576 bytes/);
    expect(pulled).toBeLessThan(40);
  });

  it('signs a key ID and secret read with a trailing line break without it', async () => {
    const { fetch, promise } = readAurora(cluster('available'), { keyId: `${KEY_ID}\n`, secret: `${SECRET}\r\n` });
    await promise;
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: authorization('eu-west-1') });
  });

  it.each([
    ['a key ID with a slash, which would change the credential scope', `${KEY_ID}/x`, SECRET],
    ['an empty key ID', ' ', SECRET],
    ['an empty secret access key', KEY_ID, '\n'],
  ])('fails on %s without sending anything', async (_label, keyId, secret) => {
    const { fetch, promise } = readAurora(cluster('available'), { keyId, secret });
    expect((await failure(promise, ...never)).message).toBe('AWS secret access key is empty, or the access key ID is not an IAM access key ID (16 to 128 letters, digits or _)');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails on a temporary (STS) key ID without sending anything: it would need a session token', async () => {
    const { fetch, promise } = readAurora(cluster('available'), { keyId: 'ASIAIOSFODNN7EXAMPLE' });
    expect((await failure(promise, 'ASIAIOSFODNN7EXAMPLE', ...never)).message).toBe("AWS access key ID is a temporary one, which needs a session token: use an IAM user's access key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['evil.example.com/x', 'us-east-1.attacker.net#', 'localhost', 'eu-west-1.'])('refuses a region %j the schema would have refused, without a request', async (region) => {
    const { fetch, promise } = readAurora(cluster('available'), { controlPlane: { ...AURORA, region } as ControlPlane });
    expect((await failure(promise, ...never)).message).toBe('RDS region is not an AWS region');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['a&Action=DeleteDBCluster', 'arn:aws:rds:eu-west-1:123456789012:cluster:analytics-cluster', 'cluster-', '', 'a'.repeat(64)])(
    'refuses a cluster identifier %j the schema would have refused, without a request',
    async (dbClusterIdentifier) => {
      const { fetch, promise } = readAurora(cluster('available'), { controlPlane: { ...AURORA, dbClusterIdentifier } as ControlPlane });
      expect((await failure(promise, 'DeleteDBCluster', ...never)).message).toBe('RDS DB cluster identifier is not one');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('passes a refused host or a network failure through as the fetch threw it', async () => {
    const refused = new Error('"rds.eu-west-1.amazonaws.com" resolves to a loopback, link-local, cloud metadata or other internal address.');
    await expect(readAurora(() => Promise.reject(refused)).promise).rejects.toBe(refused);
  });

  it('names its access key ID and secret access key refs', () => {
    expect(controlPlaneSecretRefs(AURORA)).toEqual({ accessKeyId: 'secret:AWS_KEY_ID', secretAccessKey: 'secret:AWS_SECRET' });
  });
});

describe('xmlTexts', () => {
  it('reads text at a path by local name, past a namespace prefix, attributes and a self-closing sibling', () => {
    expect(xmlTexts('<?xml version="1.0"?>\n<r:A xmlns:r="urn:x"><r:B id=\'1\'><C>one</C><D/></r:B><B><C>two</C></B></r:A>', ['A', 'B', 'C'])).toEqual(['one', 'two']);
  });

  it('reads an element with child elements as null', () => {
    expect(xmlTexts('<A><B>x<C/>y</B></A>', ['A', 'B'])).toEqual([null]);
  });

  it.each([
    ['an unclosed tag', '<A><B>x</B>'],
    ['a close with attributes', '<A></A x="1">'],
    ['an attribute without quotes', '<A x=1></A>'],
    ['a processing instruction in the body', '<A><?php x ?></A>'],
    ['nothing at all', '   '],
  ])('refuses %s', (_label, text) => {
    expect(xmlTexts(text, ['A'])).toBeNull();
  });
});

describe('controlPlaneSecretRefs', () => {
  it("names a Neon control plane's API key", () => {
    expect(controlPlaneSecretRefs(NEON)).toEqual({ apiKey: 'secret:NEON_API_KEY' });
  });
});
