import { isFieldShown, type ConnectionFormDefinition, type ConnectionFormField, type FormValues } from './form.ts';

// Settings → Databases (W.10) stores a secret typed into a
// connection's form as an org secret, named after the connection and the
// field: connection "marketing"'s BigQuery key is DB_MARKETING_KEY. Same import
// rules as ./form.ts: the browser shows the name before saving.

// auth.secretRef holds a different thing per sign-in mode.
const AUTH_SECRET_BY_MODE: Record<string, string> = {
  password: 'PASSWORD',
  pat: 'TOKEN',
  token: 'TOKEN',
  keypair: 'PRIVATE_KEY',
  'service-account-json': 'KEY',
  'oauth-m2m': 'OAUTH_SECRET',
};

/** The form's secret fields shown for `values`: the ones a typed value can fill. */
export function shownSecretFields(form: ConnectionFormDefinition, values: FormValues): ConnectionFormField[] {
  return form.fields.filter((field) => field.kind === 'secret' && isFieldShown(field, values));
}

/** "caRef" → "CA", "privateKeyPassphraseRef" → "PRIVATE_KEY_PASSPHRASE". */
function suffixOf(fieldKey: string): string {
  const last = fieldKey.split('.').pop()!.replace(/Ref$/, '');
  return last.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

/**
 * The org secret a value typed into `fieldKey` of connection `id` is stored
 * under: DB_<ID>_<WHAT>, e.g. DB_APP_DB_PASSWORD. `values` gives the sign-in
 * mode, which says what auth.secretRef holds.
 */
export function connectionSecretName(id: string, fieldKey: string, values: FormValues): string {
  const mode = values['auth.mode'];
  const what = fieldKey === 'auth.secretRef' && typeof mode === 'string' && AUTH_SECRET_BY_MODE[mode] ? AUTH_SECRET_BY_MODE[mode] : suffixOf(fieldKey);
  return `DB_${id.toUpperCase()}_${what}`;
}
