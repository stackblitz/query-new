import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  createDataTeamRequestSchema,
  defaultResolveDraft,
  executeCreateDataTeamRequest,
  executeListLinearIssues,
  executeListLinearTeams,
  getAllowedTeamKeys,
  getDataRequestTarget,
  type LookupEmailFn,
  type ResolveDraftFn,
  type ResolvedDraft,
} from './linear';
import { MAX_RESPONSE_BYTES } from './mcp-tools';
import { DBT_NOT_CHECKED_CAVEAT } from './scoping';
import { toolInfrastructureCode, ToolApiError } from '@/lib/dashboards/data-sources/tool-failure';
import type { ConnectorSettings } from '../connectors/types';

// No org config stored: the tools read LINEAR_API_KEY.
const ENV: ConnectorSettings<'linear'> = { source: 'env' };

// Example Co's fixture pack declared by name: its requestLabel is data-request.
function declareExamplePack(): void {
  vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
  vi.stubEnv('ORG_CONFIG_PACK', 'example');
}

// ---------------------------------------------------------------------------
// Test helpers — plain fakes + injectable deps (no vi.mock), matching the
// sibling scoping tool's low-mock convention. The Linear GraphQL calls go
// through the module's global `fetch`, so those are stubbed with vi.stubGlobal;
// the DB atomic-resolution query and the profiles email lookup are injected as
// context seams (defaulting to the real DB in production).
// ---------------------------------------------------------------------------

/** A fake atomic-resolution function that records its params and returns a
 * fixed result (a row, or null to model "zero rows returned" — the unified
 * refusal path for not-found / wrong-owner / expired / consumed / same-run). */
function fakeResolveDraft(result: ResolvedDraft | null) {
  const calls: Array<{ draftId: string; userId: string; runId: string }> = [];
  const fn: ResolveDraftFn = async (params) => {
    calls.push(params);
    return result;
  };
  return { fn, calls };
}

/** A fetch stub that must never be called — fails loudly if the executor
 * reaches the network before its guard clauses refuse. */
function forbiddenFetch() {
  return vi.fn(async () => {
    throw new Error('fetch must not be called');
  });
}

type TeamNode = {
  id: string;
  key: string;
  labels: { nodes: Array<{ id: string; name: string }> };
};

/**
 * A fetch stub for the Linear GraphQL endpoint. Dispatches by inspecting the
 * request body's `query`: the teams lookup, the team-scoped labels lookup, or
 * the issueCreate mutation. Records every call so tests can assert what was (or
 * was not) sent.
 *
 * Team and label resolution are two separate calls on purpose — nesting labels
 * under teams(first: 250) blew past Linear's 10k complexity ceiling (~75k) and
 * made every real filing fail — so the fake models both round trips.
 */
function fakeLinearFetch(opts: {
  teams?: TeamNode[];
  issueCreate?: { success: boolean; issue: { identifier: string; url: string } | null };
}) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fn = vi.fn(async (_url: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
    calls.push({ query: body.query, variables: body.variables });
    let data: unknown;
    if (/issueCreate/.test(body.query)) {
      data = {
        issueCreate:
          opts.issueCreate ?? {
            success: true,
            issue: { identifier: 'ENG-1', url: 'https://linear.app/issue/ENG-1' },
          },
      };
    } else if (/DataTeamLabels/.test(body.query)) {
      // Labels are looked up for one already-resolved team id.
      const team = (opts.teams ?? []).find((t) => t.id === body.variables.teamId);
      data = { team: team ? { labels: team.labels } : null };
    } else if (/teams/.test(body.query)) {
      // The teams lookup must stay scalar-only — asserting it here keeps the
      // complexity regression from creeping back in.
      expect(body.query).not.toMatch(/labels/);
      data = {
        teams: { nodes: (opts.teams ?? []).map((t) => ({ id: t.id, key: t.key })) },
      };
    } else {
      throw new Error(`unexpected Linear query: ${body.query}`);
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ data }),
      text: async () => JSON.stringify({ data }),
    };
  });
  return { fn, calls };
}

