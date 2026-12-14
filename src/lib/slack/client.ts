import crypto from 'crypto';
import { cappedFetch } from '@/lib/agent/tools/mcp-tools';
import { SECTION_TEXT_MAX } from './mrkdwn';

// The Slack Web API, called with the bot token of the org it acts for: each
// org has its own workspace and app (getSlackClient in ./credentials.ts), so
// nothing here reads a token from the environment. Slack's answers are read
// whole, so each one errors past MAX_RESPONSE_BYTES instead (slackFetch).

const slackFetch: typeof fetch = (input, init) => cappedFetch(fetch)(input, init);

/** The longest Retry-After a lookup waits out; a longer rate limit fails the lookup at once. */
export const SLACK_RETRY_AFTER_MAX_SECONDS = 5;

/**
 * slackFetch for the read-only lookups, retrying a 429 once after its
 * Retry-After (1s without one) when that is at most
 * SLACK_RETRY_AFTER_MAX_SECONDS: schedules firing on the same minute can pass
 * Slack's per-method limit for a moment. Otherwise, or on a second
 * 429, the 429 is returned and its caller throws Slack's `ratelimited`. An
 * aborted `init.signal` ends the wait, rejecting with its reason.
 */
const slackLookupFetch: typeof fetch = async (input, init) => {
  const res = await slackFetch(input, init);
  if (res.status !== 429) return res;
  const header = res.headers.get('Retry-After');
  const seconds = header === null ? 1 : Number(header);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > SLACK_RETRY_AFTER_MAX_SECONDS) return res;
  await res.body?.cancel().catch(() => {});
  await waitFor(seconds * 1000, init?.signal ?? undefined);
  return slackFetch(input, init);
};

function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface PostMessageParams {
  channel: string;
  text: string;
  thread_ts?: string;
  blocks?: object[];
}

export interface UploadFileParams {
  channelId: string;
  threadTs?: string;
  filename: string;
  content: Buffer;
  title?: string;
}

export interface SlackUserIdentity {
  email: string;
  teamId?: string;
  isStranger?: boolean;
}

/** The calls below, bound to one org's bot token. */
export interface SlackClient {
  postMessage(params: PostMessageParams): Promise<{ ts: string }>;
  findSlackUserIdByEmail(email: string): Promise<string | null>;
  getSlackUserIdByEmail(email: string): Promise<string | null>;
  getTeamId(): Promise<string>;
  getSlackUserEmail(slackUserId: string): Promise<SlackUserIdentity>;
  isSlackUserInChannel(slackUserId: string, channelId: string): Promise<boolean>;
  listSlackUserChannels(slackUserId: string): Promise<SlackChannelSummary[]>;
  uploadFile(params: UploadFileParams): Promise<void>;
}

export function createSlackClient(token: string): SlackClient {
  return {
    postMessage: (params) => postMessage(token, params),
    findSlackUserIdByEmail: (email) => findSlackUserIdByEmail(token, email),
    getSlackUserIdByEmail: (email) => getSlackUserIdByEmail(token, email),
    getTeamId: () => getSlackTeamId(token),
    getSlackUserEmail: (slackUserId) => getSlackUserEmail(token, slackUserId),
    isSlackUserInChannel: (slackUserId, channelId) => isSlackUserInChannel(token, slackUserId, channelId),
    listSlackUserChannels: (slackUserId) => listSlackUserChannels(token, slackUserId),
    uploadFile: (params) => uploadFile(token, params),
  };
}

/** Slack answered and refused the call (`ok: false`): for a post, nothing was posted. */
export class SlackApiError extends Error {
  constructor(readonly code: string | undefined, readonly status?: number) {
    super(`Slack API error: ${code}`);
    this.name = 'SlackApiError';
  }
}

/** Slack's error codes for a refusal that a later call may not get. */
const TRANSIENT_SLACK_ERROR_CODES = new Set(['ratelimited', 'rate_limited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);

/**
 * Whether a failed Slack call may succeed if tried again: a rate limit, a 5xx,
 * or no answer from Slack at all (network error, timeout, a body that isn't
 * JSON). Any other code Slack answers with (`missing_scope`, `invalid_auth`,
 * `account_inactive`, `token_revoked`, ...) fails the same way every time.
 */
export function isTransientSlackError(err: unknown): boolean {
  if (!(err instanceof SlackApiError)) return true;
  if (err.status !== undefined && (err.status === 429 || err.status >= 500)) return true;
  return err.code !== undefined && TRANSIENT_SLACK_ERROR_CODES.has(err.code);
}

/**
 * Throws SlackApiError when Slack refused the message. Any other throw (the
 * connection dropped, a body that isn't JSON) leaves it unknown whether Slack
 * posted it.
 */
export async function postMessage(token: string, params: PostMessageParams): Promise<{ ts: string }> {
  const res = await slackFetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });

  const data = (await res.json()) as { ok: boolean; ts?: string; error?: string };
  if (!data.ok) throw new SlackApiError(data.error);
  return { ts: data.ts! };
}

