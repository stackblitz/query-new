# Org export

An org owner downloads the org's config, dashboards, papers, decks, apps, scheduled queries,
conversations, labels, agent memories, custom fonts and brand assets (what's left out:
[below](#left-out)) from **Settings → Admin → Export data**
(`GET /api/admin/org-export`). Code: `src/lib/orgs/export.ts`. **Download with files**
(`?files=1`) also includes the uploaded files' bytes: [Files](#files).

## Who and when

- Owners only, of the org they are acting in. Admins and members get 403; an impersonating admin is
  checked as themselves.
- One export at a time per org, across replicas: a Postgres session advisory lock
  (`org-export:<org id>`) held on a lock-pool connection for as long as the download streams. A second
  request gets 409 (the page's link sends the browser back to the page with the reason). Each export
  pins a connection of the pool the scheduler's locks use, so one process streams at most
  `MAX_CONCURRENT_EXPORTS` (3) at once, whatever the org; past that, 503.
- Audited: `org.export` is written before anything is read (with the file limits, when files are
  included), and if that write fails nothing is sent.
  When the stream ends, `org.export_end` records the counts, whether it was cut off, and any error
  (best effort: the data has been sent by then).

## Format

One gzipped JSON-lines file, `<slug>-export-<UTC date>.jsonl.gz`, one record per line:
`{"type": "...", "data": {...}}`. Rows keep their database field names (camelCase) and ids, so
references between records (a message's `sessionId`, a dashboard's `userId`) can be followed within
the file. They can also dangle:

- The file is not a point-in-time snapshot: each section is read as the download goes, so a row
  deleted or added meanwhile can be missing from one section and referenced by another (a dashboard
  whose session was deleted before the sessions were read).
- `member` records are the org's current people: content by someone who left the org keeps a
  `userId` that no `member` record has.

A reader should skip record types it doesn't know: new types can appear without a change of
`version`, which changes when an existing record's shape does.

| type | what |
| --- | --- |
| `manifest` | Always first: format (`query-new-org-export`), version, export time, the org's id, slug and name. |
| `org_config` | The current config version: `org.yaml`, `semantic.yaml`, `knowledge.md`, `evals.yaml`. Earlier versions are in Config history. |
| `secret` | A secret's **name** and when it was last set. Values are never exported, encrypted or not. |
| `member` | The org's people: user id, email, role. |
| `dashboard`, `dashboard_widget`, `dashboard_version` | Each dashboard, followed by its widgets and every saved version. |
| `paper`, `paper_comment`, `paper_version`, `paper_asset` | Each paper, with its content as ProseMirror JSON (`content`) and as Markdown (`markdown`), followed by its comment threads (a thread's top-level comment id is the `threadId` of its `comment` mark in `content`), every saved version and, [with files](#files) only, its images. |
| `deck`, `deck_slide`, `deck_asset`, `deck_version`, `deck_version_asset` | Each deck, followed by its slides, its images and every saved version, each version, [with files](#deck-versions) only, followed by the images only it holds. An image's bytes are left out: a `deck_asset` has its id (a slide's `assetId`), type, caption, alt text and source note; a version's `snapshot.assets` likewise. A theme's logo keeps its `mediaType` without its `base64`. |
| `deck_theme` | The deck themes the org's people saved, logo as in `deck`. |
| `workflow` | Apps, with their files and saved queries (`appQueries`). |
| `scheduled_query`, `scheduled_query_check` | Scheduled queries with their schedule and alert settings, each followed by its checks (soft-deleted ones included). |
| `session`, `message`, `artifact` | Every conversation in the org (private ones included: the org owns them), each followed by its messages, then its artifacts (charts, tables, KPIs, documents, story blocks), with the SQL behind a chart or table (`query`, `queryParams`, `connectionId`): once a chart's SQL is edited, this is the only copy of the query. Messages come in id order: sort them by `createdAt` for the conversation's order. |
| `label`, `session_label`, `dashboard_label`, `paper_label` | Each label, followed by the org's sessions, dashboards and papers that carry it (`sessionId` / `dashboardId` / `paperId`, `labelId`). |
| `agent_memory` | What the agent remembers for each of the org's people (`userId`, `path`, `content`), private like their conversations and exported with them. |
| `custom_font` | Uploaded font faces: family, style, weight, file name, type and size, not the file. |
| `brand_asset` | Uploaded logos and favicons: kind, type, SHA-256 and uploader, not the image. |
| `end` | Always last: the count per type, and `truncated`; with files, `files` too (below). A file without it was cut off (the download failed). |

### Files

With `?files=1` (the page's **Download with files**), the bytes of uploaded files come as base64 in
the records that describe them:

| record | field |
| --- | --- |
| `paper_asset` | `content`: the image a paper's `content` names by `assetId` (the record's `id`), with its `contentType`, `sha256` and `bytes`. Written only with files. |
| `deck_asset` | `data`, as the app stores it: `data:<mediaType>;base64,<data>` is the image a slide's `assetId` names. |
| `deck`, `deck_theme` | `theme.logo.base64`. |
| `deck_version` | `snapshot.deck.theme.logo.base64`, unless it is the deck's: [below](#deck-versions). |
| `deck_version_asset` | `data`: an image of a version's `snapshot.assets` the export doesn't already hold, by its `id`, with `deckId` and `deckVersionId`. Written only with files: [below](#deck-versions). |
| `custom_font` | `data`. |
| `brand_asset` | `content`. |

Each file up to `maxFileBytes` (10 MB) and all of them together up to `maxTotalBytes` (512 MB), in
the files' own bytes (the base64 is a third more); the manifest's `files` names the limits. A file
past either is left out, with `fileSkipped` on its record: `too_large` (over `maxFileBytes`),
`total_limit` (more than the total has left; a smaller file after it may still fit) or `missing`
(deleted, or a logo removed, while the export ran). In a deck version's `snapshot` it is on the logo
left out, not the record. `end`'s `files` counts them: `{ "included": n, "bytes": n,
"skipped": { "too_large": n, ... } }`. A file's size is checked in the query, from its stored length
(a deck image's or logo's base64 length, so its size may count up to 2 bytes of padding), so one too
big is never read; each is read on its own as the export reaches it, one at a time, and a pull of the
stream holds at most 1 MiB of records plus one file.

#### Deck versions

A version's `snapshot` holds the images and logo the deck had then: an image replaced since lives
only there, and restoring the version needs it. Versions repeat the same image many times
(up to 50 per deck), so its bytes come once:

- An image (`snapshot.assets[]`, by `id`) keeps no `data` in the snapshot. Its bytes come in a
  `deck_version_asset` record with its `id`, right after the first version of the deck that has
  it, unless the deck's `deck_asset` with that id already settled it: included, or left out as
  `too_large` or `total_limit`. A deck image's bytes never change under its id, so either copy is the
  one, and one too big or past the total would be again: each image is read and counted in `end`
  once per deck. Only a copy that was `missing` (its row deleted meanwhile) is tried again, in the
  next version that has the image, so an id can then have more than one `deck_version_asset`.
  Each image is its own record, so a version with many images still holds one file at a time.
- The logo (`snapshot.deck.theme.logo`) gets `base64` unless it is the deck's current logo and the
  `deck` record has it (compared by md5 in the query, so neither leaves the database for it). An older logo is
  repeated in each version that has it: a logo is at most 40 KB of base64.

So, to restore a version from the export: an image's bytes are the `data` of the deck's `deck_asset`
or `deck_version_asset` with its id (when neither has `data`, they say why in `fileSkipped`); a logo
without `base64` or `fileSkipped` is the `deck`'s `theme.logo`. A version's snapshot is read whole
in the database (it is one jsonb value), but only the bytes within the limits leave it.

Without the option, the file is exactly as before it existed: no `files` in the manifest or `end`,
no `fileSkipped`, no `paper_asset` or `deck_version_asset` records, a version's `snapshot` without bytes, and no file read.

### Left out

- Thumbnails (images the app renders of dashboards, decks and apps, also inside a dashboard version's
  `snapshot`); they are regenerated.
- The bytes of uploaded files, unless [asked for](#files): paper images (`paper_assets`; `content`
  names them by `assetId`, and without files there is no `paper_asset` record), deck images
  (`deck_assets.data`, also in a deck version's `snapshot`), deck theme logos, custom fonts and
  brand assets. Their records say what they were.
  Files uploaded in chat are not left out: a `message` keeps its images and PDFs in `metadata` as
  stored.
- Who a deck is shared with (`deck_shares`), as for the org's other sharing and bookmarks, and
  per-session memories (`session_memories`) the agent derives from the conversation.
- Chat monitors (`session_monitors`) and their slots (`session_monitor_slots`): a monitor's
  reports are messages in its chat, which the export keeps.

## Bounds

- Read a page at a time (`EXPORT_PAGE_SIZE` rows, keyset on id) as the response is read, in the org's
  scope (`DB_RLS`), so neither the server nor the database holds the whole export.
- At most `ORG_EXPORT_RECORD_CAP` (1,000,000) records; past it the file ends with `truncated: true`.
- At most `ORG_EXPORT_MAX_MS` (30 minutes); past it the download fails and the lock is released, also
  when nothing reads the stream.
