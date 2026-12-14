import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { expectLinearTime } from '@/test-utils/timing';
import { KNOWLEDGE_MAX_CHARS, ORG_CONFIG_SCHEMA_VERSION } from './schema';
import type { OrgConfigVersionRow } from './store';
import type { NewOrgConfigProposal } from './proposals-store';

/**
 * Proposing an org config edit. The stored versions and the proposals table
 * are in memory (proposals-store's SQL and its per-org lock are the real-DB
 * check's); the edits and the strict validation run for real.
 */

vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('./store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store')>()),
  getLatestOrgConfigVersion: vi.fn(),
}));
vi.mock('@/lib/roles/manage', () => ({ listUsers: vi.fn() }));

interface StoredProposal extends NewOrgConfigProposal {
  id: string;
  orgId: string;
  status: string;
}
const proposals: StoredProposal[] = [];
const audits: { orgId: string; actorEmail: string; action: string; metadata: Record<string, unknown> }[] = [];
const notified: { orgId: string; userIds: string[]; link: string }[] = [];

vi.mock('./proposals-store', () => ({
  insertProposal: vi.fn(async (orgId: string, row: NewOrgConfigProposal, audit: { actorEmail: string; action: string; metadata: Record<string, unknown> }, cap: number) => {
    const pending = proposals.filter((p) => p.orgId === orgId && p.status === 'pending');
    if (pending.length >= cap) return { kind: 'cap', pending: pending.length };
    const same = pending.find((p) => p.file === row.file && p.proposedContent === row.proposedContent);
    if (same) return { kind: 'duplicate', id: same.id };
    const id = `p-${proposals.length + 1}`;
    proposals.push({ ...row, id, orgId, status: 'pending' });
    audits.push({ orgId, ...audit, metadata: { ...audit.metadata, proposalId: id } });
    return { kind: 'created', id };
  }),
  insertProposalNotifications: vi.fn(async (orgId: string, userIds: string[], _title: string, _body: string, link: string) => {
    notified.push({ orgId, userIds, link });
  }),
  getProposal: vi.fn(),
  markProposalDecided: vi.fn(),
  decideProposal: vi.fn(),
}));

const { applyKnowledgeEdit, createOrgConfigProposal, MAX_PENDING_PROPOSALS, ProposalRefusal } = await import('./proposals');
const store = await import('./store');
const { listUsers } = await import('@/lib/roles/manage');

const ORG_YAML = 'org:\n  displayName: Acme\n  allowedEmailDomains: [example.com]\n';
const SEMANTIC_YAML = 'cubes:\n  - name: CUBE_X # the main one\n';
const KNOWLEDGE = '# Acme\n\n## Metrics\n\nRevenue is in USD.\n\n## Fiscal year\n\nStarts in February.\n';

let versions: OrgConfigVersionRow[];

function row(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return {
    id: 'v-3',
    version: 3,
    orgYaml: ORG_YAML,
    semanticYaml: SEMANTIC_YAML,
    knowledgeMd: KNOWLEDGE,
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
    ...overrides,
  };
}

const actor = { userId: 'u-admin', email: 'admin@example.com', sessionId: 's-1', messageId: 'm-1' };

function propose(edit: unknown, file = 'knowledge.md', orgId = SINGLE_ORG_ID) {
  return createOrgConfigProposal(orgId, actor, { file, edit, summary: 'Define ARR', rationale: 'User: "ARR excludes trials"' });
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProposalRefusal);
  return (err as Error).message;
}

beforeEach(() => {
  versions = [row()];
  proposals.length = 0;
  audits.length = 0;
  notified.length = 0;
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (org = SINGLE_ORG_ID) => versions.filter((v) => v.orgId === org).at(-1) ?? null);
  vi.mocked(listUsers).mockReset().mockResolvedValue([
    { id: 'u-admin', email: 'admin@example.com', role: 'admin', disabledAt: null, createdAt: null, lastActiveAt: null },
    { id: 'u-owner', email: 'owner@example.com', role: 'owner', disabledAt: null, createdAt: null, lastActiveAt: null },
    { id: 'u-gone', email: 'gone@example.com', role: 'admin', disabledAt: '2026-10-01T00:00:00Z', createdAt: null, lastActiveAt: null },
    { id: 'u-member', email: 'member@example.com', role: 'member', disabledAt: null, createdAt: null, lastActiveAt: null },
  ]);
});

