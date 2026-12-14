import { signAwsRequest } from '@/lib/net/aws-sigv4';
import type { FetchLike } from '@/lib/net/guarded-fetch';
import { AWS_REGION, DB_CLUSTER_IDENTIFIER, type ControlPlane } from './settings/control-plane';

// Reads a serverless engine's compute state from its provider's API,
// which neither starts nor resumes it: /api/health's check of a
// default whose compute starts on a connection. The caller passes a fetch
// under the org's host policy (guardedFetch). An error names the provider and
// the HTTP status at most: never the key, the ids or anything the provider
// answered, which it could echo.

export const NEON_API_BASE = 'https://console.neon.tech/api/v2';
export const CLICKHOUSE_CLOUD_API_BASE = 'https://api.clickhouse.cloud/v1';

/** The Redshift Serverless API in `region` (its endpoint rules): amazonaws.com, amazonaws.com.cn in China. */
export function redshiftServerlessEndpoint(region: string): string {
  // The schema checked it; checked again since it becomes the host.
  if (!AWS_REGION.test(region)) throw new ControlPlaneError('Redshift Serverless region is not an AWS region');
  return `https://redshift-serverless.${region}.${region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'}/`;
}

/** The RDS API in `region` (its endpoint rules): amazonaws.com, amazonaws.com.cn in China. */
export function rdsEndpoint(region: string): string {
  // The schema checked it; checked again since it becomes the host.
  if (!AWS_REGION.test(region)) throw new ControlPlaneError('RDS region is not an AWS region');
  return `https://rds.${region}.${region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'}/`;
}

// A compute endpoint's reply is a few KB; anything far past that isn't one.
const MAX_REPLY_BYTES = 1024 * 1024;

// Neon's EndpointState. idle is scaled to zero: the next connection wakes it, so it is reachable.
const NEON_STATES = new Set(['init', 'active', 'idle']);

// ClickHouse Cloud's service states (its OpenAPI spec). Reachable: running; idle, paused until the next
// query wakes it; awaking, that wake; starting, a start already asked for. A stopped service needs a
// manual start; the rest are failing, partly up, being created or being deleted.
const CLICKHOUSE_CLOUD_STATES = new Set(['running', 'idle', 'awaking', 'starting']);
const CLICKHOUSE_CLOUD_UNREACHABLE_STATES = new Set([
  'stopped',
  'stopping',
  'partially_running',
  'degraded',
  'failed',
  'provisioning',
  'terminating',
  'terminated',
  'softdeleting',
  'softdeleted',
]);

// Redshift Serverless's WorkgroupStatus (its API model). Only AVAILABLE takes queries for certain: a
// workgroup being modified can drop or refuse connections while the change applies.
const REDSHIFT_SERVERLESS_UNAVAILABLE_STATES = new Set(['CREATING', 'MODIFYING', 'DELETING']);

// An Aurora DB cluster's status (the Aurora User Guide's "Viewing DB cluster status"; the API model only
// says String). An auto-paused Serverless v2 instance leaves it available (the auto-pause guide), and the
// next connection resumes it, so available is reachable. backing-up and storage-optimization keep
// serving. The rest are stopped, failed, being created or deleted, or mid-change: degraded.
const AURORA_STATES = new Set(['available', 'backing-up', 'storage-optimization']);
const AURORA_UNAVAILABLE_STATES = new Set([
  'backtracking',
  'cloning-failed',
  'creating',
  'deleting',
  'failing-over',
  'inaccessible-encryption-credentials',
  'inaccessible-encryption-credentials-recoverable',
  'maintenance',
  'migrating',
  'migration-failed',
  'modifying',
  'promoting',
  'preparing-data-migration',
  'renaming',
  'resetting-master-credentials',
  'starting',
  'stopped',
  'stopping',
  'update-iam-db-auth',
  'upgrading',
  'upgrade-failed',
]);
// Where DescribeDBClusters puts the cluster's own Status (the API model's resultWrapper and list member names).
// Status elements nested deeper (VPC security groups, associated roles) are something else.
const AURORA_CLUSTER_PATH = ['DescribeDBClustersResponse', 'DescribeDBClustersResult', 'DBClusters', 'DBCluster'];
const AURORA_STATUS_PATH = [...AURORA_CLUSTER_PATH, 'Status'];
// The cluster's instances (DBClusterMembers), each with its identifier and whether it is the writer.
const AURORA_MEMBER_PATH = [...AURORA_CLUSTER_PATH, 'DBClusterMembers', 'DBClusterMember'];

