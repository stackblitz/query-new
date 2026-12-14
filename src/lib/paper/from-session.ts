import { asc, and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { artifacts, messages, runs, sessions } from '@/lib/db/schema';
import { listRunConnections } from '@/lib/warehouse/run-connections';
import type { MessageMetadata } from '@/types';
import { getDrilldownSourceFromMetadata } from '@/lib/dashboard/drilldown';
import { QUERY_DEFAULT_LIMIT } from '@/lib/agent/tools/snowflake';
import { loadSessionArtifacts, type SessionArtifact } from '@/lib/mcp-server/tools/session-artifacts';
import type { PaperRow } from './access';
import { markdownToBlocks } from './markdown';
import { createPaper } from './service';
import { getAppUrl } from '@/lib/app-url';
import { paperBlockKit, type Block, type SessionBlock, type TextItem } from './session-blocks';
import { forkRows } from '@/lib/sessions/fork';
import { paperRunRefusal, startPaperRun } from './run';

type Steer = NonNullable<MessageMetadata['steer']>;

// A chat turned into a paper (the web app's "Create paper" and the chat
// agent's save_chat_as_paper): the conversation's charts and story blocks,
// each keeping its SQL on the connection it ran on so readers can refresh it,
// and its text. The blocks are MCP create_paper's from_session_id
// (session-blocks.ts).
//
// The text: pasting every question and reply made long chats into
// huge papers that read like a log. So by default query drafts it: the picked
// turns are copied into the paper's own chat, and a paper run there writes a
// short paper around the charts (PAPER_PROMPT_SECTION's drafting rules), live,
// as suggestions. When no run can start (the org's run limits, no LLM set up),
// the paper gets the turns as text, as before.

/** A paper's blocks, as MCP create_paper takes them. */
export const MAX_SESSION_PAPER_BLOCKS = 40;
/** The text MCP create_paper takes at most. */
export const MAX_SESSION_PAPER_TEXT = 200_000;

const NOT_FOUND = "That conversation doesn't exist or isn't yours to turn into a paper.";
const NO_RUNS = 'This conversation has no finished analysis yet.';
const TOO_LONG = `This conversation is more than ${MAX_SESSION_PAPER_TEXT.toLocaleString('en-US')} characters, too long for one paper. Pick fewer of its questions, or ask query in the chat for a short summary paper instead.`;
const NOTHING = 'Nothing to build a paper from: the conversation has no text and its analyses saved no charts or story blocks that can go in a paper.';
const NONE_PICKED = 'None of the questions picked are in this conversation. Pick at least one.';

/** The paper chat's message that starts the draft; the rules are PAPER_PROMPT_SECTION's. */
export function draftRequest(focus?: string): string {
  const base = 'Draft this paper from our conversation above: a TL;DR first, then the main findings beside their charts, with the details tucked away.';
  const f = focus?.trim();
  return f ? `${base}\n\nFocus on: ${f}` : base;
}

export interface PaperFromSessionInput {
  sessionId: string;
  userId: string;
  orgId: string;
  /** The paper's author, as the paper tools show it. */
  email: string;
  /** Default: the conversation's title. */
  title?: string;
  /** The paper's text, in place of the conversation's questions and replies; its blocks go in after it. */
  markdown?: string;
  /** The host the request came from, for links. */
  appUrl?: string;
  /** The questions to include, by their ids (listSessionTurns); their replies and blocks come with them. Default: every one. */
  turns?: string[];
  /** query drafts the text from the conversation (a paper run), in place of the questions and replies. Ignored with `markdown`. */
  draft?: { focus?: string };
}

/** A question of the conversation, as the web app lists them to pick from. */
export interface SessionTurn {
  /** The question's message id: what `turns` takes. */
  id: string;
  /** Its text, on one line, cut. */
  question: string;
  /** The charts and story blocks its replies made that can go in a paper. */
  blocks: number;
}

export type PaperFromSession =
  | {
      ok: true;
      paper: PaperRow;
      /** The conversation's charts and story blocks that went in. */
      blocks: number;
      refreshable: number;
      /** Titles of the charts that went in without SQL, so Refresh can't re-run them (a story block never has any). */
      snapshotOnly: string[];
      /** Older blocks left out for want of room (a paper takes MAX_SESSION_PAPER_BLOCKS); also in warnings. */
      dropped: number;
      warnings: string[];
      /** query is drafting the text: the paper run started in the paper's chat. */
      draftRunId?: string;
    }
  | { ok: false; reason: 'not_found' | 'empty' | 'too_long'; error: string };

type Row = { id: string; role: string; content: string; createdByUserId: string | null; createdAt: Date | null };

/** A question as a Markdown quote, so it reads apart from the reply under it. */
function quote(text: string): string {
  return text
    .trim()
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

/**
 * The text with any code fence it leaves open closed, so a reply cut off
 * mid-code (its run was stopped) doesn't turn the text after it into code.
 */
function closeFences(text: string): string {
  let open: string | null = null;
  for (const line of text.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    if (!open) open = fence[1];
    else if (fence[1][0] === open[0] && fence[1].length >= open.length && !fence[2].trim()) open = null;
  }
  return open ? `${text}\n${open}` : text;
}

/**
 * The conversation's messages in order, less what isn't part of it: messages
 * after the last reply (the question being asked now, or ones no run answered),
 * steers a run refused, and the plan edits the app posts as steers ("The user
 * revised the plan: …", src/lib/plans/steer.ts), which the user didn't write.
 * A message with no text stays: a reply may be only a chart, which must keep
 * its place in its turn, and a question only an image; the text built from
 * them skips it (hasText).
 */
async function conversation(sessionId: string): Promise<Row[]> {
  // Only the steer's fields: the rest of metadata (toolActivities, query_results) can be large.
  const rows = await db
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      createdByUserId: messages.createdByUserId,
      createdAt: messages.createdAt,
      steerStatus: sql<Steer['status'] | null>`${messages.metadata}->'steer'->>'status'`,
      steerKind: sql<Steer['kind'] | null>`${messages.metadata}->'steer'->>'kind'`,
    })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    // An older fork copied its messages with one createdAt
    // (sessions/fork.ts gives each its own now); by id after it, their order is
    // at least the same every time.
    .orderBy(asc(messages.createdAt), asc(messages.id));
  const lastReply = rows.findLastIndex((r) => r.role === 'assistant');
  const asked = (r: (typeof rows)[number]) => r.role === 'user' && r.steerStatus !== 'discarded' && r.steerKind !== 'plan_revision';
  return rows
    .filter((r, i) => i <= lastReply && (r.role === 'assistant' || asked(r)))
    .map(({ id, role, content, createdByUserId, createdAt }) => ({ id, role, content, createdByUserId: createdByUserId ?? null, createdAt: createdAt ?? null }));
}

