# Memory

Query has two independent memory systems. They don't share storage or code paths — don't conflate them when debugging.

## 1. Session memory — automatic, per-session, short-term

Scoped to a single session (`session_memories` table, `sessionMemories` in `src/lib/db/schema.ts`). A "session" is a chat thread (`sessions` table, same file) — it can persist across reloads, be shared by multiple people at once, and be forked into a new session via `forkedFrom`. Session memory follows the thread, not a single request or browser tab.

Purpose: let the agent stay coherent in long conversations without carrying the full transcript in every request.

**Write path — `src/lib/agent/memory-extractor.ts`**
Except for eval, saved workflow, paper and chat monitor runs (`surfaceWritesMemories` in `src/lib/agent/run-surface.ts`), after each turn, `extractSessionMemory()` fires (fire-and-forget) and sends the user message + assistant response to the org's `llm.fastModel`, which extracts facts into 5 fixed categories: `schema`, `insight`, `query_result`, `preference`, `temporal`. Each fact becomes one row. There is no dedup or consolidation — every turn only ever appends.

**Read path — `src/lib/agent/memory-retriever.ts`**
Triggered from `src/lib/agent/zidane/run.ts` only once `history.length > 8` (i.e. more than 4 prior exchanges), and never for a paper draft, a certification review or fix, or a chat monitor run (those runs get no history). `retrieveSessionMemory()` loads **every** row stored for the session so far (no `LIMIT`), groups by category, and makes one call on the org's `llm.fastModel` (`max_tokens` 1536). That call returns up to three sections — schema, prior findings, workflow — holding only what's relevant to the new query. Its output goes into a `<session_memory>` block ahead of the question in the current user message (`buildPromptParts`, `src/lib/agent/zidane/prompt.ts`). Replayed history is windowed separately to 16–24 messages (`buildHistoryTurns`, same file).

**Lifecycle:** rows are never pruned or summarized in storage — they persist and accumulate for the life of the session. The only mutation besides insert is in `src/app/api/messages/route.ts`, which nulls a memory's `messageId` when that message is deleted: the foreign key has no `onDelete`, so without that the message delete would be refused. Rows are only removed via cascade delete when the parent session is deleted.

## 2. Agent memory — deliberate, per-user, long-term

Scoped to the user, not the session (`agent_memories` table, `agentMemories` in `src/lib/db/schema.ts`, unique on `(userId, orgId, path)`). This is our own `memory` tool, modeled on Anthropic's memory tool commands (`MEMORY_TOOL_SPEC` in `src/lib/agent/zidane/tools.ts`) — a virtual filesystem under `/memories` that the agent reads and writes on its own initiative, like editing files.

**Implementation — `src/lib/agent/tools/memory.ts`**
Supports `view` (file or directory listing), `create`, `str_replace`, `insert`, `delete`, `rename`. All paths must start with `/memories`; `..` traversal is rejected. Every operation is scoped by `userId` and the run's `orgId`, so memory persists across all of a user's sessions in that org, and is not shared between orgs.

**Workflow, paper and eval restrictions:** these surfaces can view agent memory but cannot create, replace, insert, delete or rename it, and do not extract session memory after the run (`surfaceWritesMemories`). Chat monitor runs get no memory tool at all (the monitor branch in `src/lib/agent/zidane/run.ts` leaves `includeMemoryTool` false and uses `getMonitorTools`) and do not extract session memory either. Saved workflows get the memory tool at all only when their `allowed_tools` includes `memory`. App-bridge asks additionally require host-rendered viewer confirmation before starting; their answers are shared with the app.

**Lifecycle:** no automatic cleanup exists. Pages only change when the agent explicitly calls the tool, when the user deletes their account (an explicit delete in `src/lib/roles/account-deletion.ts`; the profile row itself is kept), or when the profile row is deleted (`onDelete: 'cascade'` on `userId`).

## Known gaps (as of 2026-08-14)

- **Unbounded retrieval cost.** The session-memory read path has no `LIMIT` — a long-running session accumulates facts indefinitely, and every turn past message 8 (in the runs that retrieve, above) re-reads the *entire* history through a fast-model call. Cost and latency scale with session length, not query relevance.
- **No consolidation on write.** The extractor never checks whether a fact is redundant with one already stored (e.g. re-describing the same table schema every few turns), so the table grows with duplicates that then get paid for again on every retrieval.
- **No TTL for abandoned sessions.** `session_memories` rows only disappear via cascade delete of the session itself — there's no scheduled job pruning memory for sessions that went stale. `node-cron` is already a project dependency and would be the natural mechanism.

## Recommendations

1. **Cap the retrieval query** (highest priority, lowest risk): order by `createdAt desc` and limit rows per category (e.g. last 30-50) in `memory-retriever.ts` instead of loading the full history every turn. Bounds per-turn latency/cost as sessions grow.
2. **Consolidate on write**: periodically merge same-category facts (e.g. once a category exceeds N rows) into fewer, denser rows instead of letting near-duplicates accumulate.
3. **Add a scheduled cleanup job**: prune `session_memories` for sessions inactive beyond some threshold, using the existing `node-cron` setup.
