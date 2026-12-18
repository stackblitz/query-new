import { PostgresSettingsSchema } from '../settings/postgres.ts';
import { defineConnectionForm, type PastedConnection } from './form.ts';
import { parseUrl, pathDatabase, sslModeOf, withSecret } from './paste.ts';
import { PASSWORD_AUTH, SSL_MODE_LABELS } from './shared.ts';

/** A postgres:// or postgresql:// URL (Supabase, Neon, RDS, ...): host, port, database, user and sslmode; the password is the secret. */
export function parsePostgresUrl(pasted: string): PastedConnection | null {
  const url = parseUrl(pasted, ['postgres', 'postgresql']);
  if (!url) return null;
  const values = { host: url.host, port: url.port, database: pathDatabase(url), user: url.user, 'ssl.mode': sslModeOf(url, ['disable', 'require', 'verify-full']) };
  return withSecret(values, url.password);
}

export const postgresForm = defineConnectionForm({
  type: 'postgres',
  settingsSchema: PostgresSettingsSchema,
  fields: [
    { key: 'host', label: 'Host', kind: 'text', placeholder: 'db.example.com', help: 'Host name or IP address of the server.' },
    { key: 'port', label: 'Port', kind: 'number', placeholder: '5432', help: 'TCP port.' },
    { key: 'database', label: 'Database', kind: 'text', placeholder: 'analytics', help: 'The database to connect to.' },
    { key: 'user', label: 'User', kind: 'text', placeholder: 'query_reader', help: 'A read-only login role (see the setup guide).' },
    { key: 'schemas', label: 'Schemas', kind: 'text', placeholder: 'public', help: 'Where your tables live. Often public for Supabase or Neon. Press Enter after each name.' },
    { key: 'ssl.mode', label: 'TLS', kind: 'select', optionLabels: SSL_MODE_LABELS, help: 'Whether to encrypt, and whether to check the certificate.' },
    {
      key: 'ssl.caRef',
      label: 'CA certificate',
      kind: 'secret',
      showWhen: { key: 'ssl.mode', in: ['verify-full'] },
      help: 'The CA certificate (PEM) for a private CA, such as the RDS bundle. Without it the system CAs apply.',
    },
    ...PASSWORD_AUTH,
  ],
  pasteHint: 'A postgres:// or postgresql:// URL, e.g. postgres://user:password@db.example.com:5432/analytics?sslmode=require',
  parse: parsePostgresUrl,
});