const hasText = (r: Row) => r.content.trim() !== '';

/**
 * The conversation in turns: a question, with any steer sent while it ran,
 * and the replies to it. A turn starts at a question that follows a reply.
 * What comes before the first question (a drill-down's seed) is `lead`: the
 * context every turn builds on, so it is never left out.
 */
function splitTurns(rows: Row[]): { lead: Row[]; turns: { id: string; rows: Row[] }[] } {
  const lead: Row[] = [];
  const turns: { id: string; rows: Row[] }[] = [];
  for (const [i, row] of rows.entries()) {
    const last = turns.at(-1);
    if (row.role === 'user' && (!last || rows[i - 1]?.role !== 'user')) turns.push({ id: row.id, rows: [row] });
    else if (last) last.rows.push(row);
    else lead.push(row);
  }
  return { lead, turns };
}

/** A question as one line for a list, cut at 200 characters. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * The conversation's questions to pick from before making a paper, each with
 * the charts and story blocks its replies made. Refused as
 * createPaperFromSession refuses (not the caller's, not a plain chat, no
 * finished analysis).
 */
export async function listSessionTurns(input: { sessionId: string; userId: string; orgId: string }): Promise<{ ok: true; turns: SessionTurn[] } | { ok: false; reason: 'not_found' | 'empty'; error: string }> {
  const found = await loadSessionArtifacts(input.sessionId, { userId: input.userId, orgId: input.orgId }, { notFound: NOT_FOUND, noRuns: NO_RUNS });
  if ('error' in found) return { ok: false, reason: found.error === NOT_FOUND ? 'not_found' : 'empty', error: found.error };
  const blocksOf = new Map<string, number>();
  for (const a of found.artifacts) if (a.messageId) blocksOf.set(a.messageId, (blocksOf.get(a.messageId) ?? 0) + 1);
  const { turns } = splitTurns(await conversation(input.sessionId));
  return {
    ok: true,
    turns: turns.map((t) => ({
      id: t.id,
      // Its first words: a question may open with an image alone, then a steer that says it.
      question: oneLine(t.rows.find((r) => r.role === 'user' && hasText(r))?.content ?? ''),
      blocks: t.rows.reduce((n, r) => n + (blocksOf.get(r.id) ?? 0), 0),
    })),
  };
}