const DAT_TEAM_WITH_LABEL: TeamNode = {
  id: 'team-dat',
  key: 'DAT',
  labels: { nodes: [{ id: 'lbl-data-request', name: 'data-request' }] },
};

function fakeEmail(email: string | null): LookupEmailFn {
  return async () => email;
}

/** Find the issueCreate mutation call among recorded fetch calls, if any. */
function issueCreateCall(calls: Array<{ query: string; variables: Record<string, unknown> }>) {
  const call = calls.find((c) => /issueCreate/.test(c.query));
  return call?.variables.input as
    | { teamId: string; title: string; description: string; labelIds: string[] }
    | undefined;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ===========================================================================
// Behavior 1 — draft_id is required (D28: no "omitted resolves most recent"
// fallback). Missing / empty draft_id is a Zod validation error, so no DB or
// network call is ever attempted.
// ===========================================================================
describe('createDataTeamRequestSchema — draft_id required (behavior 1)', () => {
  it('rejects a missing draft_id', () => {
    expect(() => createDataTeamRequestSchema.parse({})).toThrow();
  });

  it('rejects an empty-string draft_id', () => {
    expect(() => createDataTeamRequestSchema.parse({ draft_id: '' })).toThrow();
  });

  it('accepts a non-empty draft_id', () => {
    const parsed = createDataTeamRequestSchema.parse({ draft_id: 'draft-1' });
    expect(parsed.draft_id).toBe('draft-1');
  });
});

// ===========================================================================
// Behavior 2 — atomic resolution returns zero rows (draft_id not found) →
// one clear "no eligible draft" refusal, and NOTHING is filed. Setup
// validation (team + request label) now runs before the resolve+consume
// (Fix 1), so the read-only teams lookup happens, but no issueCreate mutation
// is ever sent for a draft that doesn't resolve.
// ===========================================================================
describe('executeCreateDataTeamRequest — draft not found (behavior 2)', () => {
  it('refuses with a "no eligible draft" error and files nothing', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({ teams: [DAT_TEAM_WITH_LABEL] });
    vi.stubGlobal('fetch', fetchFake.fn);

    const resolve = fakeResolveDraft(null); // zero rows

    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'does-not-exist' },
        { userId: 'u1', runId: 'r2', settings: ENV, resolveDraft: resolve.fn },
      ),
    ).rejects.toThrow(/no eligible.*draft/i);

    // Setup validation ran (read-only teams lookup) but no ticket was filed.
    expect(issueCreateCall(fetchFake.calls)).toBeUndefined();
    // The resolution query was attempted with the requested draft_id.
    expect(resolve.calls).toHaveLength(1);
    expect(resolve.calls[0].draftId).toBe('does-not-exist');
  });
});

// ===========================================================================
// Behavior 3 — the SAME zero-rows refusal path, reached for four distinct
// underlying causes (D28 collapses them into one query / one code path).
// Written as distinct setups on purpose; the ownership and run-boundary params
// are asserted to be threaded from the CALLER's context (not spoofable input),
// which is what makes the single-query guarantee real. Setup validation runs
// before the resolve+consume (Fix 1), so the read-only teams lookup happens
// but nothing is ever filed when the draft doesn't resolve.
// ===========================================================================
describe('executeCreateDataTeamRequest — zero-rows causes (behavior 3)', () => {
  const base = { userId: 'owner-1', runId: 'current-run', settings: ENV };

  async function expectRefusedNothingFiled(ctxExtra: Partial<typeof base> = {}) {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({ teams: [DAT_TEAM_WITH_LABEL] });
    vi.stubGlobal('fetch', fetchFake.fn);
    const resolve = fakeResolveDraft(null); // every cause funnels to zero rows
    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'd1' },
        { ...base, ...ctxExtra, resolveDraft: resolve.fn },
      ),
    ).rejects.toThrow(/no eligible.*draft/i);
    // No ticket is filed for a draft that doesn't resolve.
    expect(issueCreateCall(fetchFake.calls)).toBeUndefined();
    return resolve;
  }

  it('already-consumed → refused, nothing filed', async () => {
    await expectRefusedNothingFiled();
  });

  it('expired → refused, nothing filed', async () => {
    await expectRefusedNothingFiled();
  });

  it('same-run as the current call → refused, and the CURRENT runId is passed to the query', async () => {
    const resolve = await expectRefusedNothingFiled();
    // The run-boundary predicate (run_id != $currentRunId) needs the current
    // run threaded in — prove the caller's runId is what gets used.
    expect(resolve.calls[0].runId).toBe('current-run');
  });

  it('belongs to a different user → refused, and the CALLER userId is passed to the query', async () => {
    const resolve = await expectRefusedNothingFiled();
    // Ownership predicate (user_id = $callerUserId) uses the caller's own id —
    // a collaborator who merely saw the draft_id cannot resolve someone else's row.
    expect(resolve.calls[0].userId).toBe('owner-1');
  });
});