// An Aurora DB instance's status (the same guide's "Viewing DB instance status" table). A cluster
// can report available while its writer can't serve (storage-full, incompatible-parameters). An auto-paused
// Serverless v2 instance stays available (the auto-pause guide). backing-up, storage-optimization and
// storage-initialization keep serving, the guide says; the rest are failed, stopped or mid-change: degraded.
const AURORA_INSTANCE_STATES = new Set(['available', 'backing-up', 'storage-optimization', 'storage-initialization']);
const AURORA_INSTANCE_UNAVAILABLE_STATES = new Set([
  'backtracking',
  'configuring-enhanced-monitoring',
  'configuring-iam-database-auth',
  'configuring-log-exports',
  'converting-to-vpc',
  'creating',
  'delete-precheck',
  'deleting',
  'failed',
  'inaccessible-encryption-credentials',
  'inaccessible-encryption-credentials-recoverable',
  'incompatible-create',
  'incompatible-network',
  'incompatible-option-group',
  'incompatible-parameters',
  'incompatible-restore',
  'insufficient-capacity',
  'maintenance',
  'modifying',
  'moving-to-vpc',
  'rebooting',
  'renaming',
  'resetting-master-credentials',
  'restore-error',
  'starting',
  'stopped',
  'stopping',
  'storage-config-upgrade',
  'storage-full',
  'upgrade-failed',
  'upgrading',
]);
const AURORA_INSTANCE_STATUS_PATH = ['DescribeDBInstancesResponse', 'DescribeDBInstancesResult', 'DBInstances', 'DBInstance', 'DBInstanceStatus'];

// An IAM access key ID (IAM's AccessKeyId: 16 to 128 word characters). It goes into the Authorization header.
const AWS_ACCESS_KEY_ID = /^\w{16,128}$/;

export class ControlPlaneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlPlaneError';
  }
}

export interface ControlPlaneReadOptions {
  /** fetch under the org's host policy. */
  fetch: FetchLike;
  signal: AbortSignal;
}

/**
 * Resolves when `controlPlane`'s compute is reachable (running, starting, or
 * scaled to zero), with `secrets` the values of controlPlaneSecretRefs by
 * role. Rejects with a ControlPlaneError when the provider refuses the key,
 * doesn't know the compute, reports it disabled or answers something else.
 */
export async function readControlPlane(controlPlane: ControlPlane, secrets: Record<string, string>, options: ControlPlaneReadOptions): Promise<void> {
  switch (controlPlane.provider) {
    case 'neon':
      return readNeon(controlPlane, secrets.apiKey, options);
    case 'clickhouse-cloud':
      return readClickHouseCloud(controlPlane, secrets.keyId, secrets.keySecret, options);
    case 'redshift-serverless':
      return readRedshiftServerless(controlPlane, secrets.accessKeyId, secrets.secretAccessKey, options);
    case 'aurora':
      return readAurora(controlPlane, secrets.accessKeyId, secrets.secretAccessKey, options);
  }
}

