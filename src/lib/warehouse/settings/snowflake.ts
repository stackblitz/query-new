import { z } from 'zod';
import { SecretRefSchema } from '../../org-config/secret-ref.ts';
import type { ConnectionSpec } from './spec.ts';

const nonEmpty = z.string().trim().min(1);

// The SDK's own rule for an account (it builds <account>.snowflakecomputing.com
// from it): no scheme, user:password@, port or path, which would keep a
// pasted URL's password in org.yaml.
const ACCOUNT_PATTERN = /^\w+([.-]\w+)*$/;

/** A Snowflake connection's settings: org.yaml's `warehouse` section is these plus `type: snowflake`. */
export const SnowflakeSettingsSchema = z.strictObject({
  account: nonEmpty
    .regex(ACCOUNT_PATTERN, 'Use the account identifier (e.g. "acme-xy12345" or "xy12345.us-east-1"), not a URL.')
    .describe('Snowflake account identifier, e.g. "acme-xy12345".'),
  username: nonEmpty.describe('Service user the app connects as.'),
  warehouse: nonEmpty,
  database: nonEmpty.describe('Connection default database.'),
  schema: nonEmpty.describe('Connection default schema.'),
  role: nonEmpty.optional().describe("Role the connection uses. Unset = the user's default role."),
  auth: z.strictObject({
    mode: z
      .enum(['pat', 'password', 'keypair'])
      .describe('pat = programmatic access token, keypair = RSA private key (JWT auth).'),
    secretRef: SecretRefSchema.describe('The token, password or private key for the chosen mode. A private key is PEM, PKCS#8 or PKCS#1, with its line breaks.'),
    privateKeyPassphraseRef: SecretRefSchema.optional().describe('Passphrase of an encrypted private key. keypair mode only.'),
  }).superRefine((auth, ctx) => {
    if (auth.privateKeyPassphraseRef && auth.mode !== 'keypair') {
      ctx.addIssue({ code: 'custom', path: ['privateKeyPassphraseRef'], message: 'Only valid with mode "keypair"' });
    }
  }),
  runAs: z.literal('service').default('service').describe('Whose Snowflake identity queries run as. "service" (the only option today): every query runs as the user above, whoever asks.'),
});

export type SnowflakeSettings = z.infer<typeof SnowflakeSettingsSchema>;

/** `account` as saved before ACCOUNT_PATTERN: what a read of a stored version still takes (loader.ts). Saving takes SnowflakeSettingsSchema. */
export const StoredSnowflakeSettingsSchema = SnowflakeSettingsSchema.safeExtend({ account: nonEmpty });

export const snowflakeConnection = {
  type: 'snowflake',
  label: 'Snowflake',
  settingsSchema: SnowflakeSettingsSchema,
  storedSettingsSchema: StoredSnowflakeSettingsSchema,
  /** `secret`: the token, password or private key (auth.secretRef); `passphrase`: an encrypted key's (keypair only). */
  secretRefs: (settings) => {
    const { secretRef, privateKeyPassphraseRef } = settings.auth;
    return { secret: secretRef, ...(settings.auth.mode === 'keypair' && privateKeyPassphraseRef && { passphrase: privateKeyPassphraseRef }) };
  },
  // <account>.snowflakecomputing.com, built by the SDK from a subdomain-shaped account; a PrivateLink account resolves to private addresses by design.
  host: () => null,
  hostKey: null,
} satisfies ConnectionSpec<typeof SnowflakeSettingsSchema>;
