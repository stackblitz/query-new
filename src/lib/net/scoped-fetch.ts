import { AsyncLocalStorage } from 'node:async_hooks';
import type { FetchLike } from './guarded-fetch';

/**
 * Routes the requests a client sends to one origin through `fetch`, for a
 * client that takes no fetch option and calls the global one: the Anthropic
 * SDK client zidane's anthropic() builds inside every call.
 *
 * The global fetch is wrapped once, and the wrapper only acts inside
 * withOriginFetch's async scope, on requests to its origin; anything else, in
 * the scope or out of it, goes to the fetch it wrapped unchanged. It wraps
 * again only when something replaced it (Next.js patches fetch once, flagged
 * on globalThis, so this stays at most two layers deep; an inner layer is
 * inert because the scope is exited before the request is sent).
 */

interface Route {
  origin: string;
  fetch: FetchLike;
}

const SCOPED = Symbol.for('query-new.scoped-fetch');
// One scope per process, on globalThis like the marker: a second copy of this
// module (a bundler may load it twice) must route through the wrapper the first installed.
const scope: AsyncLocalStorage<Route> = ((globalThis as { [SCOPED]?: AsyncLocalStorage<Route> })[SCOPED] ??= new AsyncLocalStorage<Route>());

function requestOrigin(input: string | URL | Request): string | null {
  const url = input instanceof Request ? input.url : String(input);
  return URL.canParse(url) ? new URL(url).origin : null;
}

function install(): void {
  const current = globalThis.fetch as typeof fetch & { [SCOPED]?: true };
  if (current[SCOPED]) return;
  const base = current;
  const scoped = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const route = scope.getStore();
    if (!route || requestOrigin(input) !== route.origin) return base(input, init);
    // Exited, so `route.fetch` calling the global fetch reaches `base`.
    return scope.exit(() => route.fetch(input, init));
  };
  globalThis.fetch = Object.assign(scoped, { [SCOPED]: true as const }) as typeof fetch;
}

/** Runs `run` with every global-fetch request to `origin` it makes sent through `fetch` instead. */
export function withOriginFetch<T>(origin: string, fetch: FetchLike, run: () => T): T {
  install();
  return scope.run({ origin, fetch }, run);
}
