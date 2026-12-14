import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';
import { redirectingFetch } from '@/lib/net/__fixtures__/redirecting-fetch';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import type { ConnectorSettings } from '../connectors/types';

// Requests go to the global fetch stubbed below, after the guard's lookup.
vi.mock('@/lib/net/pinned-fetch', () => import('@/lib/net/__fixtures__/pinned-fetch'));

// No org config stored: the tools read INCIDENT_IO_API_KEY.
const ENV: ConnectorSettings<'incidentIo'> = { source: 'env' };

// The module caches severities and incident types for the process lifetime, so
// each test imports a fresh copy rather than inheriting a warmed cache.
async function freshModule() {
  vi.resetModules();
  return import('./incident-io');
}

type Handler = (url: URL) => unknown;

/** Records every request path+query, and answers from a per-path handler map. */
function stubFetch(handlers: Record<string, Handler>) {
  const calls: URL[] = [];
  const fetchStub = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    const handler = handlers[url.pathname];
    if (!handler) {
      return {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: async () => `no handler for ${url.pathname}`,
      };
    }
    return { ok: true, status: 200, statusText: 'OK', json: async () => handler(url) };
  });
  vi.stubGlobal('fetch', fetchStub);
  return { calls, fetchStub };
}

const SEVERITIES = {
  severities: [
    { id: 'sev1-id', name: 'SEV1', rank: 1 },
    { id: 'sev2-id', name: 'SEV2', rank: 2 },
  ],
};

const ULID_A = '01GBSQF3FHF7FWZQNWGHAVQ804';
const ULID_B = '01HQZX9K2M4N6P8R0T2V4W6Y81';

function incident(over: Record<string, unknown> = {}) {
  return {
    id: ULID_A,
    reference: 'INC-1',
    name: 'Database down',
    created_at: '2026-08-01T10:00:00Z',
    incident_status: { id: 's1', name: 'Closed', category: 'closed' },
    severity: { id: 'sev1-id', name: 'SEV1' },
    incident_type: { id: 't1', name: 'Outage' },
    workload_minutes_total: 100,
    workload_minutes_working: 60,
    workload_minutes_late: 30,
    workload_minutes_sleeping: 10,
    ...over,
  };
}

beforeEach(() => {
  vi.stubEnv('INCIDENT_IO_API_KEY', 'test-key');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('executeListIncidents', () => {
  it("encodes filters in incident.io's field[operator][] form", async () => {
    const { calls } = stubFetch({
      '/v1/severities': () => SEVERITIES,
      '/v2/incidents': () => ({ incidents: [incident()] }),
    });
    const { executeListIncidents } = await freshModule();

    await executeListIncidents({
      status_category: ['live', 'triage'],
      severity: ['SEV1'],
      created_after: '2026-01-01',
      created_before: '2026-06-30',
    }, ENV);

    const query = calls.find((c) => c.pathname === '/v2/incidents')!.searchParams;
    expect(query.getAll('status_category[one_of]')).toEqual(['live', 'triage']);
    // Resolved from the name "SEV1" — the API only accepts ids here.
    expect(query.getAll('severity[one_of]')).toEqual(['sev1-id']);
    expect(query.get('created_at[gte]')).toBe('2026-01-01');
    expect(query.get('created_at[lte]')).toBe('2026-06-30');
    expect(query.get('sort_by')).toBe('created_at_newest_first');
  });

  it('resolves severity names case-insensitively', async () => {
    const { calls } = stubFetch({
      '/v1/severities': () => SEVERITIES,
      '/v2/incidents': () => ({ incidents: [] }),
    });
    const { executeListIncidents } = await freshModule();

    await executeListIncidents({ severity: ['sev2'] }, ENV);

    const query = calls.find((c) => c.pathname === '/v2/incidents')!.searchParams;
    expect(query.getAll('severity[one_of]')).toEqual(['sev2-id']);
  });

  // A bare "unknown severity" would send the model guessing again; listing the
  // real names lets it correct itself in one step.
  it('rejects an unknown severity and names the valid ones', async () => {
    stubFetch({ '/v1/severities': () => SEVERITIES });
    const { executeListIncidents } = await freshModule();

    // [\s\S] rather than the /s flag: the repo's tsc target predates dotAll.
    await expect(executeListIncidents({ severity: ['SEV9'] }, ENV)).rejects.toThrow(
      /Unknown severity "SEV9"[\s\S]*SEV1, SEV2/,
    );
  });

  it('clamps limit to the cap and projects a compact summary', async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      incident({ id: `${ULID_A}${i}`, reference: `INC-${i}` }),
    );
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: many }) });
    const { executeListIncidents } = await freshModule();

    const result = await executeListIncidents({ limit: 500 }, ENV);

    expect(calls[0].searchParams.get('page_size')).toBe('100');
    expect(result.count).toBe(100);
    expect(Object.keys(result.incidents[0]).sort()).toEqual([
      'created_at',
      'id',
      'incident_type',
      'last_activity_at',
      'name',
      'permalink',
      'reference',
      'severity',
      'status',
      'status_category',
      'summary',
    ]);
  });

  it('omits filter params entirely when none are given', async () => {
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();

    await executeListIncidents({}, ENV);

    const query = calls[0].searchParams;
    expect([...query.keys()].sort()).toEqual(['page_size', 'sort_by']);
  });

  it('surfaces an API error with status and body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: async () => 'bad key',
      })),
    );
    const { executeListIncidents } = await freshModule();

    await expect(executeListIncidents({}, ENV)).rejects.toThrow(
      /incident\.io API 401 Unauthorized: bad key/,
    );
  });

  it('fails clearly when the API key is missing', async () => {
    vi.stubEnv('INCIDENT_IO_API_KEY', '');
    stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();

    await expect(executeListIncidents({}, ENV)).rejects.toThrow(
      /INCIDENT_IO_API_KEY environment variable is not set/,
    );
  });
});