/** GET /projects/{project_id}/endpoints/{endpoint_id}: the endpoint's current_state and disabled flag. */
async function readNeon(controlPlane: Extract<ControlPlane, { provider: 'neon' }>, apiKey: string, { fetch, signal }: ControlPlaneReadOptions): Promise<void> {
  // fetch refuses such a header value with an error that quotes it, key included, and that error is logged.
  if (/[\0\r\n]/.test(apiKey.trim())) throw new ControlPlaneError('Neon API key is not a valid header value');
  const url = `${NEON_API_BASE}/projects/${encodeURIComponent(controlPlane.projectId)}/endpoints/${encodeURIComponent(controlPlane.endpointId)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ControlPlaneError(`Neon API answered HTTP ${res.status}`);
  }
  const endpoint = ((await readJson(res, 'Neon')) as { endpoint?: { current_state?: unknown; disabled?: unknown } } | null)?.endpoint;
  if (endpoint?.disabled === true) throw new ControlPlaneError('Neon reports the compute endpoint disabled: it refuses connections');
  if (typeof endpoint?.current_state !== 'string' || !NEON_STATES.has(endpoint.current_state)) {
    throw new ControlPlaneError('Neon API answered without a known compute endpoint state');
  }
}

/** GET /organizations/{organizationId}/services/{serviceId} with the key ID and secret as basic auth: the service's state. */
async function readClickHouseCloud(
  controlPlane: Extract<ControlPlane, { provider: 'clickhouse-cloud' }>,
  keyId: string,
  keySecret: string,
  { fetch, signal }: ControlPlaneReadOptions,
): Promise<void> {
  // Base64 carries any byte, so a stray line break would be sent as part of the key: trimmed, as a secret file often ends in one.
  const id = keyId.trim();
  const secret = keySecret.trim();
  // Basic auth splits user and password at the first colon, so a key ID with one can't be sent as itself.
  if (!id || !secret || id.includes(':')) throw new ControlPlaneError('ClickHouse Cloud API key ID or key secret is empty or not usable in basic auth');
  const url = `${CLICKHOUSE_CLOUD_API_BASE}/organizations/${encodeURIComponent(controlPlane.organizationId)}/services/${encodeURIComponent(controlPlane.serviceId)}`;
  const authorization = `Basic ${Buffer.from(`${id}:${secret}`, 'utf8').toString('base64')}`;
  const res = await fetch(url, { headers: { Authorization: authorization, Accept: 'application/json' }, signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ControlPlaneError(`ClickHouse Cloud API answered HTTP ${res.status}`);
  }
  const state = ((await readJson(res, 'ClickHouse Cloud')) as { result?: { state?: unknown } } | null)?.result?.state;
  if (typeof state === 'string' && CLICKHOUSE_CLOUD_STATES.has(state)) return;
  // Named only when it is one of the spec's own states, never as the provider wrote something else.
  if (typeof state === 'string' && CLICKHOUSE_CLOUD_UNREACHABLE_STATES.has(state)) {
    throw new ControlPlaneError(`ClickHouse Cloud reports the service ${state}: not running, idle or starting`);
  }
  throw new ControlPlaneError('ClickHouse Cloud API answered without a known service state');
}

/**
 * GetWorkgroup (POST / with the AWS JSON 1.1 protocol, signed with SigV4 for redshift-serverless in the
 * workgroup's region): the workgroup's status. A read: it neither resumes compute nor bills any.
 */
async function readRedshiftServerless(
  controlPlane: Extract<ControlPlane, { provider: 'redshift-serverless' }>,
  accessKeyId: string,
  secretAccessKey: string,
  { fetch, signal }: ControlPlaneReadOptions,
): Promise<void> {
  const credentials = awsCredentials(accessKeyId, secretAccessKey);
  const url = redshiftServerlessEndpoint(controlPlane.region);
  const body = JSON.stringify({ workgroupName: controlPlane.workgroupName });
  const headers = signAwsRequest(
    { method: 'POST', url, headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'RedshiftServerless.GetWorkgroup' }, body },
    { credentials, region: controlPlane.region, service: 'redshift-serverless', now: new Date() },
  );
  const res = await fetch(url, { method: 'POST', headers, body, signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ControlPlaneError(`Redshift Serverless API answered HTTP ${res.status}`);
  }
  const status = ((await readJson(res, 'Redshift Serverless')) as { workgroup?: { status?: unknown } } | null)?.workgroup?.status;
  if (status === 'AVAILABLE') return;
  // Named only when it is one of the model's own statuses, never as the provider wrote something else.
  if (typeof status === 'string' && REDSHIFT_SERVERLESS_UNAVAILABLE_STATES.has(status)) {
    throw new ControlPlaneError(`Redshift Serverless reports the workgroup ${status}: not AVAILABLE`);
  }
  throw new ControlPlaneError('Redshift Serverless API answered without a known workgroup status');
}

/**
 * DescribeDBClusters (POST / with the AWS Query protocol: a form body, an XML reply; signed with SigV4 for
 * rds in the cluster's region): the DB cluster's status, then DescribeDBInstances: its writer instance's
 * status, or with no writer (a global database's secondary cluster) its members' until one can serve. Reads: they resume no auto-paused instance (the auto-pause guide lists what does) and bill nothing.
 */
async function readAurora(
  controlPlane: Extract<ControlPlane, { provider: 'aurora' }>,
  accessKeyId: string,
  secretAccessKey: string,
  { fetch, signal }: ControlPlaneReadOptions,
): Promise<void> {
  const credentials = awsCredentials(accessKeyId, secretAccessKey);
  const url = rdsEndpoint(controlPlane.region);
  // The schema checked it; checked again since it goes into the body.
  if (!DB_CLUSTER_IDENTIFIER.test(controlPlane.dbClusterIdentifier)) throw new ControlPlaneError('RDS DB cluster identifier is not one');
  const rds = async (body: string, action: string): Promise<string> => {
    const headers = signAwsRequest(
      { method: 'POST', url, headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' }, body },
      { credentials, region: controlPlane.region, service: 'rds', now: new Date() },
    );
    const res = await fetch(url, { method: 'POST', headers, body, signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ControlPlaneError(`RDS API answered HTTP ${res.status}${action}`);
    }
    return (await readBody(res, 'RDS')).toString('utf8');
  };
  const reply = await rds(`Action=DescribeDBClusters&Version=2014-10-31&DBClusterIdentifier=${encodeURIComponent(controlPlane.dbClusterIdentifier)}`, '');
  const statuses = xmlTexts(reply, AURORA_STATUS_PATH);
  if (!statuses) throw new ControlPlaneError('RDS API answered something other than XML');
  // One cluster was asked for: none, two, or a Status with markup in it is no answer.
  const status = statuses.length === 1 ? (statuses[0]?.trim() ?? null) : null;
  // Named only when it is one of the documented statuses, never as the provider wrote something else.
  if (status !== null && AURORA_UNAVAILABLE_STATES.has(status)) {
    throw new ControlPlaneError(`RDS reports the DB cluster ${status}: not available`);
  }
  if (status === null || !AURORA_STATES.has(status)) throw new ControlPlaneError('RDS API answered without a known DB cluster status');

  // A known status, either serving or not; anything else is no answer.
  const instanceStatus = async (id: string, what: 'writer DB instance' | 'DB instance'): Promise<string> => {
    const instanceReply = await rds(`Action=DescribeDBInstances&Version=2014-10-31&DBInstanceIdentifier=${encodeURIComponent(id)}`, ` reading ${what === 'DB instance' ? 'a' : 'the'} ${what}`);
    const instanceStatuses = xmlTexts(instanceReply, AURORA_INSTANCE_STATUS_PATH);
    if (!instanceStatuses) throw new ControlPlaneError('RDS API answered something other than XML');
    const found = instanceStatuses.length === 1 ? (instanceStatuses[0]?.trim() ?? null) : null;
    if (found === null || (!AURORA_INSTANCE_STATES.has(found) && !AURORA_INSTANCE_UNAVAILABLE_STATES.has(found))) {
      throw new ControlPlaneError(`RDS API answered without a known ${what} status`);
    }
    return found;
  };

  const members = auroraMembers(reply);
  if (members.writer !== null) {
    const writerStatus = await instanceStatus(members.writer, 'writer DB instance');
    if (AURORA_INSTANCE_STATES.has(writerStatus)) return;
    throw new ControlPlaneError(`RDS reports the writer DB instance ${writerStatus}: not available`);
  }
  // No writer: a global database's secondary cluster serves reads from its readers, so any one serving will do.
  // A reader that can't be read (one being deleted answers 404) doesn't end the check, since a later one may serve:
  // with none serving, the first such failure is the answer. A network failure or the deadline still ends it.
  let unread: ControlPlaneError | null = null;
  for (const id of members.readers) {
    try {
      if (AURORA_INSTANCE_STATES.has(await instanceStatus(id, 'DB instance'))) return;
    } catch (error) {
      if (!(error instanceof ControlPlaneError)) throw error;
      unread ??= error;
    }
  }
  if (unread) throw unread;
  throw new ControlPlaneError('RDS reports no available DB instance in the DB cluster, which has no writer: not available');
}

/**
 * The DB cluster's instances from a DescribeDBClusters reply: the writer, the one DBClusterMember with
 * IsClusterWriter true, if any, and the rest. Every member carries both fields (the API model), so a member
 * list whose counts disagree is no answer. A cluster with no instances can't serve.
 */
function auroraMembers(reply: string): { writer: string | null; readers: string[] } {
  const members = xmlTexts(reply, AURORA_MEMBER_PATH);
  const ids = xmlTexts(reply, [...AURORA_MEMBER_PATH, 'DBInstanceIdentifier']);
  const writerFlags = xmlTexts(reply, [...AURORA_MEMBER_PATH, 'IsClusterWriter']);
  if (!members || !ids || !writerFlags || ids.length !== members.length || writerFlags.length !== members.length) {
    throw new ControlPlaneError('RDS API answered without a known DB cluster writer');
  }
  const flags = writerFlags.map((flag) => flag?.trim());
  if (!flags.every((flag) => flag === 'true' || flag === 'false') || flags.filter((flag) => flag === 'true').length > 1) {
    throw new ControlPlaneError('RDS API answered without a known DB cluster writer');
  }
  if (flags.length === 0) throw new ControlPlaneError('RDS reports no DB instance in the DB cluster: not available');
  const index = flags.indexOf('true');
  // CreateDBInstance's identifier rules are CreateDBCluster's. Checked since they go into the body.
  const checked = (id: string | null | undefined, what: string): string => {
    const trimmed = id?.trim();
    if (!trimmed || !DB_CLUSTER_IDENTIFIER.test(trimmed)) throw new ControlPlaneError(`RDS API answered without a known DB cluster ${what}`);
    return trimmed;
  };
  if (index >= 0) return { writer: checked(ids[index], 'writer'), readers: [] };
  return { writer: null, readers: ids.map((id) => checked(id, 'member')) };
}

/** An IAM user's key pair, trimmed and checked before it signs anything. */
function awsCredentials(accessKeyId: string, secretAccessKey: string): { accessKeyId: string; secretAccessKey: string } {
  // A secret file often ends in a line break, which would be signed as part of the key.
  const keyId = accessKeyId.trim();
  const secret = secretAccessKey.trim();
  if (!AWS_ACCESS_KEY_ID.test(keyId) || !secret) throw new ControlPlaneError('AWS secret access key is empty, or the access key ID is not an IAM access key ID (16 to 128 letters, digits or _)');
  // Temporary credentials (STS) need their session token, which isn't configurable: AWS would answer a bare 403.
  if (keyId.startsWith('ASIA')) throw new ControlPlaneError('AWS access key ID is a temporary one, which needs a session token: use an IAM user\'s access key');
  return { accessKeyId: keyId, secretAccessKey: secret };
}

// An element tag: a name, then attributes with quoted values, then > or />.
const XML_TAG = /<(\/?)([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;

/**
 * The text of every element at `path` (local names from the root) in `xml`, or null when `xml` isn't a
 * single well-formed element tree of plain elements and text. An element there with child elements
 * reads as null. Comments, CDATA, a DOCTYPE and processing instructions past the XML declaration are
 * refused rather than read: an AWS reply has none. Entities are left as written.
 */
export function xmlTexts(xml: string, path: readonly string[]): (string | null)[] | null {
  let i = xml.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (xml.startsWith('<?xml', i)) {
    const end = xml.indexOf('?>', i);
    if (end < 0) return null;
    i = end + 2;
  }
  const stack: string[] = [];
  const found: (string | null)[] = [];
  let capture: { text: string; nested: boolean } | null = null;
  let rootSeen = false;
  const atPath = () => stack.length === path.length && stack.every((name, k) => name === path[k]);
  while (i < xml.length) {
    if (xml[i] !== '<') {
      const end = xml.indexOf('<', i);
      const text = xml.slice(i, end < 0 ? xml.length : end);
      // Text outside the root element: only whitespace.
      if (!stack.length && text.trim()) return null;
      if (capture && atPath()) capture.text += text;
      i = end < 0 ? xml.length : end;
      continue;
    }
    XML_TAG.lastIndex = i;
    const tag = XML_TAG.exec(xml);
    if (!tag) return null;
    i = XML_TAG.lastIndex;
    const [, closing, qualified, attributes, selfClosing] = tag;
    const name = qualified.slice(qualified.indexOf(':') + 1);
    if (closing) {
      if (selfClosing || attributes || stack.at(-1) !== name) return null;
      if (capture && atPath()) {
        found.push(capture.nested ? null : capture.text);
        capture = null;
      }
      stack.pop();
      continue;
    }
    // A second root element.
    if (!stack.length && rootSeen) return null;
    rootSeen = true;
    if (capture) capture.nested = true;
    stack.push(name);
    if (selfClosing) {
      if (atPath()) found.push('');
      stack.pop();
    } else if (atPath()) {
      capture = { text: '', nested: false };
    }
  }
  // Cut off before the root closed, or empty.
  return rootSeen && !stack.length ? found : null;
}

/** The reply as JSON, read up to MAX_REPLY_BYTES. A parse error is summarised: V8's quotes the text. */
async function readJson(res: Response, provider: string): Promise<unknown> {
  const text = (await readBody(res, provider)).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new ControlPlaneError(`${provider} API answered something other than JSON`);
  }
}

/** The reply's bytes, read up to MAX_REPLY_BYTES. */
async function readBody(res: Response, provider: string): Promise<Buffer> {
  if (!res.body) throw new ControlPlaneError(`${provider} API answered with no body`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ControlPlaneError(`${provider} API answered more than ${MAX_REPLY_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
