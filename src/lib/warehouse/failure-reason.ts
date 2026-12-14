// What a failing connection's stored error code (connection_state's
// last_query_error, storedErrorCode: the adapter's errorCode, never the
// message) means, in words, for the failing banner in Settings → Databases and
// the admins' notification (W.12). Pure, so the list (client) and the
// notifier (server) say the same.

const NETWORK: Record<string, string> = {
  ECONNREFUSED: 'connection refused',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'host not found',
  ETIMEDOUT: 'connection timed out',
  ECONNRESET: 'connection reset',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'host unreachable',
};

const CREDENTIALS_REJECTED = 'credentials rejected';
const ACCESS_DENIED = 'access denied';

/** The words for `code`, or undefined when it has none. */
function words(code: string): string | undefined {
  const [kind, value = ''] = code.split(' ', 2);
  switch (kind) {
    case 'SQLSTATE':
      // Class 28: invalid authorization (Postgres, MySQL, Redshift). 08004: the server rejected the
      // connection (Snowflake's wrong password, 390100). Other class 08: the connection itself.
      if (value.startsWith('28')) return CREDENTIALS_REJECTED;
      if (value === '08004') return 'connection rejected';
      if (value.startsWith('08')) return 'connection failed';
      return undefined;
    case 'code':
      if (NETWORK[value]) return NETWORK[value];
      if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(value)) return 'certificate not trusted';
      // Snowflake 390100 (wrong user or password), 390144 (bad key pair JWT); ClickHouse 192
      // (unknown user), 194 (password required), 516 (authentication failed); HTTP 401 (BigQuery).
      if (['390100', '390144', '192', '194', '516', '401'].includes(value)) return CREDENTIALS_REJECTED;
      return undefined;
    case 'errno':
      // MySQL ER_ACCESS_DENIED_ERROR.
      return value === '1045' ? CREDENTIALS_REJECTED : undefined;
    case 'auth':
      // BigQuery's OAuth error (invalid_grant, ...).
      return CREDENTIALS_REJECTED;
    case 'http':
      return value === '401' ? CREDENTIALS_REJECTED : value === '403' ? ACCESS_DENIED : undefined;
    case 'error_code':
      return value === 'UNAUTHENTICATED' ? CREDENTIALS_REJECTED : value === 'PERMISSION_DENIED' ? ACCESS_DENIED : undefined;
    case 'reason':
      if (value === 'accessDenied') return ACCESS_DENIED;
      if (value === 'quotaExceeded' || value === 'rateLimitExceeded') return 'quota exceeded';
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Why a connection is failing, from its stored code: words and the code
 * ("credentials rejected (SQLSTATE 28P01)"), the code alone where it has no
 * words, "unknown error" without one.
 */
export function connectionFailureReason(code: string | null | undefined): string {
  if (!code || code === 'no code') return 'unknown error';
  const said = words(code);
  return said ? `${said} (${code})` : code;
}