// ===========================================================================
// Behavior 4 — resolution succeeds → proceeds; the ticket's title/description
// come from the RESOLVED ROW verbatim, not from tool input (input has neither).
// ===========================================================================
describe('executeCreateDataTeamRequest — resolved row used verbatim (behavior 4)', () => {
  it('sends the resolved title/description (not input) to issueCreate', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({ teams: [DAT_TEAM_WITH_LABEL] });
    vi.stubGlobal('fetch', fetchFake.fn);

    const resolve = fakeResolveDraft({
      id: 'draft-1',
      title: 'RESOLVED TITLE',
      description: 'RESOLVED DESCRIPTION BODY',
    });

    const { data } = await executeCreateDataTeamRequest(
      { draft_id: 'draft-1' },
      {
        userId: 'u1',
        runId: 'r2', settings: ENV,
        resolveDraft: resolve.fn,
        lookupRequesterEmail: fakeEmail('req@example.com'),
      },
    );

    expect(data.identifier).toBe('ENG-1');
    expect(data.url).toBe('https://linear.app/issue/ENG-1');

    const input = issueCreateCall(fetchFake.calls);
    expect(input).toBeDefined();
    // Title verbatim from the row; description begins with the row's body.
    expect(input?.title).toBe('RESOLVED TITLE');
    expect(input?.description).toContain('RESOLVED DESCRIPTION BODY');
    expect(input?.teamId).toBe('team-dat');
  });
});

// ===========================================================================
// Behavior 5 — LINEAR_DATA_TEAM_KEY unset → clear config error (fail closed,
// never a silent DAT default). No issue is created, AND — because this is a
// SETUP validation that now runs BEFORE the resolve+consume — the draft is
// NOT consumed: an environment problem the user didn't cause must not burn a
// valid draft and force them to re-run the whole scope check.
// ===========================================================================
describe('executeCreateDataTeamRequest — missing team key config (behavior 5)', () => {
  it('throws a clear config error when LINEAR_DATA_TEAM_KEY is unset, filing nothing and consuming no draft', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', ''); // unset / empty
    const fetchSpy = forbiddenFetch();
    vi.stubGlobal('fetch', fetchSpy);

    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });

    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'draft-1' },
        {
          userId: 'u1',
          runId: 'r2', settings: ENV,
          resolveDraft: resolve.fn,
          lookupRequesterEmail: fakeEmail('req@example.com'),
        },
      ),
    ).rejects.toThrow(/LINEAR_DATA_TEAM_KEY/);

    expect(fetchSpy).not.toHaveBeenCalled();
    // Setup validation (config check) fails before the atomic resolve+consume,
    // so the draft is left intact — not burned by a config problem.
    expect(resolve.calls).toHaveLength(0);
  });
});