/**
 * The charts and story blocks a fork copied with its replies. No
 * run of the fork made them, so loadSessionArtifacts never reads them and the
 * paper went without them unsaid. The fork writes them all when it is made
 * (POST /api/sessions), before its first run is created; a run's own come
 * after its row. runs.createdAt rather than startedAt: both sides then come
 * from the database's clock.
 */
async function copiedBlocks(sessionId: string, orgId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.sessionId, sessionId),
        isNotNull(artifacts.messageId),
        inArray(artifacts.type, ['chart', 'block']),
        sql`${artifacts.createdAt} < (select min(${runs.createdAt}) from ${runs} where ${and(eq(runs.sessionId, sessionId), eq(runs.orgId, orgId))})`,
      ),
    );
  return row?.n ?? 0;
}

/** A title as one line of Markdown that reads as typed: no line breaks, inline punctuation and entities escaped. */
function escapeInline(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>~&]/g, (c) => `\\${c}`);
}

/**
 * A drill-down's seed: the message the app wrote first when the
 * chat was opened from a dashboard chart, and the chart it seeded. No run made
 * either, so the paper would quote the seed's SQL and raw widget JSON as text
 * and leave the chart out. In its place: a line naming the chart and its
 * dashboard, then the chart, with its SQL when the seed kept some. A KPI or
 * table seed stays out, as a run's tables do (session-artifacts.ts).
 *
 * The seed's SQL ran at QUERY_MAX_LIMIT, which sessionBlock takes as a
 * snapshot (Refresh runs at QUERY_DEFAULT_LIMIT). A chart with fewer rows than
 * that gets the same rows back at the default, so it keeps its SQL.
 */
async function drilldownSeed(sessionId: string, appUrl: string | undefined): Promise<{ messageId: string; markdown: string; charts: SessionArtifact[] } | null> {
  const [first] = await db
    .select({ id: messages.id, source: sql<unknown>`${messages.metadata}->'dashboard_drilldown_source'` })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(1);
  const source = first ? getDrilldownSourceFromMetadata({ dashboard_drilldown_source: first.source }) : null;
  if (!first || !source) return null;
  const seeded = await db
    .select({
      id: artifacts.id,
      messageId: artifacts.messageId,
      type: artifacts.type,
      title: artifacts.title,
      query: artifacts.query,
      queryParams: artifacts.queryParams,
      connectionId: artifacts.connectionId,
      rows: sql<number | null>`case when jsonb_typeof(${artifacts.data}->'data') = 'array' then jsonb_array_length(${artifacts.data}->'data') end`,
    })
    .from(artifacts)
    .where(and(eq(artifacts.sessionId, sessionId), eq(artifacts.messageId, first.id), eq(artifacts.type, 'chart')));
  const charts = seeded.map(({ rows, ...a }) => {
    const limit = a.queryParams?.limit;
    const sameRows = a.query && limit !== undefined && limit !== QUERY_DEFAULT_LIMIT && rows !== null && rows < Math.min(limit, QUERY_DEFAULT_LIMIT);
    return sameRows ? { ...a, queryParams: { ...a.queryParams, limit: QUERY_DEFAULT_LIMIT } } : a;
  });
  const href = `${appUrl ?? getAppUrl()}/dashboard/${encodeURIComponent(source.dashboard_id)}`;
  const markdown = `From **${escapeInline(source.widget_title ?? 'Untitled widget')}** on the [${escapeInline(source.dashboard_title)}](${href}) dashboard.`;
  return { messageId: first.id, markdown, charts };
}

/**
 * The conversation as content in reading order: each question, then its reply,
 * then the reply's blocks. Neighbouring text is one item, so it goes in with
 * one edit. Blocks whose reply isn't in the conversation go at the end.
 */
function transcript(rows: Row[], kept: (SessionBlock & { index: number })[]): { items: (TextItem | Block)[]; origin: ((typeof kept)[number] | null)[] } {
  const byReply = new Map<string, typeof kept>();
  for (const k of kept) if (k.messageId) byReply.set(k.messageId, [...(byReply.get(k.messageId) ?? []), k]);
  const items: (TextItem | Block)[] = [];
  const origin: ((typeof kept)[number] | null)[] = [];
  const placed = new Set<(typeof kept)[number]>();
  const text = (markdown: string) => {
    if (markdownToBlocks(markdown).length === 0) return;
    const last = items.at(-1);
    if (last && 'markdown' in last) last.markdown += `\n\n${markdown}`;
    else {
      items.push({ markdown });
      origin.push(null);
    }
  };
  for (const row of rows) {
    if (row.role === 'user') {
      if (hasText(row)) text(quote(row.content));
    }
    else {
      text(closeFences(row.content));
      for (const k of byReply.get(row.id) ?? []) {
        items.push(k.block);
        origin.push(k);
        placed.add(k);
      }
    }
  }
  for (const k of kept) {
    if (placed.has(k)) continue;
    items.push(k.block);
    origin.push(k);
  }
  return { items, origin };
}

