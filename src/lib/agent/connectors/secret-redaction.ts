import { AsyncLocalStorage } from 'node:async_hooks';
import { redactSecrets } from '@/lib/warehouse/checks';

// Takes the secrets a tool read out of the error it throws, where the error leaves the connector
// (executeTool, a dashboard widget's refresh): fetch's own errors quote a header value, so a key
// with a line break in it would reach the model, the run's record or the widget.

// The values connectorSecret returned inside the current withoutReadSecrets call: from the org
// config's resolver or the deployment's env, which never goes through the resolver.
const reads = new AsyncLocalStorage<string[]>();

/** Notes a secret a tool read, for the withoutReadSecrets call it runs in. */
export function noteSecretRead(value: string): void {
  reads.getStore()?.push(value);
}

/** `run`'s result; an error it throws comes out without the secrets it read, as the same error. */
export async function withoutReadSecrets<T>(run: () => Promise<T>): Promise<T> {
  const read: string[] = [];
  try {
    return await reads.run(read, run);
  } catch (err) {
    throw withoutSecrets(err, secretsToRedact(read));
  }
}

// A line of a secret shorter than this is left in place: it would take out the text's own words.
const MIN_SECRET_LINE = 6;

/**
 * The values read, trimmed too (fetch trims a header value before it quotes it), and each line of
 * one with a line break in it: text that quotes the key can break it its own way (\r\n as \n, a
 * wrapped line).
 */
function secretsToRedact(read: string[]): string[] {
  return read.flatMap((value) => [
    value,
    value.trim(),
    ...value
      .split(/\r\n|\r|\n/)
      .map((line) => line.trim())
      .filter((line) => line.length >= MIN_SECRET_LINE),
  ]);
}

/** `err` with `secrets` taken out of its message and stack; the same error, so its class is kept. */
function withoutSecrets(err: unknown, secrets: string[]): unknown {
  if (err instanceof Error && secrets.length > 0) {
    redactProperty(err, 'message', secrets);
    redactProperty(err, 'stack', secrets);
  }
  return err;
}

// Defined, not assigned, and only when the text changes: a DOMException (fetch's timeout) has a
// getter-only `message`, and assigning it throws a TypeError that replaces the tool's error.
function redactProperty(err: Error, key: 'message' | 'stack', secrets: string[]): void {
  const text = err[key];
  if (!text) return;
  const redacted = redactSecrets(text, secrets);
  if (redacted !== text) Object.defineProperty(err, key, { value: redacted, writable: true, configurable: true });
}