describe('executeGetIncident', () => {
  it('passes an id straight through without a lookup', async () => {
    const { calls } = stubFetch({
      [`/v2/incidents/${ULID_A}`]: () => ({ incident: incident() }),
    });
    const { executeGetIncident } = await freshModule();

    const result = await executeGetIncident({ incident: ULID_A }, ENV);

    expect(calls.map((c) => c.pathname)).toEqual([`/v2/incidents/${ULID_A}`]);
    expect(result.incident.id).toBe(ULID_A);
  });

  it('resolves an INC-123 reference to an id first', async () => {
    const { calls } = stubFetch({
      '/v2/incidents': () => ({
        incidents: [
          incident({ id: ULID_A, reference: 'INC-1' }),
          incident({ id: ULID_B, reference: 'INC-2' }),
        ],
      }),
      [`/v2/incidents/${ULID_B}`]: () => ({ incident: incident({ id: ULID_B, reference: 'INC-2' }) }),
    });
    const { executeGetIncident } = await freshModule();

    const result = await executeGetIncident({ incident: 'INC-2' }, ENV);

    expect(calls.map((c) => c.pathname)).toEqual(['/v2/incidents', `/v2/incidents/${ULID_B}`]);
    expect(result.incident.reference).toBe('INC-2');
  });

  it('reports a reference that matches nothing after a full scan', async () => {
    stubFetch({ '/v2/incidents': () => ({ incidents: [incident()] }) });
    const { executeGetIncident } = await freshModule();

    // A short page means the scan reached the end — the reference truly is absent.
    await expect(executeGetIncident({ incident: 'INC-999' }, ENV)).rejects.toThrow(
      /No incident found with reference "INC-999"/,
    );
  });

  it('distinguishes a reference beyond the scan window from a nonexistent one', async () => {
    // Every page is full and never matches, so the scan exhausts its budget
    // rather than reaching the end — the incident may just be older.
    const fullPage = Array.from({ length: 250 }, (_, i) => incident({ id: `${ULID_A}${i}`, reference: `INC-${i}` }));
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: fullPage }) });
    const { executeGetIncident } = await freshModule();

    await expect(executeGetIncident({ incident: 'INC-9999' }, ENV)).rejects.toThrow(
      /not found in the most recent 2500 incidents/,
    );
    expect(calls).toHaveLength(10);
  });

  it('flattens roles, custom fields and timestamps, dropping empties', async () => {
    stubFetch({
      [`/v2/incidents/${ULID_A}`]: () => ({
        incident: incident({
          incident_role_assignments: [
            { role: { name: 'Lead' }, assignee: { name: 'Ada', email: 'ada@example.com' } },
            { role: { name: 'Comms' } },
          ],
          custom_field_entries: [
            { custom_field: { name: 'Affected Region' }, values: [{ value_option: { value: 'EU' } }] },
            { custom_field: { name: 'Empty' }, values: [] },
          ],
          incident_timestamp_values: [
            { incident_timestamp: { name: 'Resolved' }, value: { value: '2026-08-01T12:00:00Z' } },
            { incident_timestamp: { name: 'Unset' }, value: {} },
          ],
        }),
      }),
    });
    const { executeGetIncident } = await freshModule();

    const { incident: got } = await executeGetIncident({ incident: ULID_A }, ENV);

    // The unassigned Comms role is dropped, not returned as a null assignee.
    expect(got.roles).toEqual([{ role: 'Lead', assignee: 'Ada', email: 'ada@example.com' }]);
    expect(got.custom_fields).toEqual([{ name: 'Affected Region', values: ['EU'] }]);
    expect(got.timestamps).toEqual([{ name: 'Resolved', value: '2026-08-01T12:00:00Z' }]);
    expect(got.workload_minutes.total).toBe(100);
  });
});

