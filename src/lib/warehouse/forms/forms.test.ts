import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CONNECTION_SPECS, CONNECTION_TYPES, type ConnectionType } from '../settings';
import {
  CONNECTION_FORMS,
  defineConnectionForm,
  formValuesToSettings,
  initialFormValues,
  isFieldShown,
  settingsKeys,
  settingsToFormValues,
  type ConnectionFormDefinition,
  type FormValues,
} from '.';

// Valid settings for each engine, every optional key set where its condition allows.
const SAMPLES: { [T in ConnectionType]: Record<string, unknown>[] } = {
  spreadsheet: [{ sheetRef: 'secret:DB_SALES_SHEET' }],
  snowflake: [
    { account: 'acme-xy12345', username: 'SVC_QUERY', warehouse: 'WH', database: 'DB', schema: 'S', role: 'R', auth: { mode: 'keypair', secretRef: 'secret:sf-key', privateKeyPassphraseRef: 'secret:sf-pass' }, runAs: 'service' },
    { account: 'xy12345.us-east-1', username: 'U', warehouse: 'WH', database: 'DB', schema: 'S', auth: { mode: 'pat', secretRef: 'env:SNOWFLAKE_TOKEN' }, runAs: 'service' },
  ],
  postgres: [
    { host: 'db.example.com', port: 6543, database: 'app', user: 'reader', schemas: ['public', 'marts'], ssl: { mode: 'verify-full', caRef: 'secret:pg-ca' }, auth: { mode: 'password', secretRef: 'secret:pg-pass' } },
    { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], ssl: { mode: 'disable' }, auth: { mode: 'password', secretRef: 'secret:pg-pass' } },
  ],
  redshift: [
    { host: 'a.b.us-east-1.redshift.amazonaws.com', port: 5439, database: 'prod', user: 'reader', schemas: ['public', 'spectrum'], ssl: { mode: 'verify-full', caRef: 'secret:rs-ca' }, auth: { mode: 'password', secretRef: 'secret:rs-pass' } },
  ],
  bigquery: [
    { projectId: 'acme-analytics', location: 'US', datasets: ['marts', 'other-project.raw'], maximumBytesBilled: 1024, auth: { mode: 'service-account-json', secretRef: 'secret:bq-key' } },
  ],
  databricks: [
    { host: 'dbc-1234abcd-5678.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc123', catalog: 'main', schemas: ['analytics'], auth: { mode: 'oauth-m2m', clientId: 'sp-1', secretRef: 'secret:dbx-oauth' } },
    { host: 'adb-1.2.azuredatabricks.net', httpPath: '/sql/1.0/endpoints/abc123', catalog: 'main', schemas: ['a', 'b'], auth: { mode: 'pat', secretRef: 'secret:dbx-pat' } },
  ],
  clickhouse: [
    { url: 'https://ch.example.com:8443', databases: ['analytics'], username: 'reader', auth: { mode: 'password', secretRef: 'secret:ch-pass' }, tls: { caRef: 'secret:ch-ca' }, maxBytesToRead: 1e9, maxRowsToRead: 1e6 },
  ],
  motherduck: [
    { host: 'pg.eu-central-1-aws.motherduck.com', database: 'analytics', schemas: ['main', 'marts'], auth: { mode: 'token', tokenKind: 'read-write', secretRef: 'secret:md-token' } },
  ],
  mysql: [
    { flavor: 'mariadb', host: 'db.example.com', port: 3307, databases: ['app'], user: 'reader', ssl: { mode: 'verify-full', caRef: 'secret:my-ca' }, auth: { mode: 'password', secretRef: 'secret:my-pass' } },
  ],
};

const forms = CONNECTION_TYPES.map((type) => [type, CONNECTION_FORMS[type] as ConnectionFormDefinition] as const);

// Loaded once while the file is collected: the adapters' module graphs (Snowflake's alone takes seconds) would
// otherwise count against one test's time limit.
const adapters = await Promise.all(CONNECTION_TYPES.map((type) => import(`../adapters/${type}.ts`)));