// ===========================================================================
// Behavior 6 — configured team key matches no team in the workspace → clear
// "team not found" error (not a null-deref). No issueCreate call, AND the
// draft is NOT consumed: team resolution is a SETUP validation that now runs
// before the resolve+consume, so a misconfigured team must not burn a draft.
// ===========================================================================
describe('executeCreateDataTeamRequest — team not found (behavior 6)', () => {
  it('throws a clear "team not found" error when no team matches the key, consuming no draft', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({ teams: [] }); // no teams
    vi.stubGlobal('fetch', fetchFake.fn);

    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });

    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'draft-1' },
        {
          userId: 'u1',
          runId: 'r2', settings: ENV,
          resolveDraft: resolve.fn,
          lookupRequesterEmail: fakeEmail('req@example.com'),
        },
      ),
    ).rejects.toThrow(/team.*not found|not found.*team/i);

    // The teams query ran, but no issue was created.
    expect(issueCreateCall(fetchFake.calls)).toBeUndefined();
    // Team resolution (setup validation) fails before the resolve+consume, so
    // the draft is left intact — a misconfigured key must not burn a draft.
    expect(resolve.calls).toHaveLength(0);
  });
});

// ===========================================================================
// Behavior 7 — the request label absent on the team → clear "create it first"
// error (D31, fail closed, no auto-create). No issueCreate call, AND the draft
// is NOT consumed. The request label is a documented go-live precondition
// that may well be missing when the first user hits this — its absence is a
// setup problem the user didn't cause, so it must run BEFORE the resolve+
// consume and leave a valid draft intact rather than force a scope-check redo.
// ===========================================================================
describe('executeCreateDataTeamRequest — request label missing (behavior 7)', () => {
  it('throws a clear "label not found, create it first" error, files nothing, and consumes no draft', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({
      teams: [{ id: 'team-dat', key: 'DAT', labels: { nodes: [{ id: 'lbl-bug', name: 'bug' }] } }],
    });
    vi.stubGlobal('fetch', fetchFake.fn);

    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });

    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'draft-1' },
        {
          userId: 'u1',
          runId: 'r2', settings: ENV,
          resolveDraft: resolve.fn,
          lookupRequesterEmail: fakeEmail('req@example.com'),
        },
      ),
    ).rejects.toThrow(/data-request.*(create|not found)|label.*not found/i);

    expect(issueCreateCall(fetchFake.calls)).toBeUndefined();
    // Label resolution (setup validation, a documented go-live precondition)
    // fails before the resolve+consume, so the valid draft is not burned.
    expect(resolve.calls).toHaveLength(0);
  });
});

// ===========================================================================
// Behavior 8 — dry-run (D9/D18/D29): short-circuits to a simulated
// {identifier, url}, never calls fetch, but STILL consumes the draft via the
// same atomic query (so eval runs exercise the real single-use behavior). The
// short-circuit happens before the config check, so dry-run works even with no
// LINEAR_DATA_TEAM_KEY set — the eval harness is decoupled from Linear config.
// ===========================================================================
describe('executeCreateDataTeamRequest — dry run (behavior 8)', () => {
  it('returns a simulated identifier/url, calls no fetch, and still consumes the draft', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', ''); // deliberately unset — dry-run must not need it
    const fetchSpy = forbiddenFetch();
    vi.stubGlobal('fetch', fetchSpy);

    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });

    const { data } = await executeCreateDataTeamRequest(
      { draft_id: 'draft-1' },
      {
        userId: 'u1',
        runId: 'r2', settings: ENV,
        dryRunLinear: true,
        resolveDraft: resolve.fn,
        lookupRequesterEmail: fakeEmail('req@example.com'),
      },
    );

    expect(data.dry_run).toBe(true);
    expect(typeof data.identifier).toBe('string');
    expect(data.identifier.length).toBeGreaterThan(0);
    expect(typeof data.url).toBe('string');
    expect(data.url.length).toBeGreaterThan(0);

    expect(fetchSpy).not.toHaveBeenCalled();
    // The draft was still consumed via the atomic query.
    expect(resolve.calls).toHaveLength(1);
  });
});