describe('executeGetIncidentUpdates', () => {
  it('returns updates oldest first for a readable narrative', async () => {
    stubFetch({
      '/v2/incident_updates': () => ({
        incident_updates: [
          { id: 'u2', incident_id: ULID_A, created_at: '2026-08-01T12:00:00Z', message: 'Resolved' },
          { id: 'u1', incident_id: ULID_A, created_at: '2026-08-01T10:00:00Z', message: 'Investigating' },
        ],
      }),
    });
    const { executeGetIncidentUpdates } = await freshModule();

    const result = await executeGetIncidentUpdates({ incident: ULID_A }, ENV);

    expect(result.updates.map((u) => u.message)).toEqual(['Investigating', 'Resolved']);
  });

  it('reports a complete history when nothing was truncated', async () => {
    const { calls } = stubFetch({
      '/v2/incident_updates': () => ({
        incident_updates: [
          { id: 'u1', incident_id: ULID_A, created_at: '2026-08-01T10:00:00Z', message: 'Investigating' },
        ],
      }),
    });
    const { executeGetIncidentUpdates } = await freshModule();

    const result = await executeGetIncidentUpdates({ incident: ULID_A }, ENV);

    // sort_by is deliberately not sent — the endpoint ignores it (verified live).
    expect(calls[0].searchParams.get('sort_by')).toBeNull();
    expect(result.complete).toBe(true);
    expect(result).not.toHaveProperty('truncation_note');
  });

  it('sorts newest-first defensively even if the API returns oldest-first', async () => {
    // API hands back oldest-first (ignoring sort_by); the result must still be
    // the newest `limit`, presented oldest-first.
    stubFetch({
      '/v2/incident_updates': () => ({
        incident_updates: [
          { id: 'u1', incident_id: ULID_A, created_at: '2026-08-01T10:00:00Z', message: 'Investigating' },
          { id: 'u2', incident_id: ULID_A, created_at: '2026-08-01T11:00:00Z', message: 'Identified' },
          { id: 'u3', incident_id: ULID_A, created_at: '2026-08-01T12:00:00Z', message: 'Resolved' },
        ],
      }),
    });
    const { executeGetIncidentUpdates } = await freshModule();

    const result = await executeGetIncidentUpdates({ incident: ULID_A, limit: 2 }, ENV);

    // Newest two (Identified, Resolved), oldest-first.
    expect(result.updates.map((u) => u.message)).toEqual(['Identified', 'Resolved']);
    expect(result.complete).toBe(false);
    expect(result.truncation_note).toMatch(/earlier updates exist/);
  });
});

