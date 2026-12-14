import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { db } from '@/lib/db';
import { shareEvents } from '@/lib/db/schema';
import { getDataTeamChannel, getSlackClient } from '@/lib/slack/credentials';
import { escapeMrkdwn, escapeMrkdwnInChunks, SECTION_TEXT_MAX } from '@/lib/slack/mrkdwn';
import { getSessionAccess } from '@/lib/sessions/access';
import { getAppUrl } from '@/lib/app-url';
import { resolveOrgId } from '@/lib/orgs/context';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOTE_LABEL = '*Note:*\n';

function sanitizeNote(raw: string): string {
  return raw
    // [^<>], not [^>]: on "<!here<!here…" with no ">" every match attempt ran
    // to the end of the note, quadratic in its length. A mention holds no "<".
    .replace(/<!(?:channel|here|everyone)[^<>]*>/gi, '')
    .trim()
    .slice(0, 2500);
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: {
    sessionId?: string;
    messageId?: string;
    type?: string;
    destination?: string;
    slackChannelId?: string;
    slackChannelName?: string;
    note?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { sessionId, messageId, type, destination, note } = body;
  let { slackChannelId, slackChannelName } = body;

  if (!sessionId || !type || !destination) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  if (!['share', 'ask_data_team'].includes(type)) {
    return NextResponse.json({ error: 'Invalid type' }, { status: 400 });
  }

  if (!['clipboard', 'slack'].includes(destination)) {
    return NextResponse.json({ error: 'Invalid destination' }, { status: 400 });
  }

  if (destination === 'slack' && type !== 'ask_data_team' && !slackChannelId) {
    return NextResponse.json({ error: 'slackChannelId required for Slack destination' }, { status: 400 });
  }

  // Both go into the link the bot posts, so neither may carry anything else.
  if (!UUID_RE.test(sessionId) || (messageId && !UUID_RE.test(messageId))) {
    return NextResponse.json({ error: 'Invalid session or message id' }, { status: 400 });
  }

  const orgId = await resolveOrgId(user);
  if (!(await getSessionAccess(sessionId, user.id, orgId))?.canView) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // The bot can post to any channel it is in, so the sender can't pick just
  // any: "Ask the data team" goes to the channel the org's config names for
  // it (integrations.slack), and a share only to a channel the sender is in.
  const isAskDataTeam = type === 'ask_data_team';
  if (isAskDataTeam) {
    // An org that names no channel, even with its own Slack, gets neither a post nor a row.
    const dataTeamChannel = await getDataTeamChannel(orgId);
    if (!dataTeamChannel) {
      return NextResponse.json({ error: 'No Slack channel is set up for the data team' }, { status: 503 });
    }
    const toSlack = destination === 'slack';
    // The sender confirmed a channel by name. If the org's channel has changed
    // since their page asked, the note must not go where they didn't see.
    if (toSlack && slackChannelName && slackChannelName !== dataTeamChannel.name) {
      return NextResponse.json({ error: "The data team's channel has changed. Check where this goes and send again." }, { status: 409 });
    }
    // Posted to (Slack only) and recorded as the org's channel, never one the client picks.
    slackChannelId = toSlack ? dataTeamChannel.id : undefined;
    slackChannelName = toSlack ? dataTeamChannel.name : undefined;
  }
  // The org's own Slack app: an org without one doesn't post (503 below), so
  // its senders aren't looked up either.
  const slack = destination === 'slack' ? await getSlackClient(orgId) : null;
  let slackUserId: string | null = null;
  if (slack) {
    if (isAskDataTeam) {
      // Only for the mention; the post goes out either way.
      slackUserId = await slack.getSlackUserIdByEmail(user.email);
    } else {
      let inChannel: boolean;
      try {
        slackUserId = await slack.findSlackUserIdByEmail(user.email);
        inChannel = !!slackUserId && (await slack.isSlackUserInChannel(slackUserId, slackChannelId!));
      } catch (err) {
        console.error('[share-events] Slack sender lookup or channel membership check failed:', err);
        return NextResponse.json({ error: 'Could not check the Slack channel' }, { status: 502 });
      }
      if (!slackUserId) {
        return NextResponse.json({ error: `No Slack account uses ${user.email}, so you can't share to Slack` }, { status: 403 });
      }
      if (!inChannel) {
        return NextResponse.json({ error: 'You can only share to a Slack channel you are in' }, { status: 403 });
      }
    }
  }

  await db.insert(shareEvents).values({
    userId: user.id,
    sessionId,
    messageId: messageId || null,
    type,
    destination,
    slackChannelId: slackChannelId || null,
    slackChannelName: slackChannelName || null,
    note: note ? sanitizeNote(note) : null,
  });

  if (destination === 'slack' && slackChannelId) {
    if (!slack) {
      return NextResponse.json({ error: 'Slack not configured' }, { status: 503 });
    }

    // Built here rather than taken from the client, so the post can only
    // link to this app.
    const sessionUrl = `${getAppUrl()}/chat/${sessionId}${messageId ? `#message-${messageId}` : ''}`;

    const userLabel = slackUserId ? `<@${slackUserId}>` : escapeMrkdwn(user.email.split('@')[0]);

    const headerText = isAskDataTeam
      ? `${userLabel} is asking for help with a conversation`
      : `${userLabel} shared a conversation`;

    const blocks: object[] = [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: headerText },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*From:*\n${escapeMrkdwn(user.email)}` },
          { type: 'mrkdwn', text: `*Session:*\n<${sessionUrl}|${messageId ? 'Open message' : 'Open conversation'}>` },
        ],
      },
    ];

    const sanitized = note ? sanitizeNote(note) : '';
    // Escaping can make the note several times longer than its cap, so it
    // goes in as many sections as it needs.
    escapeMrkdwnInChunks(sanitized, SECTION_TEXT_MAX - NOTE_LABEL.length).forEach((chunk, i) => {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: i === 0 ? `${NOTE_LABEL}${chunk}` : chunk },
      });
    });

    blocks.push({ type: 'divider' });

    const fallbackText = isAskDataTeam
      ? `${userLabel} needs help with a conversation: ${sessionUrl}`
      : `${userLabel} shared a conversation: ${sessionUrl}`;

    try {
      await slack.postMessage({ channel: slackChannelId, text: fallbackText, blocks });
    } catch (err) {
      console.error('[share-events] Failed to send Slack message:', { orgId, channel: slackChannelId }, err);
      return NextResponse.json({ error: 'Failed to send Slack message' }, { status: 500 });
    }
  }

  return NextResponse.json({ ok: true });
}