// ===========================================================================
// Behavior 9 — happy path: issueCreate success → {identifier, url}; the filed
// description carries the requester-email footer AND the dbt-not-checked caveat
// (carried through from the draft body), with the request label attached.
// ===========================================================================
describe('executeCreateDataTeamRequest — happy path (behavior 9)', () => {
  it('files the ticket with the email footer, dbt caveat, and request label', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({
      teams: [DAT_TEAM_WITH_LABEL],
      issueCreate: { success: true, issue: { identifier: 'ENG-42', url: 'https://linear.app/issue/ENG-42' } },
    });
    vi.stubGlobal('fetch', fetchFake.fn);

    // The draft body already contains the dbt caveat (assembled by
    // check_data_availability). This tool must carry it through verbatim.
    const draftDescription = `**Request**\nweather data for our users\n\n${DBT_NOT_CHECKED_CAVEAT}`;
    const resolve = fakeResolveDraft({
      id: 'draft-1',
      title: 'Data request: weather data for our users',
      description: draftDescription,
    });

    const { data } = await executeCreateDataTeamRequest(
      { draft_id: 'draft-1' },
      {
        userId: 'u1',
        runId: 'r2', settings: ENV,
        resolveDraft: resolve.fn,
        lookupRequesterEmail: fakeEmail('requester@example.com'),
      },
    );

    expect(data.identifier).toBe('ENG-42');
    expect(data.url).toBe('https://linear.app/issue/ENG-42');

    const input = issueCreateCall(fetchFake.calls);
    expect(input).toBeDefined();
    expect(input?.description).toContain('requester@example.com'); // attribution footer
    // dbt-not-checked caveat carried through from the draft body EXACTLY once
    // (split yields N+1 parts for N occurrences) — not dropped, not duplicated
    // by the attribution/assembly step.
    expect(input?.description.split(DBT_NOT_CHECKED_CAVEAT).length).toBe(2);
    expect(input?.labelIds).toEqual(['lbl-data-request']); // request label attached
  });
});

// ===========================================================================
// Regression — Linear query complexity. The original setup lookup nested
// labels(first: 250) inside teams(first: 250), which Linear scored at ~75,300
// against its 10,000-per-query ceiling: every real filing attempt failed with
// `Linear API 400: "Query too complex."` before it could resolve a team, so the
// tool could never file a ticket in production. Team and label resolution must
// stay two separate calls, with the teams query free of nested pagination.
// ===========================================================================
describe('executeCreateDataTeamRequest — setup lookups stay under Linear complexity limit', () => {
  it('resolves team and labels in separate calls, never nesting labels under teams', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({ teams: [DAT_TEAM_WITH_LABEL] });
    vi.stubGlobal('fetch', fetchFake.fn);

    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });
    await executeCreateDataTeamRequest(
      { draft_id: 'draft-1' },
      { userId: 'u1', runId: 'r2', settings: ENV, resolveDraft: resolve.fn, lookupRequesterEmail: fakeEmail(null) },
    );

    const setupCalls = fetchFake.calls.filter((c) => !/issueCreate/.test(c.query));
    expect(setupCalls).toHaveLength(2);

    // No single setup query paginates two collections at once — that product is
    // what blew the budget.
    for (const call of setupCalls) {
      const paginated = call.query.match(/first:\s*\d+/g) ?? [];
      expect(paginated).toHaveLength(1);
    }

    // The labels call is scoped to the resolved team, not the whole workspace.
    const labelsCall = setupCalls.find((c) => /labels/.test(c.query));
    expect(labelsCall?.variables.teamId).toBe('team-dat');
  });
});

