import { MotherDuckSettingsSchema } from '../settings/motherduck.ts';
import { defineConnectionForm } from './form.ts';

export const motherDuckForm = defineConnectionForm({
  type: 'motherduck',
  settingsSchema: MotherDuckSettingsSchema,
  fields: [
    {
      key: 'host',
      label: 'Endpoint',
      kind: 'text',
      placeholder: 'pg.us-east-1-aws.motherduck.com',
      help: "MotherDuck's Postgres endpoint for your region. SELECT * FROM md_user_info() in the MotherDuck UI shows the region.",
    },
    { key: 'database', label: 'Database', kind: 'text', placeholder: 'analytics', help: 'The one MotherDuck database to answer from.' },
    { key: 'schemas', label: 'Schemas', kind: 'text', placeholder: 'main', help: 'Schemas in the database the agent may answer from, as duckdb_schemas() lists them.' },
    { key: 'auth.mode', label: 'Sign in with', kind: 'select', optionLabels: { token: 'Access token' }, help: 'How the connection signs in.' },
    {
      key: 'auth.tokenKind',
      label: 'Token kind',
      kind: 'select',
      optionLabels: { 'read-scaling': 'Read scaling (recommended)', 'read-write': 'Read/write' },
      help: 'Read-scaling tokens use read-only replicas, which can lag by minutes. A read/write token can change data.',
    },
    { key: 'auth.secretRef', label: 'Access token', kind: 'secret', help: 'The MotherDuck access token, stored as an org secret.' },
  ],
  // No paste covered yet (none is known for MotherDuck).
  parse: () => null,
});