describe('executeGetIncidentStats', () => {
  it('groups counts and sums workload per group', async () => {
    stubFetch({
      '/v2/incidents': () => ({
        incidents: [
          incident({ severity: { id: 'a', name: 'SEV1' }, workload_minutes_total: 100, workload_minutes_working: 60 }),
          incident({ severity: { id: 'a', name: 'SEV1' }, workload_minutes_total: 50, workload_minutes_working: 20 }),
          incident({ severity: { id: 'b', name: 'SEV2' }, workload_minutes_total: 10, workload_minutes_working: 5 }),
        ],
      }),
    });
    const { executeGetIncidentStats } = await freshModule();

    const result = await executeGetIncidentStats({ group_by: 'severity' }, ENV);

    expect(result.total_incidents).toBe(3);
    expect(result.complete).toBe(true);
    expect(result.groups).toEqual([
      {
        group: 'SEV1',
        incident_count: 2,
        workload_minutes_total: 150,
        workload_minutes_working: 80,
        workload_minutes_late: 60,
        workload_minutes_sleeping: 20,
      },
      {
        group: 'SEV2',
        incident_count: 1,
        workload_minutes_total: 10,
        workload_minutes_working: 5,
        workload_minutes_late: 30,
        workload_minutes_sleeping: 10,
      },
    ]);
  });

  it('groups by month in chronological order', async () => {
    stubFetch({
      '/v2/incidents': () => ({
        incidents: [
          incident({ created_at: '2026-03-05T00:00:00Z' }),
          incident({ created_at: '2026-01-09T00:00:00Z' }),
          incident({ created_at: '2026-01-22T00:00:00Z' }),
        ],
      }),
    });
    const { executeGetIncidentStats } = await freshModule();

    const result = await executeGetIncidentStats({ group_by: 'month' }, ENV);

    expect(result.groups.map((g) => [g.group, g.incident_count])).toEqual([
      ['2026-01', 2],
      ['2026-03', 1],
    ]);
  });

  it('buckets a missing dimension as None rather than dropping the incident', async () => {
    stubFetch({
      '/v2/incidents': () => ({ incidents: [incident({ severity: undefined })] }),
    });
    const { executeGetIncidentStats } = await freshModule();

    const result = await executeGetIncidentStats({ group_by: 'severity' }, ENV);

    expect(result.groups).toEqual([
      expect.objectContaining({ group: 'None', incident_count: 1 }),
    ]);
    expect(result.total_incidents).toBe(1);
  });

  // Presenting a page-capped floor as a total would silently understate incident
  // volume, so the flag has to survive to the model.
  it('flags an incomplete result when the page budget runs out', async () => {
    const fullPage = Array.from({ length: 250 }, (_, i) => incident({ id: `${ULID_A}${i}` }));
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: fullPage }) });
    const { executeGetIncidentStats } = await freshModule();

    const result = await executeGetIncidentStats({}, ENV);

    expect(calls).toHaveLength(10);
    expect(result.complete).toBe(false);
    expect(result.total_incidents).toBe(2500);
    // The floor caveat rides alongside the boolean so it survives a long history.
    expect(result.truncation_note).toMatch(/floor, not a total/);
  });

  it('stops paging on a short page and reports the result complete', async () => {
    let page = 0;
    const { calls } = stubFetch({
      '/v2/incidents': () => {
        page += 1;
        return page === 1
          ? { incidents: Array.from({ length: 250 }, (_, i) => incident({ id: `${ULID_A}${i}` })) }
          : { incidents: [incident({ id: 'last' })] };
      },
    });
    const { executeGetIncidentStats } = await freshModule();

    const result = await executeGetIncidentStats({}, ENV);

    expect(calls).toHaveLength(2);
    expect(calls[1].searchParams.get('after')).toBe(`${ULID_A}249`);
    expect(result.complete).toBe(true);
    expect(result.total_incidents).toBe(251);
  });
});