// ===========================================================================
// Behavior 10 — issueCreate returns success:false (HTTP 200, null issue) → a
// clear error is surfaced, not undefined identifier/url. The draft stays
// consumed (no un-consume) — a failed filing on a now-stale draft is not
// silently retriable; the user re-asks and gets a fresh one.
// ===========================================================================
describe('executeCreateDataTeamRequest — issueCreate success:false (behavior 10)', () => {
  it('surfaces a clear error and does not un-consume the draft', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'test-key');
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declareExamplePack(); // the label, with no config stored
    const fetchFake = fakeLinearFetch({
      teams: [DAT_TEAM_WITH_LABEL],
      issueCreate: { success: false, issue: null },
    });
    vi.stubGlobal('fetch', fetchFake.fn);

    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });

    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'draft-1' },
        {
          userId: 'u1',
          runId: 'r2', settings: ENV,
          resolveDraft: resolve.fn,
          lookupRequesterEmail: fakeEmail('req@example.com'),
        },
      ),
    ).rejects.toThrow(/success: false|rejected|no ticket/i);

    // Consumed exactly once, and never re-resolved/un-consumed on failure.
    expect(resolve.calls).toHaveLength(1);
  });
});

// ===========================================================================
// Behavior 11 — defaultResolveDraft's UUID-format guard. draft_id is bound
// against a Postgres `uuid` column, so a malformed / hallucinated id would
// throw a raw "invalid input syntax for type uuid" error. The guard maps a
// non-UUID id to the same clean zero-rows path (null) BEFORE any DB access, so
// the executor surfaces its unified "no eligible draft" refusal instead.
// (Returning before the `@/lib/db` import is why this test needs no database.)
// ===========================================================================
describe('defaultResolveDraft — malformed draft_id guard (behavior 11)', () => {
  it('returns null for a non-UUID draft_id without touching the database', async () => {
    const result = await defaultResolveDraft({
      draftId: 'not-a-uuid',
      userId: '11111111-1111-1111-1111-111111111111',
      runId: '22222222-2222-2222-2222-222222222222',
    });
    expect(result).toBeNull();
  });

  it('returns null for an empty and a truncated draft_id', async () => {
    expect(
      await defaultResolveDraft({ draftId: '', userId: 'u', runId: 'r' }),
    ).toBeNull();
    expect(
      await defaultResolveDraft({
        draftId: '11111111-1111-1111-1111', // truncated UUID
        userId: 'u',
        runId: 'r',
      }),
    ).toBeNull();
  });
});

// ===========================================================================
// Settings from the org config: the request team and label, and the
// read allowlist, come from integrations.linear once a config is stored.
// ===========================================================================
const secrets = async () => 'cfg-key';
function orgConfig(linear: Partial<NonNullable<Extract<ConnectorSettings<'linear'>, { source: 'org-config' }>['config']>>): ConnectorSettings<'linear'> {
  return {
    source: 'org-config',
    config: { enabled: true, apiKeyRef: 'secret:LINEAR', allowedTeamKeys: [], enableDataRequests: false, ...linear },
    secrets,
  };
}

// Declares a pack with this org.yaml: packs/fixture under a temp app root.
function declarePack(orgYaml: string): void {
  const appRoot = mkdtempSync(path.join(tmpdir(), 'qn-pack-'));
  mkdirSync(path.join(appRoot, 'packs', 'fixture'), { recursive: true });
  writeFileSync(path.join(appRoot, 'packs', 'fixture', 'org.yaml'), orgYaml);
  vi.spyOn(process, 'cwd').mockReturnValue(appRoot);
  vi.stubEnv('ORG_CONFIG_PACK', 'fixture');
}
const REQUESTS_OFF_PACK = 'integrations:\n  linear:\n    apiKeyRef: env:LINEAR_API_KEY\n    enableDataRequests: false\n    requestTeamKey: DAT\n    requestLabel: query-new\n';