describe('connection forms', () => {
  it('has one per engine, on its adapter too', () => {
    expect(Object.keys(CONNECTION_FORMS)).toEqual([...CONNECTION_TYPES]);
    CONNECTION_TYPES.forEach((type, i) => {
      const adapter = Object.values(adapters[i]).find((v): v is { type: string; form: unknown } => typeof v === 'object' && v !== null && (v as { type?: unknown }).type === type && 'form' in v);
      expect(adapter?.form, type).toBe(CONNECTION_FORMS[type]);
    });
  });

  it.each(forms)('%s: validates with the connection settings schema itself', (type, form) => {
    const settings: z.ZodObject = CONNECTION_SPECS[type].settingsSchema;
    expect(form.settingsSchema).toBe(settings);
    if (type === 'snowflake') {
      // The form adds only its account rule (SnowflakeAccountFormSchema): every other key is the settings' own.
      const shape = (form.schema as z.ZodObject).shape;
      for (const key of Object.keys(settings.shape)) if (key !== 'account') expect(shape[key], key).toBe(settings.shape[key]);
      expect(Object.keys(shape)).toEqual(Object.keys(settings.shape));
    } else {
      expect(form.schema).toBe(settings);
    }
  });

  it.each(forms)('%s: covers every settings key, and only those', (_type, form) => {
    expect(form.fields.map((f) => f.key).sort()).toEqual(settingsKeys(form.settingsSchema).sort());
  });

  it.each(forms)('%s: each field validates with the schema node at its key', (type, form) => {
    for (const sample of SAMPLES[type]) {
      const values = settingsToFormValues(form, sample);
      for (const field of form.fields) {
        if (values[field.key] === undefined) continue;
        expect(field.schema.safeParse(values[field.key]).success, field.key).toBe(true);
      }
    }
  });

  it.each(forms)('%s: kinds and options match the schema', (_type, form) => {
    for (const field of form.fields) {
      const accepts = (v: unknown) => field.schema.safeParse(field.list ? [v] : v).success;
      // Secret references only, as today: a secret field refuses an inline value, and every field that does is a secret field.
      const refsOnly = accepts('secret:DB_SALES_SHEET') && !accepts('hunter2');
      expect(field.kind === 'secret', field.key).toBe(refsOnly);
      if (field.kind === 'number') expect(accepts(1) && !accepts('1'), field.key).toBe(true);
      if (field.kind === 'select') {
        expect(field.options?.length, field.key).toBeGreaterThan(0);
        for (const option of field.options!) {
          expect(accepts(option.value), `${field.key}=${option.value}`).toBe(true);
          expect(option.label, `${field.key}=${option.value} has a label`).not.toBe(option.value);
        }
        expect(accepts('not-an-option'), field.key).toBe(false);
      } else {
        expect(field.options, field.key).toBeUndefined();
      }
      expect(field.help.length, `${field.key} help`).toBeGreaterThan(0);
    }
  });

  it.each(forms)('%s: defaults are the schema\'s, and validate', (_type, form) => {
    for (const field of form.fields) {
      const fromSchema = field.schema.safeParse(undefined);
      if (field.default === undefined) continue;
      expect(fromSchema.success && fromSchema.data, field.key).toEqual(field.default);
      expect(field.schema.safeParse(field.default).success, field.key).toBe(true);
      expect(field.required, field.key).toBe(false);
    }
  });

  it.each(forms)('%s: a new form holds defaults and sole options, and saving it names every other required field', (_type, form) => {
    const values = initialFormValues(form);
    for (const field of form.fields) {
      const sole = field.required && field.default === undefined && field.options?.length === 1 ? field.options[0].value : undefined;
      expect(values[field.key], field.key).toEqual(field.default ?? sole);
    }
    const result = formValuesToSettings(form, values);
    expect(result.success).toBe(false);
    if (result.success) return;
    const required = form.fields.filter((f) => f.required && isFieldShown(f, values) && values[f.key] === undefined).map((f) => f.key);
    expect(Object.keys(result.errors).sort()).toEqual(required.sort());
    // Every defaulted field validated: none of them is in errors.
    for (const field of form.fields) if (field.default !== undefined) expect(result.errors[field.key], field.key).toBeUndefined();
  });

  it.each(forms)('%s: round-trips settings → form → settings', (type, form) => {
    for (const sample of SAMPLES[type]) {
      const settings = form.schema.parse(sample);
      const result = formValuesToSettings(form, settingsToFormValues(form, settings));
      expect(result).toEqual({ success: true, settings });
    }
  });

  it.each(forms)('%s: round-trips form → settings → form', (type, form) => {
    for (const sample of SAMPLES[type]) {
      const values: FormValues = { ...initialFormValues(form), ...settingsToFormValues(form, sample) };
      // A value typed into a field that's then hidden is dropped, not saved.
      const shown = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, isFieldShown(form.fields.find((f) => f.key === k)!, values) ? v : undefined]));
      const result = formValuesToSettings(form, values);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(settingsToFormValues(form, result.settings)).toEqual(shown);
    }
  });
});

