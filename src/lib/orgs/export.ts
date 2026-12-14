import { and, asc, eq, getTableColumns, gt, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { db, getLockPool } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import {
  agentMemories,
  artifacts,
  brandAssets,
  customFonts,
  dashboardLabels,
  dashboards,
  dashboardVersions,
  dashboardWidgets,
  deckAssets,
  decks,
  deckSlides,
  deckThemes,
  deckVersions,
  labels,
  messages,
  organizations,
  orgMemberships,
  papers,
  artifactComments,
  paperAssets,
  paperLabels,
  paperVersions,
  profiles,
  scheduledQueries,
  scheduledQueryChecks,
  sessionLabels,
  sessions,
  SINGLE_ORG_ID,
  workflows,
} from '@/lib/db/schema';
import { advisoryLockKey } from '@/lib/scheduler/advisory-lock';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { listOrgSecretNames } from '@/lib/org-config/secrets';
import { connectionRef } from '@/lib/dashboards/portable';
import type { DeckTheme } from '@/lib/deck/types';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { redactUrlCredentials } from '@/lib/org-config/redact-url-credentials';
import { deploymentMemberCondition } from './membership';
import { readPaperJSON } from '@/lib/paper/sync';
import { paperToMarkdown } from '@/lib/paper/markdown';
import type { PMNode } from '@/lib/paper/types';

// Org export: everything an org would need to leave with its work,
// as one gzipped JSON-lines file, one record per line: {"type": ..., "data": ...}.
// First a manifest, last an `end` record with the counts; a file without the
// `end` line was cut off. Built with what Node has (no archive dependency):
// rows are read a page at a time as the response is read, so the file is
// never held whole, and the whole export stops at ORG_EXPORT_RECORD_CAP
// records or ORG_EXPORT_MAX_MS, whichever comes first.
//
// Secret values are never exported: `secret` records carry the name and when
// it was last set. Thumbnails (data URLs the app renders of itself) are left
// out; they are regenerated and would dominate the file. So are a paper's
// images (paper_assets; its `content` names them by assetId), and uploaded
// files' bytes (deck images, deck theme logos, custom fonts, brand assets):
// their records keep what names and describes them.
//
// Unless the owner opts in (`files`): then those uploaded files'
// bytes come as base64 in their records, a paper's images as `paper_asset`
// records, and a deck version's images the export doesn't already hold as
// `deck_version_asset` records and its logo in its snapshot, each read on its own query as the
// export reaches it (one file at a time; a pull of the stream holds at most
// CHUNK_BYTES of records plus one file), up to a size per file and in all. A file past either is left out, its record says why
// (`fileSkipped`), and `end` counts what was included and skipped. Off, the
// file is exactly as without the option.

export const ORG_EXPORT_FORMAT = 'query-new-org-export';
export const ORG_EXPORT_VERSION = 1;
/** Rows per query. */
export const EXPORT_PAGE_SIZE = 500;
/** Records after the manifest; past it, the export ends with `truncated: true`. */
export const ORG_EXPORT_RECORD_CAP = 1_000_000;
/** Past this the stream fails, so a stalled reader can't hold the org's export lock for good. */
export const ORG_EXPORT_MAX_MS = 30 * 60_000;
const CHUNK_BYTES = 1 << 20;

export type OrgExportRecordType =
  | 'manifest'
  | 'org_config'
  | 'secret'
  | 'member'
  | 'dashboard'
  | 'dashboard_widget'
  | 'dashboard_version'
  | 'paper'
  | 'paper_comment'
  | 'paper_version'
  | 'paper_asset'
  | 'deck'
  | 'deck_slide'
  | 'deck_asset'
  | 'deck_version'
  | 'deck_version_asset'
  | 'deck_theme'
  | 'workflow'
  | 'scheduled_query'
  | 'scheduled_query_check'
  | 'session'
  | 'message'
  | 'artifact'
  | 'label'
  | 'session_label'
  | 'dashboard_label'
  | 'paper_label'
  | 'agent_memory'
  | 'custom_font'
  | 'brand_asset'
  | 'end';

export interface OrgExportRecord {
  type: OrgExportRecordType;
  data: unknown;
  /** Not written: what became of the record's file, counted in `end` (with `files` only). */
  file?: OrgExportFile;
}

export type OrgExportFile = { bytes: number } | { skipped: OrgExportFileSkip };

/** Uploaded files' bytes, opted into: sizes are the files' own bytes (their base64 is a third more). */
export interface OrgExportFileLimits {
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const ORG_EXPORT_FILE_LIMITS: OrgExportFileLimits = { maxFileBytes: 10 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 };

/** Why a file's bytes were left out: bigger than maxFileBytes, more than maxTotalBytes has left, or its row gone meanwhile. */
export type OrgExportFileSkip = 'too_large' | 'total_limit' | 'missing';

export interface OrgExportFilesSummary {
  included: number;
  /** The included files' bytes. */
  bytes: number;
  skipped: Partial<Record<OrgExportFileSkip, number>>;
}

export interface OrgExportSummary {
  counts: Partial<Record<OrgExportRecordType, number>>;
  truncated: boolean;
  files?: OrgExportFilesSummary;
}

/**
 * Pages of rows keyed by a uuid `id`, in id order, from the first: `fetch`
 * gets the last id seen (null for the first page) and returns up to
 * EXPORT_PAGE_SIZE rows; a short page is the last.
 */
function byId<T extends { id: string }>(fetch: (after: string | null) => Promise<T[]>): AsyncGenerator<T> {
  return byKey(fetch, (row) => row.id);
}

/** As byId, keyed by another uuid column (a link table's, unique within the parent it is read under). */
async function* byKey<T>(fetch: (after: string | null) => Promise<T[]>, key: (row: T) => string): AsyncGenerator<T> {
  let after: string | null = null;
  for (;;) {
    const rows = await fetch(after);
    yield* rows;
    if (rows.length < EXPORT_PAGE_SIZE) return;
    after = key(rows[rows.length - 1]);
  }
}

/** `where`, and past `last` in id order. */
const after = (id: AnyColumn, last: string | null, where: SQL | undefined) => (last === null ? where : and(where, gt(id, last)));

const { thumbnail: _dashboardThumbnail, ...dashboardColumns } = getTableColumns(dashboards);
const { thumbnail: _versionThumbnail, ...versionColumns } = getTableColumns(dashboardVersions);
// The snapshot carries the dashboard's thumbnail too (buildDashboardSnapshot); dropped in SQL so it isn't even read.
const dashboardVersionColumns = {
  ...versionColumns,
  snapshot: sql<typeof dashboardVersions.$inferSelect.snapshot>`${dashboardVersions.snapshot} #- '{dashboard,thumbnail}'`.as('snapshot'),
};
const { thumbnail: _workflowThumbnail, ...workflowColumns } = getTableColumns(workflows);

/** jsonb `value` without the key at `path`; a value that isn't an object is kept as is (`#-` fails on a scalar). */
const withoutPath = (value: AnyColumn | SQL, path: string) =>
  sql`CASE WHEN jsonb_typeof(${value}) = 'object' THEN ${value} #- ${path}::text[] ELSE ${value} END`;

// A deck theme's logo keeps its mediaType, not its base64.
const { thumbnail: _deckThumbnail, ...deckBaseColumns } = getTableColumns(decks);
const deckColumns = { ...deckBaseColumns, theme: sql<typeof decks.$inferSelect.theme>`${withoutPath(decks.theme, '{logo,base64}')}`.as('theme') };
const deckThemeColumns = { ...getTableColumns(deckThemes), theme: sql<typeof deckThemes.$inferSelect.theme>`${withoutPath(deckThemes.theme, '{logo,base64}')}`.as('theme') };
const { data: _deckAssetData, ...deckAssetColumns } = getTableColumns(deckAssets);
// A version's snapshot holds its assets' images and the theme's logo (src/lib/deck/version-manager.ts): dropped in SQL too.
const deckSnapshot = deckVersions.snapshot;
const { thumbnail: _deckVersionThumbnail, ...deckVersionBaseColumns } = getTableColumns(deckVersions);
const deckVersionColumns = {
  ...deckVersionBaseColumns,
  // An object stays one through jsonb_set, so it is checked once, on the stored value.
  snapshot: sql<typeof deckVersions.$inferSelect.snapshot>`CASE WHEN jsonb_typeof(${deckSnapshot}) = 'object' THEN
    (CASE WHEN jsonb_typeof(${deckSnapshot}->'assets') = 'array' THEN jsonb_set(${deckSnapshot}, '{assets}', (
      SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(a) = 'object' THEN a - 'data' ELSE a END ORDER BY n), '[]'::jsonb)
      FROM jsonb_array_elements(${deckSnapshot}->'assets') WITH ORDINALITY AS t(a, n))) ELSE ${deckSnapshot} END) #- '{deck,theme,logo,base64}'
    ELSE ${deckSnapshot} END`.as('snapshot'),
};
/** A version snapshot's logo's base64 (null when it has none). */
const snapshotLogoBase64 = sql<string | null>`${deckSnapshot}->'deck'->'theme'->'logo'->>'base64'`;
/** With files, a version's logo's md5 too, to tell the deck's own logo from another without reading either. */
const deckVersionFileColumns = { ...deckVersionColumns, logoMd5: sql<string | null>`md5(${snapshotLogoBase64})`.as('logo_md5') };
/** The base64 of the image `assetId` in a version snapshot's assets (null when it has none). */
const snapshotAssetData = (assetId: string) =>
  sql<string | null>`(SELECT a->>'data' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${deckSnapshot}->'assets') = 'array' THEN ${deckSnapshot}->'assets' ELSE '[]'::jsonb END) AS t(a)
    WHERE jsonb_typeof(a) = 'object' AND a->>'id' = ${assetId} LIMIT 1)`;
const { content: _paperAssetContent, ...paperAssetColumns } = getTableColumns(paperAssets);
const { data: _fontData, ...customFontColumns } = getTableColumns(customFonts);
const { content: _brandAssetContent, ...brandAssetColumns } = getTableColumns(brandAssets);

/**
 * The bytes a base64 text holds (deck images and theme logos are stored so),
 * up to 2 over for its padding: from its length alone, which Postgres knows
 * without reading (detoasting) the value, so a file too big isn't read at all.
 */
const base64Bytes = (value: AnyColumn | SQL) => sql<number>`(octet_length(${value}) / 4 * 3)`;
/** A theme's logo's base64 (null when it has none). */
const logoBase64 = (theme: AnyColumn) => sql<string | null>`${theme}->'logo'->>'base64'`;

/** A stored file's size, and its bytes only when they fit in `allowed`, so a bigger one never leaves the database. */
interface StoredFile {
  size: number | null;
  bytes: string | Buffer | null;
}
const fileColumns = (bytes: AnyColumn | SQL, stored: 'base64' | 'bytea', allowed: number) => {
  const size = stored === 'base64' ? base64Bytes(bytes) : sql<number>`octet_length(${bytes})`;
  return { size: sql<number | null>`${size}`, bytes: sql<string | Buffer | null>`CASE WHEN ${size} <= ${allowed}::bigint THEN ${bytes} END` };
};

type FileOutcome = { base64: string; bytes: number } | { skipped: OrgExportFileSkip };

/**
 * Reads files one at a time within `limits`, keeping the running total:
 * `read` gets the most bytes it may return and returns the stored file, or
 * undefined when its row is gone. Called for a file its record describes, so
 * one without bytes now (a logo removed meanwhile) is missing too.
 */
function fileReader(limits: OrgExportFileLimits) {
  let total = 0;
  return async (read: (allowed: number) => Promise<StoredFile | undefined>): Promise<FileOutcome> => {
    const allowed = Math.max(0, Math.min(limits.maxFileBytes, limits.maxTotalBytes - total));
    const file = await read(allowed);
    if (!file || file.size === null) return { skipped: 'missing' };
    if (file.bytes === null || file.size > allowed) return { skipped: file.size > limits.maxFileBytes ? 'too_large' : 'total_limit' };
    total += file.size;
    return { base64: typeof file.bytes === 'string' ? file.bytes : file.bytes.toString('base64'), bytes: file.size };
  };
}

/** A record with its file: put in by `put`, or `fileSkipped` saying why not. */
function withFile<T extends object>(type: OrgExportRecordType, data: T, file: FileOutcome, put: (data: T, base64: string) => T): OrgExportRecord {
  if ('skipped' in file) return { type, data: { ...data, fileSkipped: file.skipped }, file };
  return { type, data: put(data, file.base64), file: { bytes: file.bytes } };
}

const putLogo = <T extends { theme: DeckTheme | null }>(row: T, base64: string): T => ({ ...row, theme: { ...row.theme!, logo: { ...row.theme!.logo!, base64 } } });

/** A file's outcome as `end` counts it. */
const counted = (file: FileOutcome): OrgExportFile => ('skipped' in file ? file : { bytes: file.bytes });

/**
 * Whether a deck image's outcome settles its id for the rest of the deck: included, or left out
 * for a reason another copy would hit too (its bytes never change under an id, and the total only
 * grows). A copy that was missing may still be in another version.
 */
const settles = (file: FileOutcome) => !('skipped' in file) || file.skipped !== 'missing';

/** The file's bytes in `item` as `key`, or `fileSkipped` saying why not. */
const placeFile = (item: Record<string, unknown>, key: string, file: FileOutcome) => ('skipped' in file ? { ...item, fileSkipped: file.skipped } : { ...item, [key]: file.base64 });

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A paper's content and Markdown; one that can't be read exports without them, not failing the whole export. */
export async function paperContent(paperId: string, orgId: string): Promise<{ content: PMNode | null; markdown: string }> {
  try {
    const content = await readPaperJSON(paperId, orgId);
    return { content, markdown: content ? paperToMarkdown(content) : '' };
  } catch (error) {
    console.warn(`[org-export] org ${orgId}: paper ${paperId} unreadable:`, error instanceof Error ? error.message : error);
    return { content: null, markdown: '' };
  }
}

/**
 * The export's records, manifest first, without the `end` record. Every query
 * filters by `orgId`; tables without org_id are read through a parent row
 * that does. Run each step in the org's scope (DB_RLS): orgExportStream does.
 * With `files`, uploaded files' bytes within those limits (pass `files: true`
 * to orgExportStream too, for the count in `end`).
 */
export async function* orgExportRecords(orgId: string, exportedAt: Date, options: { files?: OrgExportFileLimits } = {}): AsyncGenerator<OrgExportRecord> {
  const file = options.files ? fileReader(options.files) : null;
  const [org] = await db
    .select({ id: organizations.id, slug: organizations.slug, name: organizations.name, createdAt: organizations.createdAt })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!org) throw new Error(`[org-export] org ${orgId} not found`);
  yield {
    type: 'manifest',
    data: {
      format: ORG_EXPORT_FORMAT,
      version: ORG_EXPORT_VERSION,
      exportedAt: exportedAt.toISOString(),
      org,
      notes: options.files
        ? "Secret values are never exported: `secret` records list names only. Thumbnails are left out. The bytes of paper images (a `paper_asset`'s `content`, the image a paper's `content` names by `assetId`), deck images (a `deck_asset`'s `data`), deck theme logos (`theme.logo.base64`), custom fonts (a `custom_font`'s `data`) and brand assets (a `brand_asset`'s `content`) are included as base64, each up to `files.maxFileBytes` and all together up to `files.maxTotalBytes`: a record whose file was left out says why in `fileSkipped`, and `end` counts them. A deck version's images are in the `deck_asset` with their id or, once per deck, in a `deck_version_asset` (`data`) with it; its snapshot has the logo's `base64` only when it isn't the deck's own (a logo left out says why in `fileSkipped`). Files uploaded in chat (images and PDFs in a message's `metadata`) are included as stored."
        : "Secret values are never exported: `secret` records list names only. Thumbnails and paper images are left out (a paper's `content` names its images by `assetId`), and so are the bytes of deck images, deck theme logos, custom fonts and brand assets: their records describe them. Files uploaded in chat (images and PDFs in a message's `metadata`) are included as stored.",
      ...(options.files ? { files: options.files } : {}),
    },
  };

  // The current config only: the history is in Settings → Admin → Config history.
  const config = await getLatestOrgConfigVersion(orgId);
  if (config) {
    yield {
      type: 'org_config',
      data: {
        version: config.version,
        schemaVersion: config.schemaVersion,
        createdAt: config.createdAt,
        // Credentials in a URL are secrets too (a version saved before they were refused may hold some).
        files: { 'org.yaml': redactUrlCredentials(config.orgYaml), 'semantic.yaml': config.semanticYaml, 'knowledge.md': config.knowledgeMd, 'evals.yaml': config.evalsYaml },
      },
    };
  }
  for (const secret of await listOrgSecretNames(orgId)) yield { type: 'secret', data: { name: secret.name, updatedAt: secret.updatedAt } };

  // Who the user ids in the other records are.
  yield* members(orgId);

  // A widget's `connection` names its connection_id's label and type, as a dashboard export does (W.8).
  const connections = await listPortableConnections(orgId).catch((error) => {
    console.warn(`[org-export] org ${orgId}: connections unreadable:`, error instanceof Error ? error.message : error);
    return [];
  });

  for await (const dashboard of byId((last) =>
    db.select(dashboardColumns).from(dashboards).where(after(dashboards.id, last, eq(dashboards.orgId, orgId))).orderBy(asc(dashboards.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'dashboard', data: dashboard };
    for await (const widget of byId((last) =>
      db.select().from(dashboardWidgets).where(after(dashboardWidgets.id, last, eq(dashboardWidgets.dashboardId, dashboard.id))).orderBy(asc(dashboardWidgets.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'dashboard_widget', data: { ...widget, connection: connectionRef(widget, connections) } };
    }
    for await (const version of byId((last) =>
      db.select(dashboardVersionColumns).from(dashboardVersions).where(after(dashboardVersions.id, last, eq(dashboardVersions.dashboardId, dashboard.id))).orderBy(asc(dashboardVersions.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'dashboard_version', data: version };
    }
  }

  // A paper's content as ProseMirror JSON and Markdown, not its Yjs state
  // (binary, and only this app reads it); then its threads and versions.
  const { ydocState: _ydocState, ...paperColumns } = getTableColumns(papers);
  for await (const paper of byId((last) =>
    db.select(paperColumns).from(papers).where(after(papers.id, last, eq(papers.orgId, orgId))).orderBy(asc(papers.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'paper', data: { ...paper, ...(await paperContent(paper.id, orgId)) } };
    for await (const comment of byId((last) =>
      db.select().from(artifactComments).where(after(artifactComments.id, last, eq(artifactComments.paperId, paper.id))).orderBy(asc(artifactComments.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'paper_comment', data: comment };
    }
    for await (const version of byId((last) =>
      db.select().from(paperVersions).where(after(paperVersions.id, last, and(eq(paperVersions.paperId, paper.id), eq(paperVersions.orgId, orgId)))).orderBy(asc(paperVersions.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'paper_version', data: version };
    }
    // With files only: without them a paper's images are left out, as before.
    if (!file) continue;
    for await (const asset of byId((last) =>
      db.select(paperAssetColumns).from(paperAssets).where(after(paperAssets.id, last, and(eq(paperAssets.paperId, paper.id), eq(paperAssets.orgId, orgId)))).orderBy(asc(paperAssets.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      const bytes = await file(async (allowed) => (await db.select(fileColumns(paperAssets.content, 'bytea', allowed)).from(paperAssets).where(and(eq(paperAssets.id, asset.id), eq(paperAssets.orgId, orgId))).limit(1))[0]);
      yield withFile('paper_asset', asset, bytes, (row, content) => ({ ...row, content }));
    }
  }

  // A deck's slides, images (without their bytes) and versions; then the org's saved deck themes.
  for await (const deck of byId((last) =>
    db.select(deckColumns).from(decks).where(after(decks.id, last, eq(decks.orgId, orgId))).orderBy(asc(decks.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    // With files, the deck's images settled so far (settles), so a version neither repeats nor re-reads
    // one: by id, as a deck_asset's bytes never change; and the md5 of the deck's logo.
    const settledAssets = new Set<string>();
    let heldLogo: string | null = null;
    if (file && deck.theme?.logo) {
      let md5: string | null = null;
      const logo = await file(async (allowed) => {
        const [row] = await db
          .select({ ...fileColumns(logoBase64(decks.theme), 'base64', allowed), md5: sql<string | null>`md5(${logoBase64(decks.theme)})` })
          .from(decks)
          .where(and(eq(decks.id, deck.id), eq(decks.orgId, orgId)))
          .limit(1);
        md5 = row?.md5 ?? null;
        return row;
      });
      if (!('skipped' in logo)) heldLogo = md5;
      yield withFile('deck', deck, logo, putLogo);
    } else {
      yield { type: 'deck', data: deck };
    }
    for await (const slide of byId((last) =>
      db.select().from(deckSlides).where(after(deckSlides.id, last, eq(deckSlides.deckId, deck.id))).orderBy(asc(deckSlides.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'deck_slide', data: slide };
    }
    for await (const asset of byId((last) =>
      db.select(deckAssetColumns).from(deckAssets).where(after(deckAssets.id, last, eq(deckAssets.deckId, deck.id))).orderBy(asc(deckAssets.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      if (!file) {
        yield { type: 'deck_asset', data: asset };
        continue;
      }
      const image = await file(
        async (allowed) =>
          (
            await db
              .select(fileColumns(deckAssets.data, 'base64', allowed))
              .from(deckAssets)
              .innerJoin(decks, eq(decks.id, deckAssets.deckId))
              .where(and(eq(deckAssets.id, asset.id), eq(decks.orgId, orgId)))
              .limit(1)
          )[0],
      );
      if (settles(image)) settledAssets.add(asset.id);
      yield withFile('deck_asset', asset, image, (row, data) => ({ ...row, data }));
    }
    if (!file) {
      for await (const version of byId((last) =>
        db.select(deckVersionColumns).from(deckVersions).where(after(deckVersions.id, last, eq(deckVersions.deckId, deck.id))).orderBy(asc(deckVersions.id)).limit(EXPORT_PAGE_SIZE),
      )) {
        yield { type: 'deck_version', data: version };
      }
      continue;
    }
    // A version holds the images it had then: one since replaced is only there. An image's
    // bytes come once per deck, as a deck_version_asset after the first version that has them, and not
    // at all when the deck's own came or was too big; each its own record, so one file is held at a
    // time. A logo's in each version whose logo isn't the deck's (a logo is at most 40 KB of base64).
    for await (const { logoMd5, ...version } of byId((last) =>
      db.select(deckVersionFileColumns).from(deckVersions).where(after(deckVersions.id, last, eq(deckVersions.deckId, deck.id))).orderBy(asc(deckVersions.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      const read = (bytes: SQL<string | null>) =>
        file(async (allowed) => (await db.select(fileColumns(bytes, 'base64', allowed)).from(deckVersions).innerJoin(decks, eq(decks.id, deckVersions.deckId)).where(and(eq(deckVersions.id, version.id), eq(decks.orgId, orgId))).limit(1))[0]);
      const snapshot: unknown = version.snapshot;
      if (isObject(snapshot) && isObject(snapshot.deck) && isObject(snapshot.deck.theme) && isObject(snapshot.deck.theme.logo) && logoMd5 !== null && logoMd5 !== heldLogo) {
        const logo = await read(snapshotLogoBase64);
        const theme = { ...snapshot.deck.theme, logo: placeFile(snapshot.deck.theme.logo, 'base64', logo) };
        yield { type: 'deck_version', data: { ...version, snapshot: { ...snapshot, deck: { ...snapshot.deck, theme } } }, file: counted(logo) };
      } else {
        yield { type: 'deck_version', data: version };
      }
      if (!isObject(snapshot) || !Array.isArray(snapshot.assets)) continue;
      for (const item of snapshot.assets) {
        if (!isObject(item) || typeof item.id !== 'string' || settledAssets.has(item.id)) continue;
        const image = await read(snapshotAssetData(item.id));
        if (settles(image)) settledAssets.add(item.id);
        yield withFile('deck_version_asset', { id: item.id, deckId: deck.id, deckVersionId: version.id }, image, (row, data) => ({ ...row, data }));
      }
    }
  }
  for await (const theme of byId((last) =>
    db.select(deckThemeColumns).from(deckThemes).where(after(deckThemes.id, last, eq(deckThemes.orgId, orgId))).orderBy(asc(deckThemes.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    if (file && theme.theme?.logo) {
      const logo = await file(async (allowed) => (await db.select(fileColumns(logoBase64(deckThemes.theme), 'base64', allowed)).from(deckThemes).where(and(eq(deckThemes.id, theme.id), eq(deckThemes.orgId, orgId))).limit(1))[0]);
      yield withFile('deck_theme', theme, logo, putLogo);
    } else {
      yield { type: 'deck_theme', data: theme };
    }
  }

  // A workflow's app_queries are its saved queries.
  for await (const workflow of byId((last) =>
    db.select(workflowColumns).from(workflows).where(after(workflows.id, last, eq(workflows.orgId, orgId))).orderBy(asc(workflows.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'workflow', data: workflow };
  }

  for await (const query of byId((last) =>
    db.select().from(scheduledQueries).where(after(scheduledQueries.id, last, eq(scheduledQueries.orgId, orgId))).orderBy(asc(scheduledQueries.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'scheduled_query', data: query };
    // Soft-deleted checks too: the export is the org's whole record.
    for await (const check of byId((last) =>
      db.select().from(scheduledQueryChecks).where(after(scheduledQueryChecks.id, last, and(eq(scheduledQueryChecks.scheduledQueryId, query.id), eq(scheduledQueryChecks.orgId, orgId)))).orderBy(asc(scheduledQueryChecks.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'scheduled_query_check', data: check };
    }
  }

  for await (const session of byId((last) =>
    db.select().from(sessions).where(after(sessions.id, last, eq(sessions.orgId, orgId))).orderBy(asc(sessions.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'session', data: session };
    for await (const message of byId((last) =>
      db.select().from(messages).where(after(messages.id, last, eq(messages.sessionId, session.id))).orderBy(asc(messages.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'message', data: message };
    }
    // A chart's or table's own copy of its SQL (`query`), the only one left once the chart's SQL is edited.
    for await (const artifact of byId((last) =>
      db.select().from(artifacts).where(after(artifacts.id, last, eq(artifacts.sessionId, session.id))).orderBy(asc(artifacts.id)).limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'artifact', data: artifact };
    }
  }

  // Each label, followed by the org's sessions, dashboards and papers that carry it.
  for await (const label of byId((last) =>
    db.select().from(labels).where(after(labels.id, last, eq(labels.orgId, orgId))).orderBy(asc(labels.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'label', data: label };
    for await (const link of byKey(
      (last) =>
        db
          .select(getTableColumns(sessionLabels))
          .from(sessionLabels)
          .innerJoin(sessions, eq(sessions.id, sessionLabels.sessionId))
          .where(after(sessionLabels.sessionId, last, and(eq(sessionLabels.labelId, label.id), eq(sessions.orgId, orgId))))
          .orderBy(asc(sessionLabels.sessionId))
          .limit(EXPORT_PAGE_SIZE),
      (row) => row.sessionId,
    )) {
      yield { type: 'session_label', data: link };
    }
    for await (const link of byKey(
      (last) =>
        db
          .select(getTableColumns(dashboardLabels))
          .from(dashboardLabels)
          .innerJoin(dashboards, eq(dashboards.id, dashboardLabels.dashboardId))
          .where(after(dashboardLabels.dashboardId, last, and(eq(dashboardLabels.labelId, label.id), eq(dashboards.orgId, orgId))))
          .orderBy(asc(dashboardLabels.dashboardId))
          .limit(EXPORT_PAGE_SIZE),
      (row) => row.dashboardId,
    )) {
      yield { type: 'dashboard_label', data: link };
    }
    for await (const link of byKey(
      (last) =>
        db
          .select(getTableColumns(paperLabels))
          .from(paperLabels)
          .innerJoin(papers, eq(papers.id, paperLabels.paperId))
          .where(after(paperLabels.paperId, last, and(eq(paperLabels.labelId, label.id), eq(papers.orgId, orgId))))
          .orderBy(asc(paperLabels.paperId))
          .limit(EXPORT_PAGE_SIZE),
      (row) => row.paperId,
    )) {
      yield { type: 'paper_label', data: link };
    }
  }

  // What the agent remembers for each of the org's people, as their private conversations are exported too.
  for await (const memory of byId((last) =>
    db.select().from(agentMemories).where(after(agentMemories.id, last, eq(agentMemories.orgId, orgId))).orderBy(asc(agentMemories.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'agent_memory', data: memory };
  }

  for await (const font of byId((last) =>
    db.select(customFontColumns).from(customFonts).where(after(customFonts.id, last, eq(customFonts.orgId, orgId))).orderBy(asc(customFonts.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    if (!file) {
      yield { type: 'custom_font', data: font };
      continue;
    }
    const bytes = await file(async (allowed) => (await db.select(fileColumns(customFonts.data, 'bytea', allowed)).from(customFonts).where(and(eq(customFonts.id, font.id), eq(customFonts.orgId, orgId))).limit(1))[0]);
    yield withFile('custom_font', font, bytes, (row, data) => ({ ...row, data }));
  }

  for await (const asset of byId((last) =>
    db.select(brandAssetColumns).from(brandAssets).where(after(brandAssets.id, last, eq(brandAssets.orgId, orgId))).orderBy(asc(brandAssets.id)).limit(EXPORT_PAGE_SIZE),
  )) {
    if (!file) {
      yield { type: 'brand_asset', data: asset };
      continue;
    }
    const bytes = await file(async (allowed) => (await db.select(fileColumns(brandAssets.content, 'bytea', allowed)).from(brandAssets).where(and(eq(brandAssets.id, asset.id), eq(brandAssets.orgId, orgId))).limit(1))[0]);
    yield withFile('brand_asset', asset, bytes, (row, content) => ({ ...row, content }));
  }
}

/** The org's people: memberships, or for the deployment's own org every active profile its sign-in policy admits (src/lib/orgs/membership.ts). */
async function* members(orgId: string): AsyncGenerator<OrgExportRecord> {
  if (orgId === SINGLE_ORG_ID) {
    const admitted = await deploymentMemberCondition(profiles.email, profiles.role);
    for await (const p of byId((last) =>
      db
        .select({ id: profiles.id, email: profiles.email, role: profiles.role })
        .from(profiles)
        .where(after(profiles.id, last, sql`${profiles.removedAt} IS NULL AND ${admitted}`))
        .orderBy(asc(profiles.id))
        .limit(EXPORT_PAGE_SIZE),
    )) {
      yield { type: 'member', data: { userId: p.id, email: p.email, role: p.role } };
    }
    return;
  }
  for await (const m of byId((last) =>
    db
      .select({ id: orgMemberships.id, userId: orgMemberships.profileId, email: profiles.email, role: orgMemberships.role })
      .from(orgMemberships)
      .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
      .where(after(orgMemberships.id, last, eq(orgMemberships.orgId, orgId)))
      .orderBy(asc(orgMemberships.id))
      .limit(EXPORT_PAGE_SIZE),
  )) {
    yield { type: 'member', data: { userId: m.userId, email: m.email, role: m.role } };
  }
}

export interface OrgExportStreamOptions {
  orgId: string;
  records: AsyncIterator<OrgExportRecord>;
  /** Called once when the stream ends, however it ends: done, cut off, failed or cancelled by the reader. */
  onClose: (outcome: { summary: OrgExportSummary; error?: unknown }) => void | Promise<void>;
  /** The records carry files (orgExportRecords' `files`): count them in `end`. */
  files?: boolean;
  cap?: number;
  maxMs?: number;
  now?: () => number;
}

/**
 * The export as JSON lines (not yet compressed): `records` pulled one batch at
 * a time as the reader asks, each pull in the org's scope (the stream is read
 * after the route returns, outside its scope), then the `end` record.
 */
export function orgExportStream({ orgId, records, onClose, files = false, cap = ORG_EXPORT_RECORD_CAP, maxMs = ORG_EXPORT_MAX_MS, now = Date.now }: OrgExportStreamOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const deadline = now() + maxMs;
  const summary: OrgExportSummary = files ? { counts: {}, truncated: false, files: { included: 0, bytes: 0, skipped: {} } } : { counts: {}, truncated: false };
  let sent = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = async (error?: unknown) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    await onClose(error === undefined ? { summary } : { summary, error });
  };
  const line = (record: OrgExportRecord) => JSON.stringify({ type: record.type, data: record.data }) + '\n';
  const countFile = (file: OrgExportRecord['file']) => {
    if (!file || !summary.files) return;
    if ('skipped' in file) summary.files.skipped[file.skipped] = (summary.files.skipped[file.skipped] ?? 0) + 1;
    else {
      summary.files.included++;
      summary.files.bytes += file.bytes;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Also when nothing reads the stream at all, so the lock can't outlive the deadline.
      timer = setTimeout(() => {
        const err = new Error(`[org-export] org ${orgId}: still running after ${maxMs} ms; stopped`);
        void records.return?.(undefined)?.catch(() => {});
        void close(err).finally(() => controller.error(err));
      }, maxMs);
      timer.unref?.();
    },
    async pull(controller) {
      try {
        if (now() > deadline) throw new Error(`[org-export] org ${orgId}: still running after ${maxMs} ms; stopped`);
        let chunk = '';
        let finished = false;
        // Up to a page of records or 1 MiB per pull, so one pull stays small.
        for (let i = 0; i < EXPORT_PAGE_SIZE && chunk.length < CHUNK_BYTES; i++) {
          const next = await runWithOrg(orgId, () => records.next());
          if (next.done) {
            finished = true;
            break;
          }
          if (next.value.type !== 'manifest' && sent >= cap) {
            summary.truncated = true;
            finished = true;
            break;
          }
          chunk += line(next.value);
          summary.counts[next.value.type] = (summary.counts[next.value.type] ?? 0) + 1;
          countFile(next.value.file);
          if (next.value.type !== 'manifest') sent++;
        }
        if (finished) chunk += line({ type: 'end', data: { counts: summary.counts, truncated: summary.truncated, ...(summary.files ? { files: summary.files } : {}) } });
        if (chunk) controller.enqueue(encoder.encode(chunk));
        if (finished) {
          controller.close();
          await records.return?.(undefined);
          await close();
        }
      } catch (err) {
        await records.return?.(undefined)?.catch(() => {});
        await close(err);
        controller.error(err);
      }
    },
    async cancel(reason) {
      await records.return?.(undefined)?.catch(() => {});
      await close(reason ?? new Error('cancelled by the reader'));
    },
  });
}

/**
 * Exports streaming at once in this process, whatever the org: each pins a
 * connection of the lock pool, which the scheduler's advisory locks share.
 */
export const MAX_CONCURRENT_EXPORTS = 3;
let running = 0;

export type OrgExportLock = { release: () => Promise<void> };

/**
 * One export at a time per org, across replicas: a session advisory lock on a
 * connection of the lock pool, held until `release` (the stream's end). The
 * connection dropping frees it too. 'org' when another export of the org holds
 * it; 'server' when this process already streams MAX_CONCURRENT_EXPORTS.
 */
export async function tryLockOrgExport(orgId: string): Promise<OrgExportLock | 'org' | 'server'> {
  if (running >= MAX_CONCURRENT_EXPORTS) return 'server';
  // Counted before the first await, so concurrent requests can't all pass the check.
  running++;
  let locked = false;
  let client: PoolClient | undefined;
  try {
    client = await getLockPool().connect();
    const res = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [advisoryLockKey(`org-export:${orgId}`)]);
    locked = res.rows[0]?.locked === true;
  } finally {
    if (!locked) {
      client?.release();
      running--;
    }
  }
  if (!locked) return 'org';
  const held = client!;
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      running--;
      let error: Error | undefined;
      try {
        await held.query('SELECT pg_advisory_unlock($1::bigint)', [advisoryLockKey(`org-export:${orgId}`)]);
      } catch (err) {
        // Destroying the connection is what frees the lock then.
        error = err instanceof Error ? err : new Error(String(err));
        console.error(`[org-export] org ${orgId}: could not release the export lock:`, error.message);
      }
      held.release(error);
    },
  };
}
