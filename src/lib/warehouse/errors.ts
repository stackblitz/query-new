// Errors every adapter throws the same way, so callers (W.9) can tell a
// timeout from a failed query whichever engine ran it.

/** `ms` for a message: "800ms", "2.5s". */
export function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

/** A table or schema name a tool was given that is invalid, not found or ambiguous. Our words, naming only what it was given. */
export class ObjectNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectNameError';
  }
}

/** A catalog listing past the rows we read: refused rather than returned incomplete. Our words, with what to do instead. */
export class ListingTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListingTooLargeError';
  }
}

/**
 * A result past its byte budget (RunQueryOptions.maxBytes, result-size.ts):
 * refused rather than returned cut, and the SQL's to fix. Our words, with what to do instead.
 */
export class ResultTooLargeError extends Error {
  constructor(
    readonly maxBytes: number,
    options?: { cause?: unknown },
  ) {
    super(`The result is too large to read (over ${formatBytes(maxBytes)}). Narrow the query: select fewer columns or rows, or aggregate.`, options);
    this.name = 'ResultTooLargeError';
  }
}

function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1 ? `${Math.round(mib * 10) / 10} MiB` : `${bytes} bytes`;
}

/** A query stopped by its time limit or by the caller's signal. */
export class QueryTimeoutError extends Error {
  /** Whether the message is an engine's own wording, which carries its own advice (or none). */
  readonly ownWording: boolean;

  constructor(
    readonly reason: 'timeout' | 'aborted',
    timeoutMs: number,
    /** `message`: an engine's own wording in place of the default (Databricks names a warehouse still starting). */
    options?: { cause?: unknown; message?: string },
  ) {
    super(
      options?.message ?? (reason === 'timeout' ? `Query timed out after ${formatSeconds(timeoutMs)}` : 'Query cancelled'),
      options && 'cause' in options ? { cause: options.cause } : undefined,
    );
    this.name = 'QueryTimeoutError';
    this.ownWording = options?.message !== undefined;
  }
}
