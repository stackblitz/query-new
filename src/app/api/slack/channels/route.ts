import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { getSlackClient } from '@/lib/slack/credentials';

/**
 * The channels the picker offers: only those the caller's Slack account (by
 * their email) is in, the only ones a share or a schedule may post to.
 * Listing every channel the bot is in showed members the
 * names of private channels they aren't in.
 */
export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // The org's own Slack app; an org without one answers as unconfigured.
  const slack = await getSlackClient(await resolveOrgId(user));
  if (!slack) {
    return NextResponse.json({ error: 'Slack not configured' }, { status: 503 });
  }

  try {
    const slackUserId = await slack.findSlackUserIdByEmail(user.email);
    if (!slackUserId) {
      return NextResponse.json({ error: `No Slack account uses ${user.email}` }, { status: 403 });
    }
    const channels = (await slack.listSlackUserChannels(slackUserId)).sort((a, b) => a.name.localeCompare(b.name));
    return NextResponse.json({ channels });
  } catch (err) {
    console.error('[slack] channels fetch failed:', err);
    return NextResponse.json({ error: 'Failed to fetch channels' }, { status: 502 });
  }
}