describe('applyKnowledgeEdit', () => {
  it('replaces the one exact match', () => {
    expect(applyKnowledgeEdit(KNOWLEDGE, { op: 'replace', find: 'Starts in February.', replace: 'Starts in March.' })).toBe(KNOWLEDGE.replace('February', 'March'));
  });

  it('refuses a replace with no match, or more than one', () => {
    expect(() => applyKnowledgeEdit(KNOWLEDGE, { op: 'replace', find: 'Starts in May.', replace: 'x' })).toThrow(/not in knowledge\.md/);
    expect(() => applyKnowledgeEdit(KNOWLEDGE, { op: 'replace', find: '## ', replace: 'x' })).toThrow(/matches more than one place/);
  });

  it('counts overlapping matches: each of these is ambiguous, not one match', () => {
    expect(() => applyKnowledgeEdit('aaaa\n', { op: 'replace', find: 'aaa', replace: 'b' })).toThrow(/matches more than one place/);
    expect(() => applyKnowledgeEdit('ab ab ab\n', { op: 'replace', find: 'ab ab', replace: 'x' })).toThrow(/matches more than one place/);
    // A single, non-repeating match still goes through.
    expect(applyKnowledgeEdit('ab ab ab\n', { op: 'replace', find: 'ab ab ab', replace: 'x' })).toBe('x\n');
  });

  it('reads fences as the outline does: a ``` line inside a ```` block is code, not a close', () => {
    const md = ['## Notes', '', '````md', '```', '# comment', '```', '````', '', 'After.', '', '## Other', ''].join('\n');
    // "# comment" is code: not a heading to insert after, nor the end of the Notes section.
    expect(() => applyKnowledgeEdit(md, { op: 'insert_after_heading', heading: 'comment', text: 'x' })).toThrow(/no "comment" heading.*"Notes", "Other"/);
    expect(applyKnowledgeEdit(md, { op: 'insert_after_heading', heading: 'Notes', text: 'New.' })).toBe(md.replace('After.\n', 'After.\n\nNew.\n'));
    // ~~~ doesn't close ``` either.
    const tilde = '## A\n\n```\n~~~\n# not a heading\n```\n';
    expect(() => applyKnowledgeEdit(tilde, { op: 'insert_after_heading', heading: 'not a heading', text: 'x' })).toThrow(/no "not a heading" heading/);
  });

  it('adds to the end of the section under a heading, before the next one', () => {
    const out = applyKnowledgeEdit(KNOWLEDGE, { op: 'insert_after_heading', heading: '## metrics', text: 'ARR excludes trials.\n' });
    expect(out).toBe('# Acme\n\n## Metrics\n\nRevenue is in USD.\n\nARR excludes trials.\n\n## Fiscal year\n\nStarts in February.\n');
    // The last section, and a heading in a code fence isn't one.
    const fenced = '## Notes\n\n```md\n## Metrics\n```\n';
    expect(applyKnowledgeEdit(fenced, { op: 'insert_after_heading', heading: 'Notes', text: 'More.' })).toBe(`${fenced}\nMore.\n`);
    expect(() => applyKnowledgeEdit(fenced, { op: 'insert_after_heading', heading: 'Metrics', text: 'x' })).toThrow(/no "Metrics" heading.*"Notes"/);
  });

  it('keeps subsections in the section it adds to', () => {
    const md = '## Metrics\n\nA.\n\n### ARR\n\nB.\n\n## Other\n';
    expect(applyKnowledgeEdit(md, { op: 'insert_after_heading', heading: 'Metrics', text: 'C.' })).toBe('## Metrics\n\nA.\n\n### ARR\n\nB.\n\nC.\n\n## Other\n');
  });

  it('refuses an ambiguous heading', () => {
    expect(() => applyKnowledgeEdit('## A\n\n## A\n', { op: 'insert_after_heading', heading: 'A', text: 'x' })).toThrow(/2 "A" headings/);
  });

  it('appends a new section, and refuses one that exists', () => {
    expect(applyKnowledgeEdit(KNOWLEDGE, { op: 'append_section', heading: 'ARR', text: 'Excludes trials.' })).toBe(`${KNOWLEDGE}\n## ARR\n\nExcludes trials.\n`);
    expect(applyKnowledgeEdit('', { op: 'append_section', heading: 'ARR', text: 'Excludes trials.' })).toBe('## ARR\n\nExcludes trials.\n');
    expect(() => applyKnowledgeEdit(KNOWLEDGE, { op: 'append_section', heading: 'Fiscal Year', text: 'x' })).toThrow(/already has a "Fiscal year" heading/);
  });
});