// incident.io hides declined/canceled/merged unless asked for by name, which on
// a real org was a 213-vs-868 difference. The flag has to reach the model.
describe('default scope note', () => {
  it('warns when no status_category filter was applied', async () => {
    stubFetch({ '/v2/incidents': () => ({ incidents: [incident()] }) });
    const { executeListIncidents, executeGetIncidentStats } = await freshModule();

    const list = await executeListIncidents({}, ENV);
    expect(list.scope_note).toMatch(/declined, canceled, merged incidents are EXCLUDED/);

    const stats = await executeGetIncidentStats({}, ENV);
    expect(stats.scope_note).toMatch(/declined, canceled, merged incidents are EXCLUDED/);
  });

  it('drops the warning once the caller scopes explicitly', async () => {
    stubFetch({ '/v2/incidents': () => ({ incidents: [incident()] }) });
    const { executeListIncidents, executeGetIncidentStats } = await freshModule();

    expect(
      (await executeListIncidents({ status_category: ['closed'] }, ENV)).scope_note,
    ).toBeUndefined();
    expect(
      (await executeGetIncidentStats({ status_category: ['declined'] }, ENV)).scope_note,
    ).toBeUndefined();
  });
});

describe('credentials', () => {
  const stored = (apiKeyRef: string): ConnectorSettings<'incidentIo'> => ({
    source: 'org-config',
    config: { enabled: true, apiKeyRef },
    secrets: async (ref) => `key-for-${ref}`,
  });

  it('caches severities per API key, so another account gets its own', async () => {
    const { calls } = stubFetch({
      '/v1/severities': () => SEVERITIES,
      '/v2/incidents': () => ({ incidents: [] }),
    });
    const { executeListIncidents } = await freshModule();
    await executeListIncidents({ severity: ['SEV1'] }, stored('secret:A'));
    await executeListIncidents({ severity: ['SEV1'] }, stored('secret:A'));
    await executeListIncidents({ severity: ['SEV1'] }, stored('secret:B'));
    expect(calls.filter((c) => c.pathname === '/v1/severities')).toHaveLength(2);
  });

  it('sends the key the stored config references, not INCIDENT_IO_API_KEY', async () => {
    const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ incidents: [] }) }));
    vi.stubGlobal('fetch', fetchStub);
    const { executeListIncidents } = await freshModule();
    await executeListIncidents({}, stored('secret:A'));
    expect((fetchStub.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe('Bearer key-for-secret:A');
  });
});

// An outage reaches tool-failure as a status, so a tool widget reports it as the tool's, not the warehouse's.
describe('API failures', () => {
  it("throws a 503 with its status, read as the infrastructure's", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, statusText: 'Service Unavailable', text: async () => 'upstream unavailable' })));
    const { executeListIncidents } = await freshModule();
    // After freshModule's reset, so the class is the one the fresh module throws.
    const { ToolApiError, toolInfrastructureCode } = await import('@/lib/dashboards/data-sources/tool-failure');
    const error = await executeListIncidents({}, ENV).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ status: 503, message: 'incident.io API 503 Service Unavailable: upstream unavailable' });
    expect(toolInfrastructureCode(error)).toBe('http 503');
  });
});