/** Slack lookups sit on a user's request; a stalled lookup must not hold it open. */
const SLACK_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * The Slack user with this email, or null if Slack has none. Throws when Slack
 * can't be asked (a rate limit past one retry, missing scope, network,
 * timeout), so a caller gating on it can tell "no account" from "could not
 * check": SlackApiError when Slack answered with an error
 * (isTransientSlackError sorts them).
 */
export async function findSlackUserIdByEmail(token: string, email: string): Promise<string | null> {
  const res = await slackLookupFetch(
    `https://slack.com/api/users.lookupByEmail?email=${encodeURIComponent(email)}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(SLACK_LOOKUP_TIMEOUT_MS) },
  );
  const data = (await res.json()) as {
    ok: boolean;
    user?: { id?: string };
    error?: string;
  };
  if (!data.ok && data.error === 'users_not_found') return null;
  if (!data.ok) throw new SlackApiError(data.error, res.status);
  if (!data.user?.id) throw new Error('Slack API error: users.lookupByEmail answered with no user id');
  return data.user.id;
}

/** Best effort, for a mention: null on no account or any Slack error. */
export async function getSlackUserIdByEmail(token: string, email: string): Promise<string | null> {
  try {
    return await findSlackUserIdByEmail(token, email);
  } catch {
    return null;
  }
}

/** The workspace the org's configured bot token belongs to, not event input. */
export async function getSlackTeamId(token: string): Promise<string> {
  const res = await slackFetch('https://slack.com/api/auth.test', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = (await res.json()) as { ok: boolean; team_id?: string; error?: string };
  if (!data.ok || typeof data.team_id !== 'string' || !data.team_id) {
    throw new Error('Could not get Slack bot workspace');
  }
  return data.team_id;
}

export async function getSlackUserEmail(token: string, slackUserId: string): Promise<SlackUserIdentity> {
  const res = await slackFetch(
    `https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const data = (await res.json()) as {
    ok: boolean;
    user?: { team_id?: string; is_stranger?: boolean; profile?: { email?: string } };
    error?: string;
  };
  if (!data.ok || !data.user?.profile?.email) {
    throw new Error(`Could not get email for Slack user ${slackUserId}: ${data.error}`);
  }
  return { email: data.user.profile.email, teamId: data.user.team_id, isStranger: data.user.is_stranger };
}

/** Pages of users.conversations read at most (999 channels each); past that the list is what was read. */
const MAX_PAGES = 50;

export interface SlackChannelSummary {
  id: string;
  name: string;
}

/**
 * The pages of `users.conversations` for a user: the unarchived channels they
 * are in that the bot can see (any public channel, a private one the bot is
 * in). Throws on a Slack API error (SlackApiError; a rate limit past one
 * retry) or timeout. One timeout covers every page and any retry wait, so a
 * user in many channels can't stretch the wait. Stops after MAX_PAGES pages,
 * with a warning.
 */
async function* userChannelPages(token: string, slackUserId: string): AsyncGenerator<SlackChannelSummary[]> {
  const signal = AbortSignal.timeout(SLACK_LOOKUP_TIMEOUT_MS);
  let cursor: string | undefined;
  let pages = 0;
  let read = 0;
  do {
    if (pages++ === MAX_PAGES) {
      console.warn(`[slack] users.conversations still had more after ${MAX_PAGES} pages; listing the first ${read} channels`);
      break;
    }
    const url = new URL('https://slack.com/api/users.conversations');
    url.searchParams.set('user', slackUserId);
    url.searchParams.set('types', 'public_channel,private_channel');
    url.searchParams.set('exclude_archived', 'true');
    url.searchParams.set('limit', '999'); // Slack's documented maximum
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await slackLookupFetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    const data = (await res.json()) as {
      ok: boolean;
      channels?: SlackChannelSummary[];
      error?: string;
      response_metadata?: { next_cursor?: string };
    };
    if (!data.ok) throw new SlackApiError(data.error, res.status);
    const channels = (data.channels ?? []).map((c) => ({ id: c.id, name: c.name }));
    read += channels.length;
    yield channels;
    cursor = data.response_metadata?.next_cursor || undefined;
  } while (cursor);
}

/**
 * Whether a Slack user is in a channel the bot can see. Throws on a Slack API
 * error or timeout, so a caller can tell "not a member" from "could not check".
 * Past MAX_PAGES pages it answers from the channels read so far: a channel
 * beyond them reads as "not a member", so a post to it is skipped, not sent.
 */
export async function isSlackUserInChannel(token: string, slackUserId: string, channelId: string): Promise<boolean> {
  for await (const channels of userChannelPages(token, slackUserId)) {
    if (channels.some((c) => c.id === channelId)) return true;
  }
  return false;
}

/**
 * Every unarchived channel a Slack user is in that the bot can see: the only
 * ones a share or a schedule may name for them. Throws on a Slack API error or
 * timeout. Past MAX_PAGES pages the list holds only the channels read so far.
 */
export async function listSlackUserChannels(token: string, slackUserId: string): Promise<SlackChannelSummary[]> {
  const all: SlackChannelSummary[] = [];
  for await (const channels of userChannelPages(token, slackUserId)) all.push(...channels);
  return all;
}

/** Whether `signature` is Slack's for this body, under the org's signing secret. False without a secret. */
export function verifySlackSignature(
  secret: string,
  rawBody: string,
  timestamp: string,
  signature: string,
): boolean {
  if (!secret) return false;

  const sigBase = `v0:${timestamp}:${rawBody}`;
  const expected =
    'v0=' + crypto.createHmac('sha256', secret).update(sigBase).digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

export const OP_LABELS: Record<string, string> = {
  gt: '>',
  lt: '<',
  gte: '>=',
  lte: '<=',
  eq: '=',
  neq: '!=',
};

/** Split text into multiple section blocks to stay under Slack's 3000-char limit per block. */
function splitIntoSectionBlocks(text: string): object[] {
  if (text.length <= SECTION_TEXT_MAX) {
    return [{ type: 'section', text: { type: 'mrkdwn', text } }];
  }
  const blocks: object[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= SECTION_TEXT_MAX) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: remaining } });
      break;
    }
    // Split at the last newline before the limit to avoid breaking mid-line
    let splitAt = remaining.lastIndexOf('\n', SECTION_TEXT_MAX);
    if (splitAt <= 0) splitAt = SECTION_TEXT_MAX;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: remaining.slice(0, splitAt) } });
    remaining = remaining.slice(splitAt).replace(/^\n/, '');
  }
  return blocks;
}