describe('adversarial input (no quadratic regexes)', () => {
  // Each took seconds with the earlier regexes: a lazy heading group before an
  // optional closing run, and /\n+$/, backtrack over long runs. The heading
  // regex was cubic on the \r line (10 s at 1,600 chars), so that case is timed
  // at 12 → 384 chars, the others at 50 → 1,600: a synchronous call can't be
  // interrupted, so a cubic regression must stay small enough to fail.
  const cases: [string, (n: number) => [string, Parameters<typeof applyKnowledgeEdit>[1]], number][] = [
    ['a heading with a long run of spaces', (n) => [`# a${' '.repeat(n)}b\n`, { op: 'append_section', heading: 'X', text: 'y' }], 50],
    ['a heading of spaces ending in \\r', (n) => [`#${' '.repeat(n)}x\r\n`, { op: 'insert_after_heading', heading: 'x', text: 'y' }], 12],
    ['a long run of newlines before text', (n) => [`${'\n'.repeat(n)}x`, { op: 'append_section', heading: 'X', text: 'y' }], 50],
    ['inserted text that is a long whitespace line', (n) => ['## A\n', { op: 'insert_after_heading', heading: 'A', text: `a${' \t'.repeat(n / 2)}b` }], 50],
    ['a section followed by many blank lines', (n) => [`## A\n\nx${'\n'.repeat(n)}## B\n`, { op: 'insert_after_heading', heading: 'A', text: 'y' }], 50],
  ];
  it.each(cases)('handles %s in linear time', (_name, input, size) => {
    expectLinearTime((n) => {
      const [md, edit] = input(n);
      return () => applyKnowledgeEdit(md, edit);
    }, size);
  });

  it('refuses edit text over the cap before making the edit', async () => {
    const message = await refusal(propose({ op: 'replace', find: 'USD', replace: 'x'.repeat(KNOWLEDGE_MAX_CHARS) }));
    expect(message).toMatch(/would be at least [\d,]+ characters; the limit is 20,000/);
  });

  it('still reads headings with closing #s, tabs and CRLF', () => {
    expect(applyKnowledgeEdit('## Metrics ##\r\n\r\nA.\r\n', { op: 'insert_after_heading', heading: 'metrics', text: 'B.' })).toBe('## Metrics ##\r\n\r\nA.\r\n\nB.\n');
    expect(() => applyKnowledgeEdit('##\tFY\t#\n', { op: 'append_section', heading: 'FY', text: 'x' })).toThrow(/already has a "FY" heading/);
    expect(() => applyKnowledgeEdit('#NoSpace\n', { op: 'insert_after_heading', heading: 'NoSpace', text: 'x' })).toThrow(/no "NoSpace" heading/);
  });
});