describe('getDataRequestTarget', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads the team and label from the org config, not the env', () => {
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    expect(getDataRequestTarget(orgConfig({ enableDataRequests: true, requestTeamKey: 'ANA', requestLabel: 'data-ask' }))).toMatchObject({
      teamKey: 'ANA',
      label: 'data-ask',
    });
  });

  it('refuses when the org config does not enable data requests', () => {
    expect(() => getDataRequestTarget(orgConfig({ requestTeamKey: 'ANA', requestLabel: 'data-ask' }))).toThrow(/not enabled/);
  });

  it('with no config stored, takes the team from LINEAR_DATA_TEAM_KEY and the label from the declared pack', () => {
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'OPS');
    declareExamplePack();
    expect(getDataRequestTarget(ENV)).toMatchObject({ teamKey: 'OPS', label: 'data-request' });
  });

  it('with no config stored, refuses when the declared pack does not enable data requests', () => {
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    declarePack(REQUESTS_OFF_PACK);
    expect(() => getDataRequestTarget(ENV)).toThrow(/not enabled/);
  });

  it('with no config stored and no pack declared, has no label and fails closed', () => {
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    vi.stubEnv('ORG_CONFIG_PACK', '');
    expect(() => getDataRequestTarget(ENV)).toThrow(/No label for data requests/);
  });
});

describe('executeCreateDataTeamRequest — org config', () => {
  it('files into the configured team with the configured label, using the stored key', async () => {
    vi.stubEnv('LINEAR_DATA_TEAM_KEY', 'DAT');
    const fetchFake = fakeLinearFetch({
      teams: [DAT_TEAM_WITH_LABEL, { id: 'team-ana', key: 'ANA', labels: { nodes: [{ id: 'lbl-ask', name: 'data-ask' }] } }],
    });
    vi.stubGlobal('fetch', fetchFake.fn);
    await executeCreateDataTeamRequest(
      { draft_id: 'draft-1' },
      {
        userId: 'u1',
        runId: 'r2',
        settings: orgConfig({ enableDataRequests: true, requestTeamKey: 'ANA', requestLabel: 'data-ask' }),
        resolveDraft: fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' }).fn,
        lookupRequesterEmail: fakeEmail(null),
      },
    );
    expect(issueCreateCall(fetchFake.calls)).toMatchObject({ teamId: 'team-ana', labelIds: ['lbl-ask'] });
    const headers = (fetchFake.fn.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1].headers;
    expect(headers.Authorization).toBe('cfg-key');
  });

  it('names the config setting when the label is missing, consuming no draft', async () => {
    vi.stubGlobal('fetch', fakeLinearFetch({ teams: [DAT_TEAM_WITH_LABEL] }).fn);
    const resolve = fakeResolveDraft({ id: 'draft-1', title: 't', description: 'd' });
    await expect(
      executeCreateDataTeamRequest(
        { draft_id: 'draft-1' },
        {
          userId: 'u1',
          runId: 'r2',
          settings: orgConfig({ enableDataRequests: true, requestTeamKey: 'DAT', requestLabel: 'data-ask' }),
          resolveDraft: resolve.fn,
        },
      ),
    ).rejects.toThrow('The "data-ask" label (from integrations.linear.requestLabel) does not exist on team "DAT"');
    expect(resolve.calls).toHaveLength(0);
  });
});

