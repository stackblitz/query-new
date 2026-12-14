import { z } from 'zod';
import { SecretRefSchema } from '../../org-config/secret-ref.ts';
import type { ConnectionType } from './spec.ts';

// A connection's control plane: the provider API /api/health reads
// a serverless engine's compute state from, since a connection or a query
// would start billed compute. Same import rules as spec.ts: zod and .ts
// siblings only. The reader is src/lib/warehouse/control-plane.ts.

// Neon's own pattern for both ids (its OpenAPI spec). They go into the request path.
const NEON_ID = /^[a-z0-9-]{1,60}$/;

const NeonControlPlaneSchema = z.strictObject({
  provider: z.literal('neon').describe('Neon: the compute endpoint\'s state from the Neon API (console.neon.tech). PostgreSQL connections only.'),
  // The API host is fixed, so an env: ref (deployment's own org only, as resolveSecretRef enforces) is sent nowhere else.
  apiKeyRef: SecretRefSchema.describe('Secret reference holding a Neon API key that can read the project. Sent only to console.neon.tech.'),
  projectId: z.string().regex(NEON_ID, 'A Neon project id: lowercase letters, digits and -, e.g. "shiny-wind-028834"').describe('The Neon project id, e.g. "shiny-wind-028834" (Project settings).'),
  endpointId: z
    .string()
    .regex(NEON_ID, 'A Neon compute endpoint id: lowercase letters, digits and -, e.g. "ep-little-smoke-851426"')
    .refine((id) => id.startsWith('ep-'), 'A Neon compute endpoint id starts with "ep-"')
    .describe('The compute endpoint id, e.g. "ep-little-smoke-851426": the first label of the connection\'s host, without "-pooler".'),
});

// ClickHouse Cloud's organization and service ids are UUIDs (its OpenAPI spec). They go into the request path.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ClickHouseCloudControlPlaneSchema = z.strictObject({
  provider: z.literal('clickhouse-cloud').describe('ClickHouse Cloud: the service\'s state from the ClickHouse Cloud API (api.clickhouse.cloud). ClickHouse connections only.'),
  // Basic auth with the key ID and key secret. The API host is fixed, so an env: ref is sent nowhere else.
  keyIdRef: SecretRefSchema.describe('Secret reference holding the key ID of a ClickHouse Cloud API key with control-plane:service:view on the service. Sent only to api.clickhouse.cloud.'),
  keySecretRef: SecretRefSchema.describe('Secret reference holding that API key\'s key secret. Sent only to api.clickhouse.cloud.'),
  organizationId: z
    .string()
    .regex(UUID, 'A ClickHouse Cloud organization id: a UUID, e.g. "4a1b2c3d-1111-4222-8333-444455556666"')
    .describe('The organization id, a UUID (Organization details in the ClickHouse Cloud console).'),
  serviceId: z
    .string()
    .regex(UUID, 'A ClickHouse Cloud service id: a UUID, e.g. "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff"')
    .describe('The service id, a UUID (the service\'s Settings in the ClickHouse Cloud console).'),
});