describe('API URL', () => {
  const stored = (apiUrl?: string): ConnectorSettings<'incidentIo'> => ({
    source: 'org-config',
    config: { enabled: true, apiKeyRef: 'secret:A', ...(apiUrl ? { apiUrl } : {}) },
    secrets: async () => 'k',
  });

  it('calls the configured apiUrl, ignoring INCIDENT_IO_API_URL', async () => {
    vi.stubEnv('INCIDENT_IO_API_URL', 'https://env.example.com');
    answerDns({ 'incident.example.com': '203.0.113.10' });
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    await executeListIncidents({}, stored('https://incident.example.com'));
    await executeListIncidents({}, stored());
    expect(calls.map((c) => c.origin)).toEqual(['https://incident.example.com', 'https://api.incident.io']);
  });

  it('never sends an env key off api.incident.io, even from a config that skipped validation', async () => {
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    const withEnvKey = (apiUrl: string): ConnectorSettings<'incidentIo'> => ({
      source: 'org-config',
      config: { enabled: true, apiKeyRef: 'env:INCIDENT_IO_API_KEY', apiUrl },
      secrets: async () => 'env-key',
    });
    await expect(executeListIncidents({}, withEnvKey('https://incident.example.com'))).rejects.toThrow(
      'integrations.incidentIo.apiKeyRef must be a "secret:NAME" ref when apiUrl is not api.incident.io. Got env:INCIDENT_IO_API_KEY for incident.example.com',
    );
    expect(calls).toHaveLength(0);
    await executeListIncidents({}, withEnvKey('https://api.incident.io'));
    expect(calls.map((c) => c.origin)).toEqual(['https://api.incident.io']);
  });

  it("never sends an env key for a stored apiUrl that doesn't parse, which the joined path would give a host", async () => {
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    const settings: ConnectorSettings<'incidentIo'> = {
      source: 'org-config',
      config: { enabled: true, apiKeyRef: 'env:INCIDENT_IO_API_KEY', apiUrl: 'https://' },
      secrets: async () => 'env-key',
    };
    await expect(executeListIncidents({}, settings)).rejects.toThrow('integrations.incidentIo.apiUrl is not a valid URL');
    expect(calls).toHaveLength(0);
  });

  it('with no config stored, reads INCIDENT_IO_API_URL when it calls, not at import', async () => {
    vi.stubEnv('INCIDENT_IO_API_KEY', 'k');
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    vi.stubEnv('INCIDENT_IO_API_URL', 'https://env.example.com');
    await executeListIncidents({}, ENV);
    expect(calls[0].origin).toBe('https://env.example.com');
  });

  it('caches severities per API URL too', async () => {
    answerDns({ 'one.example.com': '203.0.113.10', 'two.example.com': '203.0.113.11' });
    const { calls } = stubFetch({ '/v1/severities': () => SEVERITIES, '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    await executeListIncidents({ severity: ['SEV1'] }, stored('https://one.example.com'));
    await executeListIncidents({ severity: ['SEV1'] }, stored('https://two.example.com'));
    expect(calls.filter((c) => c.pathname === '/v1/severities').map((c) => c.origin)).toEqual([
      'https://one.example.com',
      'https://two.example.com',
    ]);
  });
});

describe('apiUrl host policy', () => {
  const TENANT = '00000000-0000-0000-0000-0000000000b2';
  const at = (orgId: string, apiUrl = 'https://incident.acme.dev'): ConnectorSettings<'incidentIo'> => ({
    source: 'org-config',
    config: { enabled: true, apiKeyRef: 'secret:A', apiUrl },
    secrets: async () => 'k',
    hostPolicy: hostPolicyForOrg(orgId),
  });

  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
  });

  it("refuses a tenant's apiUrl that resolves to a private address, before any request", async () => {
    answerDns({ 'incident.acme.dev': '10.0.0.5' });
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    await expect(executeListIncidents({}, at(TENANT))).rejects.toThrow(/"incident\.acme\.dev" could not be reached/);
    expect(calls).toHaveLength(0);
  });

  it('refuses the metadata address for the deployment org too', async () => {
    answerDns({ 'incident.acme.dev': 'fd00:ec2::254' });
    const { calls } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    await expect(executeListIncidents({}, at(SINGLE_ORG_ID))).rejects.toThrow(/cloud metadata/);
    expect(calls).toHaveLength(0);
  });

  it('lets the deployment org reach a private address, with redirects refused; leaves api.incident.io alone', async () => {
    const asked = answerDns({ 'incident.acme.dev': '10.0.0.5' });
    const { calls, fetchStub } = stubFetch({ '/v2/incidents': () => ({ incidents: [] }) });
    const { executeListIncidents } = await freshModule();
    await executeListIncidents({}, at(SINGLE_ORG_ID));
    expect((fetchStub.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: 'error' });
    await executeListIncidents({}, at(TENANT, 'https://api.incident.io'));
    expect(calls.map((c) => c.origin)).toEqual(['https://incident.acme.dev', 'https://api.incident.io']);
    // Checked, then resolved again by the connection's own lookup.
    expect(asked).toEqual(['incident.acme.dev', 'incident.acme.dev']);
  });

  it('refuses a redirect from api.incident.io: it would reach a host nothing checked', async () => {
    const asked = answerDns({});
    const fetch = redirectingFetch((url) => (url.host === 'api.incident.io' ? new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/' } }) : undefined));
    vi.stubGlobal('fetch', fetch);
    const { executeListIncidents } = await freshModule();
    await expect(executeListIncidents({}, at(TENANT, 'https://api.incident.io'))).rejects.toThrow(/fetch failed/);
    expect(fetch.visited.map((url) => new URL(url).host)).toEqual(['api.incident.io']);
    expect(asked).toEqual([]);
  });
});