describe('formValuesToSettings', () => {
  it('drops a hidden field instead of failing the save (a passphrase left from keypair mode)', () => {
    const form = CONNECTION_FORMS.snowflake as ConnectionFormDefinition;
    const values = settingsToFormValues(form, SAMPLES.snowflake[0]);
    const result = formValuesToSettings(form, { ...values, 'auth.mode': 'password' });
    expect(result.success && result.settings).toMatchObject({ auth: { mode: 'password', secretRef: 'secret:sf-key' } });
    expect(result.success && (result.settings as { auth: object }).auth).not.toHaveProperty('privateKeyPassphraseRef');
  });

  it("shows a union variant's own field only for that variant", () => {
    const clientId = CONNECTION_FORMS.databricks.fields.find((f) => f.key === 'auth.clientId')!;
    expect(clientId.showWhen).toEqual({ key: 'auth.mode', in: ['oauth-m2m'] });
    expect(clientId.required).toBe(true);
    expect(CONNECTION_FORMS.databricks.fields.find((f) => f.key === 'auth.mode')!.options!.map((o) => o.value)).toEqual(['pat', 'oauth-m2m']);
  });

  it('reports errors by field: a list item and an object-level refinement land on their fields', () => {
    const bq = formValuesToSettings(CONNECTION_FORMS.bigquery as ConnectionFormDefinition, { ...settingsToFormValues(CONNECTION_FORMS.bigquery, SAMPLES.bigquery[0]), datasets: ['ok', 'bad name'] });
    expect(bq.success === false && Object.keys(bq.errors)).toEqual(['datasets']);
    const ch = formValuesToSettings(CONNECTION_FORMS.clickhouse as ConnectionFormDefinition, { ...settingsToFormValues(CONNECTION_FORMS.clickhouse, SAMPLES.clickhouse[0]), url: 'http://ch.example.com:8123' });
    expect(ch.success === false && ch.errors).toEqual({ 'tls.caRef': ['tls.caRef is only used with an https:// url'] });
  });

  it.each(['postgres', 'redshift', 'mysql'] as const)("%s: keeps a stored CA reference whose ssl.mode is the schema's default", (type) => {
    const form = CONNECTION_FORMS[type] as ConnectionFormDefinition;
    const { ssl: _ssl, ...rest } = SAMPLES[type][0];
    const stored: Record<string, unknown> = { ...rest, ssl: { caRef: 'secret:ca' } };
    expect(settingsToFormValues(form, stored)['ssl.mode']).toBe('verify-full');
    expect(formValuesToSettings(form, settingsToFormValues(form, stored))).toMatchObject({ success: true, settings: { ssl: { mode: 'verify-full', caRef: 'secret:ca' } } });
    // Stored settings the schema refuses (no host) keep it too, and saving names only the broken field.
    const { host: _host, ...hostless } = stored;
    expect(settingsToFormValues(form, hostless)).toMatchObject({ 'ssl.mode': 'verify-full', 'ssl.caRef': 'secret:ca' });
    const result = formValuesToSettings(form, { ...settingsToFormValues(form, hostless), host: 'db.example.com' });
    expect(result).toMatchObject({ success: true, settings: { ssl: { mode: 'verify-full', caRef: 'secret:ca' } } });
  });

  it('refuses an inline secret in a secret field', () => {
    const form = CONNECTION_FORMS.postgres as ConnectionFormDefinition;
    const result = formValuesToSettings(form, { ...settingsToFormValues(form, SAMPLES.postgres[0]), 'auth.secretRef': 'hunter2' });
    expect(result.success === false && Object.keys(result.errors)).toEqual(['auth.secretRef']);
  });
});

describe('Snowflake form', () => {
  const viaDatabases = (settings: Record<string, unknown>) =>
    formValuesToSettings(CONNECTION_FORMS.snowflake as ConnectionFormDefinition, settingsToFormValues(CONNECTION_FORMS.snowflake, settings)).success;
  const { runAs: _runAs, ...base } = SAMPLES.snowflake[0];

  it.each(['acme-xy12345', 'xy12345.us-east-1', 'xy12345.us-east-2.aws', 'acme_corp-main'])('accepts account %j', (account) => {
    expect(viaDatabases({ ...base, account })).toBe(true);
  });

  it.each(['https://acme.snowflakecomputing.com', 'acme-xy12345.snowflakecomputing.com', 'evil.example.com/x#', 'acme@evil', 'acme:443', '-acme', ' ', ''])(
    'refuses account %j',
    (account) => {
      expect(viaDatabases({ ...base, account })).toBe(false);
    },
  );

  it.each([
    [{ auth: { mode: 'password', secretRef: 'secret:p' } }, true],
    [{ auth: { mode: 'keypair', secretRef: 'secret:k', privateKeyPassphraseRef: 'secret:kp' } }, true],
    [{ auth: { mode: 'pat', secretRef: 'plain-token' } }, false],
    [{ auth: { mode: 'pat', secretRef: 'env:DATABASE_URL' } }, false],
    [{ username: '' }, false],
    [{ role: undefined }, true],
  ])('takes %j: %s', (change, accepted) => {
    expect(viaDatabases({ ...base, ...change })).toBe(accepted);
  });
});

describe('defineConnectionForm', () => {
  it('refuses a key the settings schema lacks', () => {
    expect(() =>
      defineConnectionForm({ type: 'postgres', settingsSchema: CONNECTION_SPECS.postgres.settingsSchema, fields: [{ key: 'auth.token', label: 'T', kind: 'secret', help: 'h' }], parse: () => null }),
    ).toThrow('"auth.token" is not a settings key');
  });
});