describe('createOrgConfigProposal', () => {
  it('stores the edited latest file as pending, with its base version, audit row and the admins notified', async () => {
    const created = await propose({ op: 'append_section', heading: 'ARR', text: 'Excludes trials.' });
    expect(created).toEqual({ id: 'p-1', file: 'knowledge.md', baseVersion: 3, summary: 'Define ARR', link: '/settings/admin/files?proposal=p-1' });
    expect(proposals).toEqual([
      expect.objectContaining({
        orgId: SINGLE_ORG_ID,
        file: 'knowledge.md',
        baseVersion: 3,
        proposedContent: `${KNOWLEDGE}\n## ARR\n\nExcludes trials.\n`,
        rationale: 'User: "ARR excludes trials"',
        createdByUserId: 'u-admin',
        sessionId: 's-1',
        messageId: 'm-1',
        status: 'pending',
      }),
    ]);
    expect(audits).toEqual([
      { orgId: SINGLE_ORG_ID, actorEmail: 'admin@example.com', action: 'org_config.proposal_create', metadata: expect.objectContaining({ proposalId: 'p-1', baseVersion: 3 }) },
    ]);
    // Active admins but the proposer.
    expect(notified).toEqual([{ orgId: SINGLE_ORG_ID, userIds: ['u-owner'], link: '/settings/admin/files?proposal=p-1' }]);
  });

  it('proposes semantic.yaml edits through applySemanticEdit, keeping comments', async () => {
    await propose({ list: 'metrics', fields: { name: 'ARR', description: 'Excludes trials', kind: 'level', cube: 'CUBE_X', composite: null } }, 'semantic.yaml');
    expect(proposals[0].proposedContent).toContain('CUBE_X # the main one');
    expect(proposals[0].proposedContent).toMatch(/metrics:\n {2}- name: ARR\n {4}description: Excludes trials/);
  });

  it("proposes a routing rule's connection, checked against org.yaml's connections", async () => {
    const TWO_CONNECTIONS = `connections:
      finance:
        type: snowflake
        label: Finance
        description: Revenue marts.
        default: true
        account: acme-xy12345
        username: SVC
        warehouse: WH
        database: DB
        schema: S
        auth: { mode: pat, secretRef: secret:SF }
      app_db:
        type: postgres
        label: App
        description: App tables.
        host: db.example.com
        database: app
        user: reader
        schemas: [public]
        auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
    `;
    versions = [row({ orgYaml: TWO_CONNECTIONS, semanticYaml: 'cubes:\n  - name: CUBE_X\nroutingRules:\n  - when: signups\n    prefer: public.users\n' })];
    const fields = { when: 'signups', prefer: 'public.users', avoid: [], note: '' };
    await propose({ list: 'routingRules', item: 'signups', fields: { ...fields, connection: 'app_db' } }, 'semantic.yaml');
    expect(proposals[0].proposedContent).toContain('    prefer: public.users\n    connection: app_db\n');
    expect(await refusal(propose({ list: 'routingRules', item: 'signups', fields: { ...fields, connection: 'sales' } }, 'semantic.yaml'))).toMatch(/"sales" is not a connection in org\.yaml/);
  });

  describe("semantic.yaml's other lists and sections (the Semantic layer page's edit kinds)", () => {
    const SECTIONED = 'cubes:\n  - name: CUBE_X\nglossary:\n  - term: ARR # annual\n    definition: Annual recurring revenue\nmetricExamples: [tokens] # words\n';

    it('edits a glossary term by its term, and a section whole without an index', async () => {
      versions = [row({ semanticYaml: SECTIONED })];
      await propose({ list: 'glossary', item: 'ARR', fields: { term: 'ARR', definition: 'Excludes trials' } }, 'semantic.yaml');
      expect(proposals[0].proposedContent).toBe(SECTIONED.replace('Annual recurring revenue', 'Excludes trials'));
      await propose({ section: 'metricExamples', fields: ['tokens', 'seats'] }, 'semantic.yaml');
      expect(proposals[1].proposedContent).toBe(SECTIONED.replace('[tokens]', '[tokens, seats]'));
      await propose({ section: 'metricsDocTopics', yaml: '- revenue (ARR, MRR)\n' }, 'semantic.yaml');
      expect(proposals[2].proposedContent).toBe(`${SECTIONED}metricsDocTopics:\n  - revenue (ARR, MRR)\n`);
    });

    it('refuses a section edit that names an item or a list, or passes an index', async () => {
      versions = [row({ semanticYaml: SECTIONED })];
      expect(await refusal(propose({ section: 'metricExamples', item: 'tokens', fields: [] }, 'semantic.yaml'))).toMatch(/edited whole: give `section` without/);
      expect(await refusal(propose({ section: 'metricExamples', index: 0, delete: true }, 'semantic.yaml'))).toMatch(/not `index`/);
      expect(proposals).toEqual([]);
    });

    it("refuses, as the page does, a section edit that would re-point another item's alias", async () => {
      versions = [row({ semanticYaml: 'cubes:\n  - name: CUBE_X\nmetricExamples: [&t tokens]\nsiblingTables: [&t customers]\nmetricsDocTopics: [*t]\n' })];
      expect(await refusal(propose({ section: 'siblingTables', delete: true }, 'semantic.yaml'))).toMatch(/would leave \*t without its anchor &t/);
      expect(await refusal(propose({ section: 'metricExamples', yaml: '- &t other\n' }, 'semantic.yaml'))).toMatch(/would leave \*t without its anchor|defines the anchor &t/);
      expect(proposals).toEqual([]);
    });
  });

  describe('semantic.yaml items by name, not index', () => {
    const metrics = (names: string[]) => `cubes:\n  - name: CUBE_X\nmetrics:\n${names.map((n) => `  - name: ${n}\n    description: About ${n}\n`).join('')}`;

    it('targets the named item after the list was reordered between read and propose', async () => {
      // The agent read [ARR, MRR] (ARR at 0); an admin reordered it to [MRR, ARR] before the proposal.
      versions = [row({ semanticYaml: metrics(['MRR', 'ARR']) })];
      await propose({ list: 'metrics', item: 'ARR', delete: true }, 'semantic.yaml');
      expect(proposals[0].proposedContent).toBe(metrics(['MRR']));
      await propose({ list: 'metrics', item: 'MRR', fields: { name: 'MRR', description: 'Monthly', kind: 'unknown', cube: '', composite: null } }, 'semantic.yaml');
      expect(proposals[1].proposedContent).toContain('  - name: MRR\n    description: Monthly\n  - name: ARR\n    description: About ARR\n');
    });

    it('refuses an index, which may point at another item by the time it is applied', async () => {
      versions = [row({ semanticYaml: metrics(['MRR', 'ARR']) })];
      expect(await refusal(propose({ list: 'metrics', index: 0, delete: true }, 'semantic.yaml'))).toMatch(/with `item`.*not `index`/);
      expect(await refusal(propose({ list: 'metrics', index: null, fields: {} }, 'semantic.yaml'))).toMatch(/not `index`/);
      expect(proposals).toEqual([]);
    });

    it('refuses an item renamed or removed since it was read, listing the current ones', async () => {
      versions = [row({ semanticYaml: metrics(['MRR', 'Annual recurring revenue']) })];
      expect(await refusal(propose({ list: 'metrics', item: 'ARR', delete: true }, 'semantic.yaml'))).toMatch(/no metrics item "ARR".*renamed or removed.*"MRR", "Annual recurring revenue"/);
    });

    it('refuses an ambiguous name, a delete without one, and an unknown list', async () => {
      versions = [row({ semanticYaml: metrics(['ARR', 'ARR']) })];
      expect(await refusal(propose({ list: 'metrics', item: 'ARR', delete: true }, 'semantic.yaml'))).toMatch(/2 metrics items "ARR"/);
      expect(await refusal(propose({ list: 'metrics', delete: true }, 'semantic.yaml'))).toMatch(/Name the semantic\.yaml item to delete/);
      expect(await refusal(propose({ list: 'widgets', item: 'ARR', delete: true }, 'semantic.yaml'))).toMatch(/`list` must be one of/);
    });

    // As in the example fixture pack's semantic.yaml: three consecutive rules share one `when`, each preferring another table.
    const WHEN = 'Add-on **revenue recognition** as booked by finance, by month or day';
    const PREFERS = ['FINANCE.addon_recognition_monthly', 'FINANCE.addon_usage_monthly', 'FINANCE.addon_usage_daily'];
    const sharedWhen = `cubes:\n  - name: CUBE_X\nroutingRules:\n${PREFERS.map((p) => `  - when: "${WHEN}"\n    prefer: ${p}\n    avoid: [CUBE_X]\n`).join('')}`;

    it.each(PREFERS.map((p, i) => [i, p]))('edits rule %i of several sharing a when, picked by prefer', async (i, p) => {
      versions = [row({ semanticYaml: sharedWhen })];
      await propose({ list: 'routingRules', item: WHEN, prefer: p, fields: { when: WHEN, prefer: p, avoid: ['CUBE_X'], note: 'Closed book only' } }, 'semantic.yaml');
      const out = proposals[0].proposedContent;
      // Only that rule gained the note.
      expect(out.match(/note: Closed book only/g)).toHaveLength(1);
      expect(out).toContain(`prefer: ${p}\n    avoid: [CUBE_X]\n    note: Closed book only\n`);
      await propose({ list: 'routingRules', item: WHEN, prefer: p, delete: true }, 'semantic.yaml');
      expect(proposals[1].proposedContent).not.toContain(p);
      expect(proposals[1].proposedContent.match(/prefer:/g)).toHaveLength(2);
    });

    it('refuses a shared when without prefer, or with one that matches none, listing the candidates', async () => {
      versions = [row({ semanticYaml: sharedWhen })];
      const candidates = PREFERS.map((p) => `"${WHEN}" → ${p}`).join('; ');
      const noPrefer = await refusal(propose({ list: 'routingRules', item: WHEN, delete: true }, 'semantic.yaml'));
      expect(noPrefer).toContain('3 routing rules have this `when`; add `prefer`');
      expect(noPrefer).toContain(`Candidates: ${candidates}.`);
      const wrong = await refusal(propose({ list: 'routingRules', item: WHEN, prefer: 'FINANCE.nope', delete: true }, 'semantic.yaml'));
      expect(wrong).toContain('has prefer FINANCE.nope');
      expect(wrong).toContain(`Candidates: ${candidates}.`);
      expect(await refusal(propose({ list: 'metrics', item: 'ARR', prefer: 'x', delete: true }, 'semantic.yaml'))).toMatch(/`prefer` only picks an existing routing rule/);
      expect(proposals).toEqual([]);
    });

    it('addresses a routing rule by its when', async () => {
      versions = [row({ semanticYaml: 'cubes:\n  - name: CUBE_X\nroutingRules:\n  - when: revenue questions\n    prefer: CUBE_X\n' })];
      await propose({ list: 'routingRules', item: 'revenue questions', delete: true }, 'semantic.yaml');
      expect(proposals[0].proposedContent).not.toContain('revenue questions');
    });
  });

  it('refuses org.yaml and unknown files', async () => {
    expect(await refusal(propose({ op: 'replace', find: 'Acme', replace: 'X' }, 'org.yaml'))).toMatch(/org\.yaml can't be proposed/);
    expect(await refusal(propose({}, 'secrets.yaml'))).toMatch(/must be knowledge\.md or semantic\.yaml/);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('refuses an edit with no unique match, an ambiguous one, or a malformed one', async () => {
    expect(await refusal(propose({ op: 'replace', find: 'nowhere', replace: 'x' }))).toMatch(/not in knowledge\.md/);
    expect(await refusal(propose({ op: 'replace', find: '## ', replace: 'x' }))).toMatch(/matches more than one place/);
    expect(await refusal(propose({ op: 'rewrite', text: 'x' }))).toMatch(/^Invalid knowledge\.md edit/);
    expect(await refusal(propose({ list: 'metrics', item: 'NOPE', delete: true }, 'semantic.yaml'))).toMatch(/no metrics item "NOPE"/);
    expect(proposals).toEqual([]);
  });

  it('refuses invalid YAML and a result the schema rejects, naming the issue', async () => {
    expect(await refusal(propose({ list: 'cubes', yaml: 'name: [unclosed' }, 'semantic.yaml'))).toMatch(/Not valid YAML/);
    const message = await refusal(propose({ list: 'cubes', yaml: 'name: CUBE_Y\nbogus: 1\n' }, 'semantic.yaml'));
    expect(message).toMatch(/isn't a valid org config: semantic\.yaml:\d+ cubes\[1\]\.bogus/);
    expect(proposals).toEqual([]);
  });

  it('refuses a file over its cap', async () => {
    // Under the cap as text, over it once the new heading is added: the result is checked too.
    const text = 'x'.repeat(KNOWLEDGE_MAX_CHARS - KNOWLEDGE.trimEnd().length - 5);
    const message = await refusal(propose({ op: 'append_section', heading: 'Long', text }));
    expect(message).toMatch(/would be 20,\d{3} characters; the limit is 20,000/);
  });

  it('refuses an edit that changes nothing, a duplicate, an empty summary', async () => {
    expect(await refusal(propose({ op: 'replace', find: 'USD', replace: 'USD' }))).toMatch(/leaves knowledge\.md as it is/);
    await propose({ op: 'append_section', heading: 'ARR', text: 'Excludes trials.' });
    expect(await refusal(propose({ op: 'append_section', heading: 'ARR', text: 'Excludes trials.' }))).toMatch(/already waiting.*proposal=p-1/);
    expect(await refusal(createOrgConfigProposal(SINGLE_ORG_ID, actor, { file: 'knowledge.md', edit: {}, summary: '  ', rationale: '' }))).toMatch(/summary/);
  });

  it(`refuses past ${MAX_PENDING_PROPOSALS} pending proposals per org, counting only that org's`, async () => {
    for (let i = 0; i < MAX_PENDING_PROPOSALS; i++) await propose({ op: 'append_section', heading: `S${i}`, text: 'x' });
    expect(await refusal(propose({ op: 'append_section', heading: 'One more', text: 'x' }))).toMatch(/already has 20 proposals waiting/);
    versions.push(row({ orgId: 'org-b', version: 7 }));
    expect((await propose({ op: 'append_section', heading: 'One more', text: 'x' }, 'knowledge.md', 'org-b')).baseVersion).toBe(7);
  });

  it('edits the org\'s own latest version, never another org\'s', async () => {
    versions = [row({ orgId: 'org-b', version: 3, knowledgeMd: '## B\n' }), row({ version: 4, knowledgeMd: '## A\n' })];
    await propose({ op: 'insert_after_heading', heading: 'B', text: 'Fact.' }, 'knowledge.md', 'org-b');
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith('org-b');
    expect(proposals[0]).toMatchObject({ orgId: 'org-b', baseVersion: 3, proposedContent: '## B\n\nFact.\n' });
    expect(listUsers).toHaveBeenCalledWith('org-b');
  });

  it('refuses with no config saved, or one a newer build saved', async () => {
    versions = [];
    expect(await refusal(propose({ op: 'append_section', heading: 'A', text: 'x' }))).toMatch(/no saved config/);
    versions = [row({ schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 })];
    expect(await refusal(propose({ op: 'append_section', heading: 'A', text: 'x' }))).toMatch(/newer version of the app/);
  });

  it('still stores the proposal when notifying fails', async () => {
    vi.mocked(listUsers).mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await propose({ op: 'append_section', heading: 'ARR', text: 'x' })).id).toBe('p-1');
    spy.mockRestore();
  });
});
