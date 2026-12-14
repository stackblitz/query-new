/** A tool widget's infrastructure failure, to whoever reads the widget: the tool's, not the warehouse's. */
export const TOOL_FAILED_MESSAGE = 'The tool is unavailable. Try again later.';

/**
 * The app database's failure while a tool widget loads the org's tool settings (loadConnectorSetup) or the
 * dashboard's filters: ours, neither the tool's nor the warehouse's, so it names neither.
 */
export const TOOL_SETTINGS_FAILED_MESSAGE = "The tool's settings could not be loaded. Try again later.";

/** An upstream API's HTTP failure, as a connector throws it: its status, so classification needn't read the text. */
export class ToolApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ToolApiError';
  }
}

/**
 * Whether a tool widget's failed fetch is the infrastructure's, not the tool's
 * input: a network, TLS or deadline failure, or the
 * upstream API refusing the login, rate-limiting or failing. The first fetch
 * (populateFromToolSource), validation and refresh all read it, so such a
 * failure is a generic message on each while the tool's own words stay readable.
 */
const TOOL_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** The code to log for an infrastructure failure of a tool fetch; undefined when it's the tool's own. */
export function toolInfrastructureCode(error: unknown): string | undefined {
  // Node puts codes on the error itself; fetch wraps them in causes. Bound the walk as the engine adapters do.
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && TOOL_NETWORK_CODES.has(code)) return `code ${code}`;
    if (e instanceof Error) {
      if (e.name === 'TimeoutError') return 'timeout';
      if (e.name === 'AbortError') return 'aborted';
      // A login, rate-limit or server failure isn't the tool's input.
      // Linear's GraphQL login failure arrives as a 401 too, so no connector's text is matched here.
      if (e instanceof ToolApiError && (e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500)) return `http ${e.status}`;
    }
  }
  return undefined;
}

/** A tool fetch's failure as queryFailure's isInputError reads it: the tool's own unless it's the infrastructure's. */
export function isToolInputError(error: unknown): boolean {
  return toolInfrastructureCode(error) === undefined;
}