/**
 * Makes a private paper from the caller's own conversation. Refused when the
 * conversation isn't the caller's, isn't a plain chat, or has nothing to
 * build from; a block that can't go in is a warning, not a refusal (the
 * caller didn't write it, so can't fix it).
 */
export async function createPaperFromSession(input: PaperFromSessionInput): Promise<PaperFromSession> {
  const { sessionId, userId, orgId } = input;
  const found = await loadSessionArtifacts(sessionId, { userId, orgId }, { notFound: NOT_FOUND, noRuns: NO_RUNS });
  if ('error' in found) return { ok: false, reason: found.error === NOT_FOUND ? 'not_found' : 'empty', error: found.error };

  const seed = await drilldownSeed(sessionId, input.appUrl);
  // The seed's chart is the oldest, so it is the first left out for want of room.
  let blocksFrom = seed?.charts.length ? { ...found, artifacts: [...seed.charts, ...found.artifacts] } : found;

  // The agent's own text, unless it renders to nothing (whitespace, comments): then the conversation's.
  const own = input.markdown !== undefined && markdownToBlocks(input.markdown).length > 0 ? input.markdown : undefined;
  // The picked turns' rows: the text, when it is the conversation's, and which blocks go in.
  let rows: Row[] = [];
  if (own === undefined || input.turns) {
    rows = (await conversation(sessionId)).map((r) => (r.id === seed?.messageId ? { ...r, content: seed.markdown } : r));
    if (input.turns) {
      const picked = new Set(input.turns);
      const { lead, turns } = splitTurns(rows);
      const chosen = turns.filter((t) => picked.has(t.id));
      if (!chosen.length) return { ok: false, reason: 'empty', error: NONE_PICKED };
      rows = [...lead, ...chosen.flatMap((t) => t.rows)];
      const ids = new Set(rows.map((r) => r.id));
      blocksFrom = { ...blocksFrom, artifacts: blocksFrom.artifacts.filter((a) => a.messageId !== null && ids.has(a.messageId)) };
    }
  }
  const text = own === undefined ? rows : [];
  // Before the blocks are read and checked: the text doesn't depend on them.
  if ((own?.length ?? text.reduce((n, r) => n + r.content.length, 0)) > MAX_SESSION_PAPER_TEXT) return { ok: false, reason: 'too_long', error: TOO_LONG };

  // query writes the text when it can start a run now; else the turns go in as text.
  let drafting = Boolean(input.draft) && own === undefined;
  const refusal = drafting ? await paperRunRefusal(orgId) : null;
  if (refusal) drafting = false;

  const connections = blocksFrom.artifacts.some((a) => a.query) ? await listRunConnections(orgId).catch(() => null) : [];
  const kit = paperBlockKit({ userId, orgId, author: input.email, appUrl: input.appUrl, lostAnchorHint: '.' });
  const { kept, dropped, warnings } = await kit.sessionBlocks(blocksFrom, connections, MAX_SESSION_PAPER_BLOCKS);
  if (found.olderRunsLeftOut) warnings.unshift('Only the newest analyses in the conversation were read; older ones were left out.');
  if (dropped) warnings.push(`${dropped} older chart or story block${dropped === 1 ? ' was' : 's were'} left out: a paper takes ${MAX_SESSION_PAPER_BLOCKS}.`);
  // A collaborator's analysis is theirs to publish, so only the owner's charts
  // are read, but every reply's text is the conversation's: say which went in
  // bare. Their turns stay, since the owner's later questions may build on them.
  if (text.some((r) => r.role === 'assistant')) {
    const theirs = await found.collaboratorReplies();
    const bare = text.filter((r) => theirs.has(r.id)).length;
    if (bare) warnings.push(`${bare} repl${bare === 1 ? 'y' : 'ies'} from collaborators went in without ${bare === 1 ? 'its' : 'their'} charts and story blocks, which are theirs to publish.`);
  }

  let items: (TextItem | Block)[];
  let origin: ((typeof kept)[number] | null)[];
  if (own !== undefined) {
    items = [{ markdown: own }, ...kept.map((k) => k.block)];
    origin = [null, ...kept];
  } else ({ items, origin } = transcript(text, kept));
  if (drafting) {
    // Only the blocks, in reading order: query writes the text around them.
    const blocks = origin.flatMap((k, i) => (k ? [i] : []));
    items = blocks.map((i) => items[i]);
    origin = blocks.map((i) => origin[i]);
  }

  const textLength = items.reduce((n, item) => n + ('markdown' in item ? item.markdown.length : 0), 0);
  if (textLength > MAX_SESSION_PAPER_TEXT) return { ok: false, reason: 'too_long', error: TOO_LONG };
  if (!items.length && !(drafting && text.some(hasText))) return { ok: false, reason: 'empty', error: NOTHING };
  if (refusal) warnings.push(`query couldn't draft it (${refusal}), so the paper has the conversation's questions and replies as they were.`);

  const [session] = await db.select({ title: sessions.title, forkedFrom: sessions.forkedFrom }).from(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));
  // A forked drill-down's seed chart is a copy too, but it went in above.
  const copied = session?.forkedFrom ? Math.max(0, (await copiedBlocks(sessionId, orgId)) - (seed?.charts.length ?? 0)) : 0;
  if (copied) warnings.push(`${copied} chart${copied === 1 ? ' or story block' : 's or story blocks'} copied from the conversation this one was forked from ${copied === 1 ? 'was' : 'were'} left out: a paper takes only the charts and story blocks this conversation's own analyses made.`);
  const title = input.title?.trim() ? input.title : session?.title ?? undefined;

  // The first text is the paper's to begin with; the rest goes in after it.
  const first = items[0] && 'markdown' in items[0] ? items[0].markdown : undefined;
  const paper = await createPaper({ userId, orgId, title, markdown: first });
  const at = (i: number) => (origin[i] ? `from_session[${origin[i]!.index}]` : `text[${i}]`);
  let errors: { at: string; error: string }[] = [];
  if (items.length) {
    const { blockCtx } = await kit.checkBlocks([], 'direct', undefined, () => '', connections);
    ({ errors } = await kit.insertContent(paper.id, items, first === undefined ? 0 : 1, blockCtx, at));
  }
  const failed = new Map(errors.map((e) => [e.at, e.error]));
  for (const [i, k] of origin.entries()) {
    const error = failed.get(at(i));
    if (error === undefined) continue;
    warnings.push(k ? `"${k.title}" was not inserted: ${error}` : `Part of the text was not inserted: ${error}`);
  }
  const inserted = kept.filter((k) => !failed.has(`from_session[${k.index}]`));

  let draftRunId: string | undefined;
  if (drafting) {
    // The turns, text only, become the paper chat's history: the draft run
    // reads them, a queued one reads them back from there, and later asks in
    // that chat keep them. Their metadata stays behind (tool steps, results).
    // The model takes no empty turn: a reply with no text that made blocks
    // says which (else its question reads as unanswered, and the draft can't
    // tie its chart to it); one that made none stays behind.
    const titles = new Map<string, string[]>();
    for (const k of inserted) if (k.messageId) titles.set(k.messageId, [...(titles.get(k.messageId) ?? []), k.title]);
    const said = text.flatMap((r) => {
      if (hasText(r)) return [r];
      const made = r.role === 'assistant' ? titles.get(r.id) : undefined;
      return made ? [{ ...r, content: `(Answered with ${made.map((t) => `"${t}"`).join(', ')}, now in this paper.)` }] : [];
    });
    const { messageRows } = forkRows(paper.sessionId, said.map((r) => ({ ...r, metadata: null })), []);
    if (messageRows.length) await db.insert(messages).values(messageRows);
    const started = await startPaperRun({
      paper,
      user: { id: userId, email: input.email },
      orgId,
      message: draftRequest(input.draft?.focus),
      appUrl: input.appUrl,
      history: said.map((r) => ({ role: r.role === 'user' ? 'user' : 'assistant', content: r.content })),
      draft: true,
    });
    if ('error' in started) warnings.push(`query couldn't start drafting it: ${started.error} Ask query in the paper's chat to draft it.`);
    else draftRunId = started.runId;
  }
  return {
    ok: true,
    paper,
    ...(draftRunId && { draftRunId }),
    blocks: inserted.length,
    refreshable: inserted.filter((k) => k.block.sql).length,
    snapshotOnly: inserted.filter((k) => k.block.kind === 'chart' && !k.block.sql).map((k) => k.title),
    dropped,
    warnings,
  };
}
