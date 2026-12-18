import ReactMarkdown from 'react-markdown';
import type { FormValues } from '@/lib/warehouse/forms';
import { setupGuideFor } from '@/lib/warehouse/guides';
import type { ConnectionType } from '@/lib/warehouse/settings';
import { MARKDOWN_COMPONENTS } from './markdown-components';

// Only link to fixed documentation URLs, never to text from a connection string.
const SOURCES = {
  postgres: {
    name: 'PostgreSQL',
    href: 'https://www.postgresql.org/docs/current/libpq-connect.html',
    instructions: 'Find the host, port and database in your provider’s connection settings. Use a read-only login. If you have a connection string, paste it below and choose Fill in. Check the user before testing.',
  },
  snowflake: {
    name: 'Snowflake account details',
    href: 'https://docs.snowflake.com/en/user-guide/admin-account-identifier',
    instructions: 'In Snowsight, open the account menu → View account details. Copy the account identifier, not the web address. Use a service user with a read-only role. Pick the warehouse that runs your reports, the database and the schema that groups its tables. Match Sign in with to your credential.',
  },
  bigquery: {
    name: 'BigQuery datasets',
    href: 'https://cloud.google.com/bigquery/docs/datasets-intro',
    instructions: 'In BigQuery Explorer, open the dataset → Details. Copy the dataset ID and location. Use the billing project ID and a service account key from IAM & Admin → Service Accounts. The project name is not its ID.',
  },
  databricks: {
    name: 'Databricks connection details',
    href: 'https://docs.databricks.com/aws/en/integrations/compute-details',
    instructions: 'Open SQL Warehouses → your warehouse → Connection details. Copy Server hostname into Workspace host and copy HTTP path. Find the catalog and schemas in Catalog Explorer. Use a token or service principal with read-only access.',
  },
  clickhouse: {
    name: 'ClickHouse Cloud',
    href: 'https://clickhouse.com/docs/products/cloud/getting-started/cloud-get-started',
    instructions: 'Open your service → Connect. Choose HTTPS and copy the URL including its port, not the native connection address. Use the database names and a read-only user and password.',
  },
  motherduck: {
    name: 'MotherDuck tokens',
    href: 'https://motherduck.com/docs/key-tasks/authenticating-and-connecting-to-motherduck/authenticating-to-motherduck/',
    instructions: 'In MotherDuck, open Settings → Access Tokens. Use a read-scaling token and the Postgres endpoint for your region. Copy the database and schema names from the sidebar. Do not paste the token into the endpoint.',
  },
  redshift: {
    name: 'Redshift connection details',
    href: 'https://docs.aws.amazon.com/redshift/latest/mgmt/connecting-to-cluster.html',
    instructions: 'In the Redshift console, open your cluster or workgroup. Copy the endpoint host and port into separate fields. Use the database name, reporting schemas and a read-only login.',
  },
  mysql: {
    name: 'MySQL connections',
    href: 'https://dev.mysql.com/doc/refman/8.4/en/connecting.html',
    instructions: 'In your hosting dashboard, open the database → connection details. Copy the host, port and database name. Use a read-only database login, not your hosting account password.',
  },
} satisfies Record<Exclude<ConnectionType, 'spreadsheet'>, { name: string; href: string; instructions: string }>;

export function ConnectionHelp({ type }: { type: ConnectionType }) {
  if (type === 'spreadsheet') return null;
  const { name, href, instructions } = SOURCES[type];
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <h3 className="font-medium">Where do I find these details?</h3>
      {type === 'postgres' && (
        <p>
          <a className="underline" href="https://supabase.com/docs/guides/database/connecting-to-postgres" target="_blank" rel="noreferrer">Supabase</a>:
          open your project → Connect → Session pooler. Use the host, port and database shown together. Use the full pooler username
          for your read-only role and its database password, not your Supabase login or API key.
        </p>
      )}
      <p>
        {instructions}{' '}
        <a className="underline" href={href} target="_blank" rel="noreferrer">{name} guide</a>
      </p>
    </div>
  );
}

/**
 * The engine's setup guide, its SQL naming what the form holds so
 * far: beside the Connect fields, or folded under them on a narrow screen.
 * Links and images show as their text, since the guide quotes what was typed.
 */
export function ConnectionSetupGuide({ type, values, folded }: { type: ConnectionType; values: FormValues; folded: boolean }) {
  const guide = (
    <ReactMarkdown components={MARKDOWN_COMPONENTS} disallowedElements={['a', 'img']} unwrapDisallowed>
      {setupGuideFor(type, values)}
    </ReactMarkdown>
  );
  if (folded) {
    return (
      <details aria-label="Setup guide" className="rounded-md border p-3 [&_pre]:break-words [&_pre]:whitespace-pre-wrap">
        <summary className="cursor-pointer text-sm font-medium">Setup guide: create a read-only user</summary>
        {guide}
      </details>
    );
  }
  return (
    <aside aria-label="Setup guide" className="max-h-[36rem] min-w-0 overflow-y-auto rounded-md border p-4 [&_pre]:break-words [&_pre]:whitespace-pre-wrap">
      {guide}
    </aside>
  );
}