export function buildRunMessage(
  summary: string,
  sqName: string,
  columns: string[],
  snapshot: Record<string, unknown>[],
  thresholdTriggered: boolean,
  thresholdInfo?: {
    metric: string;
    operator: string;
    /** As the run reports it: a row_count over a result cut at the cap says "more than" it (actualValueText). */
    actual: number | string;
    threshold: string;
  },
  mentions?: string,
  includeData: boolean = true,
  reportMode: boolean = false,
): { text: string; blocks: object[] } {
  const rows = snapshot.slice(0, 10);

  let tableText = '';
  if (columns.length > 0 && rows.length > 0) {
    const header = columns.join(' | ');
    const divider = columns.map(() => '---').join(' | ');
    const body = rows
      .map((row) => columns.map((c) => String(row[c] ?? '')).join(' | '))
      .join('\n');
    tableText = `\`\`\`\n${header}\n${divider}\n${body}\n\`\`\``;
  }

  const blocks: object[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: sqName, emoji: true },
    },
    ...(mentions
      ? [{ type: 'section', text: { type: 'mrkdwn', text: mentions } }]
      : []),
    ...splitIntoSectionBlocks(summary),
  ];

  if (tableText && includeData) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: tableText },
    });
  }

  // Report posts explain the trigger in the AI summary (per the analysis instructions), not in a fixed line.
  if (thresholdTriggered && thresholdInfo && !reportMode) {
    const op = OP_LABELS[thresholdInfo.operator] ?? thresholdInfo.operator;
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:warning: *Threshold Alert*: ${thresholdInfo.metric} = ${thresholdInfo.actual} ${op} ${thresholdInfo.threshold}`,
      },
    });
  }


  return { text: summary, blocks };
}

export async function uploadFile(token: string, params: UploadFileParams): Promise<void> {
  const urlRes = await slackFetch('https://slack.com/api/files.getUploadURLExternal', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Bearer ${token}`,
    },
    body: new URLSearchParams({
      filename: params.filename,
      length: String(params.content.length),
    }),
  });

  const urlData = (await urlRes.json()) as {
    ok: boolean;
    upload_url?: string;
    file_id?: string;
    error?: string;
  };
  if (!urlData.ok || !urlData.upload_url || !urlData.file_id) {
    throw new Error(`Slack getUploadURLExternal failed: ${urlData.error}`);
  }

  const uploadRes = await fetch(urlData.upload_url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/csv' },
    body: new Uint8Array(params.content),
  });
  if (!uploadRes.ok) {
    throw new Error(`Slack file upload failed: ${uploadRes.status}`);
  }

  const completeBody: Record<string, unknown> = {
    files: [{ id: urlData.file_id, title: params.title || params.filename }],
    channel_id: params.channelId,
  };
  if (params.threadTs) {
    completeBody.thread_ts = params.threadTs;
  }

  const completeRes = await slackFetch('https://slack.com/api/files.completeUploadExternal', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(completeBody),
  });

  const completeData = (await completeRes.json()) as { ok: boolean; error?: string };
  if (!completeData.ok) {
    throw new Error(`Slack completeUploadExternal failed: ${completeData.error}`);
  }
}