describe('Linear read allowlist', () => {
  it('reads allowedTeamKeys from the org config and ignores LINEAR_ALLOWED_TEAM_KEYS', () => {
    vi.stubEnv('LINEAR_ALLOWED_TEAM_KEYS', 'OPS');
    expect(getAllowedTeamKeys(orgConfig({ allowedTeamKeys: ['eng', 'Ana'] }))).toEqual(new Set(['ENG', 'ANA']));
    expect(getAllowedTeamKeys(orgConfig({}))).toBeNull();
    // "*" is every team, as in LINEAR_ALLOWED_TEAM_KEYS, not a team key.
    expect(getAllowedTeamKeys(orgConfig({ allowedTeamKeys: ['*'] }))).toBeNull();
  });

  it('keeps a configured list restricted when "*" is one of several keys, as LINEAR_ALLOWED_TEAM_KEYS=ENG,* does', () => {
    expect(getAllowedTeamKeys(orgConfig({ allowedTeamKeys: ['ENG', '*'] }))).toEqual(new Set(['ENG', '*']));
  });

  it('with no config stored, reads LINEAR_ALLOWED_TEAM_KEYS ("*" or unset = every team)', () => {
    vi.stubEnv('LINEAR_ALLOWED_TEAM_KEYS', 'eng, ops');
    expect(getAllowedTeamKeys(ENV)).toEqual(new Set(['ENG', 'OPS']));
    vi.stubEnv('LINEAR_ALLOWED_TEAM_KEYS', '*');
    expect(getAllowedTeamKeys(ENV)).toBeNull();
  });

  it('scopes issue reads to the configured teams and refuses another team', async () => {
    const settings = orgConfig({ allowedTeamKeys: ['ENG'] });
    const fetchFn = vi.fn(async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as { query: string };
      const data = /ListLinearTeams/.test(body.query)
        ? { teams: { nodes: [{ id: '1', key: 'ENG', name: 'Eng', description: null, issueCount: 1 }, { id: '2', key: 'OPS', name: 'Ops', description: null, issueCount: 1 }] } }
        : { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } };
      return { ok: true, status: 200, json: async () => ({ data }), text: async () => '' };
    });
    vi.stubGlobal('fetch', fetchFn);
    await executeListLinearIssues({ limit: 10 }, settings);
    const issuesBody = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(issuesBody.variables.filter.team).toEqual({ key: { in: ['ENG'] } });
    await expect(executeListLinearIssues({ limit: 10, team_key: 'OPS' }, settings)).rejects.toThrow(/not in the allowed list/);
    expect((await executeListLinearTeams({}, settings)).teams.map((t) => t.key)).toEqual(['ENG']);
  });
});

// An outage reaches tool-failure as a status, so a tool widget reports it as the tool's, not the warehouse's.
describe('Linear API failures', () => {
  it("throws a 503 with its status, read as the infrastructure's", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, text: async () => 'upstream unavailable', json: async () => ({}) })));
    const error = await executeListLinearIssues({ limit: 10 }, orgConfig({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ status: 503, message: 'Linear API 503: upstream unavailable' });
    expect(toolInfrastructureCode(error)).toBe('http 503');
  });

  // Linear can refuse a key with a GraphQL errors array; its extension code makes it a 401.
  const graphQLErrors = (errors: unknown[]) =>
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ errors }), text: async () => '' })));

  it("throws a GraphQL login failure as a 401, read as the infrastructure's", async () => {
    graphQLErrors([{
      message: 'Authentication required, not authenticated',
      extensions: { type: 'authentication error', code: 'AUTHENTICATION_ERROR', statusCode: 401, userError: true, userPresentableMessage: 'You need to authenticate to access this operation.' },
    }]);
    const error = await executeListLinearIssues({ limit: 10 }, orgConfig({})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ status: 401, message: 'Linear GraphQL error: You need to authenticate to access this operation.' });
    expect(toolInfrastructureCode(error)).toBe('http 401');
  });

  it("keeps any other GraphQL error the tool's own", async () => {
    graphQLErrors([{ message: 'Argument Validation Error', extensions: { type: 'invalid input', code: 'INVALID_INPUT', userPresentableMessage: 'Invalid filter project' } }]);
    const error = await executeListLinearIssues({ limit: 10 }, orgConfig({})).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ message: 'Linear GraphQL error: Invalid filter project' });
    expect(toolInfrastructureCode(error)).toBeUndefined();
  });
});

/** A body one 1 MB chunk past MAX_RESPONSE_BYTES, streamed from one reused chunk so the test holds little of it. */
const oversized = () => {
  const chunk = new Uint8Array(1024 * 1024);
  let left = MAX_RESPONSE_BYTES / chunk.length + 1;
  return new Response(new ReadableStream<Uint8Array>({ pull: (c) => (left-- > 0 ? c.enqueue(chunk) : c.close()) }));
};

describe('a Linear response over MAX_RESPONSE_BYTES', () => {
  it('is refused rather than read whole', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => oversized()));
    await expect(executeListLinearIssues({ limit: 10 }, orgConfig({}))).rejects.toThrow(`The body is over ${MAX_RESPONSE_BYTES} bytes`);
  });
});
