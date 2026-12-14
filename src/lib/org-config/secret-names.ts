// Client-safe (no db, no Buffer): the org secret rules shared by the server
// store (./secrets.ts) and the admin UI, so both reject the same input.
// Imports nothing: schema.ts builds SECRET_REF_PATTERN from it and has to
// stay loadable by Node's type stripping (see the note there).

/**
 * The NAME in "env:NAME" / "secret:NAME", as an unanchored regex source.
 * Looser than ORG_SECRET_NAME_PATTERN on purpose: stored configs are
 * re-validated on load, so tightening it would make a config that was valid
 * when imported unreadable. Refs never go in a URL path, so "." and ".." are
 * harmless here; a "secret:.." ref just resolves to nothing.
 */
export const SECRET_REF_NAME_SOURCE = '[A-Za-z0-9_.-]+';

const SECRET_REF_NAME_PATTERN = new RegExp(`^${SECRET_REF_NAME_SOURCE}$`);

/**
 * A name a secret can be saved under. It can't start with "." or "-": a name
 * of "." or ".." in a URL path resolves to another route
 * (/api/admin/org-secrets/.. is /api/admin).
 */
export const ORG_SECRET_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
export const ORG_SECRET_MAX_BYTES = 64 * 1024;

const SECRET_REF_PREFIX = 'secret:';

/** Prefix of the org secret Bolt's OAuth connection is stored in (src/lib/agent/tools/bolt.ts), one per org. */
export const BOLT_OAUTH_SECRET_PREFIX = 'BOLT_MCP_OAUTH.';

/**
 * Prefixes of secrets the app writes for itself, never an admin. Refused by
 * orgSecretNameError (the secrets API and UI) and SecretRefSchema (config
 * refs), and left out of the secrets list: a config ref to the Bolt connection
 * would send its access and refresh tokens to whatever apiUrl the same config
 * names, and another org could squat the name while org_secrets is keyed by
 * name alone. Case-insensitive, like the env deny list.
 */
export const RESERVED_ORG_SECRET_PREFIXES: readonly string[] = [BOLT_OAUTH_SECRET_PREFIX];

export function isReservedOrgSecretName(name: string): boolean {
  const upper = name.toUpperCase();
  return RESERVED_ORG_SECRET_PREFIXES.some((prefix) => upper.startsWith(prefix.toUpperCase()));
}

/**
 * Problem with a secret name, or null when it's valid. Never includes the
 * name: an admin who pastes the secret into the name field would otherwise
 * see it on screen, in API responses and in logs.
 */
export function orgSecretNameError(name: string): string | null {
  if (!ORG_SECRET_NAME_PATTERN.test(name)) {
    return 'Invalid secret name: use letters, digits, "_", "." or "-", starting with a letter, digit or "_"';
  }
  // Refused, not just warned about: a name is stored in plain text, shown on
  // screen and sent in the URL, so it lands in access logs.
  if (KEY_LIKE_PREFIX.test(name)) {
    return 'This looks like a key, not a name. Names are stored in plain text and shown on screen; put the key in the value field.';
  }
  if (isReservedOrgSecretName(name)) return 'This name is reserved for a connection the app manages. Choose a different one.';
  return null;
}

// Prefixes of common provider API keys and tokens (OpenAI/Stripe, GitHub,
// GitLab, Slack, AWS access key ids). Specific enough to refuse outright.
// Stripe "pk_" keys are publishable, so only the live/test forms are refused:
// a bare "pk_" is a natural prefix for a private-key name (pk_snowflake).
const KEY_LIKE_PREFIX = /^(?:sk|rk)[-_]|^pk_(?:live|test)_|^(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat)[-_]|^xox[abprs]-|^AKIA[0-9A-Z]{12}/;

/**
 * Non-blocking hint that a name may be a key, or null. Heuristic, so only a
 * warning: a long run of letters and digits with no separators, which names
 * rarely are and generated keys often are. Known key prefixes are refused by
 * orgSecretNameError instead.
 */
export function orgSecretNameWarning(name: string): string | null {
  const keyLike = name.length >= 24 && !/[_.-]/.test(name) && /\d/.test(name) && /[A-Za-z]/.test(name);
  return keyLike ? 'This looks like a key, not a name. Names are shown on screen; put the key in the value field.' : null;
}

/** Problem with a secret value, or null when it's valid. Never includes the value. */
export function orgSecretValueError(value: string): string | null {
  if (value.length === 0) return 'Secret value must not be empty';
  if (new TextEncoder().encode(value).length > ORG_SECRET_MAX_BYTES) {
    return `Secret value exceeds ${ORG_SECRET_MAX_BYTES} bytes`;
  }
  return null;
}

export function orgSecretRef(name: string): string {
  return SECRET_REF_PREFIX + name;
}

/**
 * Names of the org secrets a parsed org config references ("secret:NAME"),
 * sorted and deduplicated. Every ref field is validated against
 * SECRET_REF_PATTERN, so a whole-string match finds them without listing the
 * fields here (and picks up new ones as the schema grows).
 */
export function referencedOrgSecretNames(config: unknown): string[] {
  const names = new Set<string>();
  const walk = (value: unknown) => {
    if (typeof value === 'string') {
      if (value.startsWith(SECRET_REF_PREFIX)) {
        const name = value.slice(SECRET_REF_PREFIX.length);
        if (SECRET_REF_NAME_PATTERN.test(name)) names.add(name);
      }
    } else if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(walk);
    }
  };
  walk(config);
  return [...names].sort();
}