// AWS's commercial, GovCloud and China partitions (their region patterns in the AWS SDK's partitions.json).
// The API host is built from it, so it names nothing but a region.
export const AWS_REGION = /^(?:(?:us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-\d{1,2}|us-gov-[a-z]+-\d{1,2}|cn-[a-z]+-\d{1,2})$/;
// Redshift Serverless's own pattern and length for a workgroup name (its API model). It goes into the request body.
const WORKGROUP_NAME = /^[a-z0-9-]{3,64}$/;

const RedshiftServerlessControlPlaneSchema = z.strictObject({
  provider: z
    .literal('redshift-serverless')
    .describe('Redshift Serverless: the workgroup\'s status from the Redshift Serverless API (GetWorkgroup at redshift-serverless.<region>.amazonaws.com). Redshift connections only.'),
  // The request is signed (SigV4) with the key pair. The API host is fixed by the region, so an env: ref is sent nowhere else.
  accessKeyIdRef: SecretRefSchema.describe('Secret reference holding the access key ID of an IAM user\'s access key (long-term, AKIA...: temporary credentials are not supported) allowed redshift-serverless:GetWorkgroup on the workgroup. Sent only to the Redshift Serverless API.'),
  secretAccessKeyRef: SecretRefSchema.describe('Secret reference holding that access key\'s secret access key. It signs the request and is never sent.'),
  region: z
    .string()
    .regex(AWS_REGION, 'An AWS region, e.g. "us-east-1"')
    .describe('The workgroup\'s AWS region, e.g. "us-east-1": the third label of the connection\'s host. The API host is redshift-serverless.<region>.amazonaws.com (.com.cn in China).'),
  workgroupName: z
    .string()
    .regex(WORKGROUP_NAME, 'A Redshift Serverless workgroup name: 3 to 64 lowercase letters, digits and -, e.g. "analytics"')
    .describe('The workgroup name, e.g. "analytics": the first label of the connection\'s host.'),
});

// CreateDBCluster's rules for an Aurora DB cluster identifier (RDS API reference): 1 to 63 letters, digits
// or hyphens, a letter first, no trailing or double hyphen. Stored lower-cased; DescribeDBClusters ignores case.
// It goes into the request body.
export const DB_CLUSTER_IDENTIFIER = /^(?=.{1,63}$)[A-Za-z](?:-?[A-Za-z0-9])*$/;

const AuroraControlPlaneSchema = z.strictObject({
  provider: z
    .literal('aurora')
    .describe('Aurora (Serverless v2 with auto-pause, or any Aurora cluster): the DB cluster\'s status, then its writer instance\'s, or with no writer (a global database\'s secondary cluster) whether any of its instances is available, from the RDS API (DescribeDBClusters and DescribeDBInstances at rds.<region>.amazonaws.com). PostgreSQL and MySQL connections only.'),
  // The request is signed (SigV4) with the key pair. The API host is fixed by the region, so an env: ref is sent nowhere else.
  accessKeyIdRef: SecretRefSchema.describe('Secret reference holding the access key ID of an IAM user\'s access key (long-term, AKIA...: temporary credentials are not supported) allowed rds:DescribeDBClusters on the cluster and rds:DescribeDBInstances on its instances. Sent only to the RDS API.'),
  secretAccessKeyRef: SecretRefSchema.describe('Secret reference holding that access key\'s secret access key. It signs the request and is never sent.'),
  region: z
    .string()
    .regex(AWS_REGION, 'An AWS region, e.g. "us-east-1"')
    .describe('The cluster\'s AWS region, e.g. "us-east-1": the label before rds.amazonaws.com in the connection\'s host. The API host is rds.<region>.amazonaws.com (.com.cn in China).'),
  dbClusterIdentifier: z
    .string()
    .regex(DB_CLUSTER_IDENTIFIER, 'An Aurora DB cluster identifier: 1 to 63 letters, digits and -, starting with a letter, without a trailing or double -, e.g. "analytics-cluster"')
    .describe('The DB cluster identifier, e.g. "analytics-cluster": the first label of the connection\'s host (the cluster endpoint, <cluster>.cluster-<id>.<region>.rds.amazonaws.com). Not an ARN.'),
});

export const ControlPlaneSchema = z
  .discriminatedUnion('provider', [NeonControlPlaneSchema, ClickHouseCloudControlPlaneSchema, RedshiftServerlessControlPlaneSchema, AuroraControlPlaneSchema])
  .describe(
    'Where /api/health reads this connection\'s compute state instead of connecting to it, which would start billed compute (Neon scaled to zero, an idle ClickHouse Cloud service, Redshift Serverless billed per query, Aurora Serverless v2 auto-paused). Read without waking the compute; the reply never reaches the health response. Unset: such a connection is skipped. Only the default connection is checked.',
  );

export type ControlPlane = z.infer<typeof ControlPlaneSchema>;
export type ControlPlaneProvider = ControlPlane['provider'];

/** The engines each provider's control plane can serve. */
export const CONTROL_PLANE_ENGINES: { readonly [P in ControlPlaneProvider]: readonly ConnectionType[] } = {
  neon: ['postgres'],
  'clickhouse-cloud': ['clickhouse'],
  'redshift-serverless': ['redshift'],
  aurora: ['postgres', 'mysql'],
};

/** The secret references in `controlPlane` by role, as readControlPlane takes their values. */
export function controlPlaneSecretRefs(controlPlane: ControlPlane): Record<string, string> {
  switch (controlPlane.provider) {
    case 'neon':
      return { apiKey: controlPlane.apiKeyRef };
    case 'clickhouse-cloud':
      return { keyId: controlPlane.keyIdRef, keySecret: controlPlane.keySecretRef };
    case 'redshift-serverless':
    case 'aurora':
      return { accessKeyId: controlPlane.accessKeyIdRef, secretAccessKey: controlPlane.secretAccessKeyRef };
  }
}
