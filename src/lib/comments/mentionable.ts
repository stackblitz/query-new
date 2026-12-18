import { and, asc, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import { db } from '@/lib/db';
import { organizations, profiles } from '@/lib/db/schema';
import { orgMemberCondition } from '@/lib/orgs/membership';
import { getSessionAccess } from '@/lib/sessions/access';
import { getSlackNamesByEmail } from '@/lib/slack/directory';

/** How many people the @ list shows. */
export const MAX_MENTION_SUGGESTIONS = 8;
/** How many matches are checked for access, at most, to fill the list. */
const MAX_CANDIDATES = 50;
/** A bound on the members read per lookup, far past any org's size today. */
const MAX_MEMBERS = 5000;

export interface MentionSuggestion {
  email: string;
  /** Their Slack name, when the org's Slack has one for the email. */
  name: string | null;
  /** For a chat's @ list: whether they can already view it; mentioning someone who can't invites them as a viewer. */
  hasAccess?: boolean;
}

/** How well a person matches what was typed: 0 is best, null is no match. */
function rank(email: string, name: string | null, q: string): number | null {
  if (!q) return 0;
  if (email.startsWith(q)) return 0;
  if (name && name.toLowerCase().split(/\s+/).some((word) => word.startsWith(q))) return 0;
  if (email.includes(q) || name?.toLowerCase().includes(q)) return 1;
  return null;
}

/**
 * Members of `orgId`, not disabled, not the caller, whose email or Slack name
 * matches `query`, best match first, at most MAX_CANDIDATES.
 */
async function matchingMembers({ orgId, userId, query }: { orgId: string; userId: string; query: string }) {
  const q = query.trim().toLowerCase().slice(0, 100);
  // The org's members, matched here rather than in SQL: a Slack name only
  // matches someone the app knows, so names are looked up member by member.
  const isMember = await orgMemberCondition(profiles.id, organizations.id);
  const [slackNames, members] = await Promise.all([
    getSlackNamesByEmail(orgId),
    db
      .select({ id: profiles.id, email: profiles.email })
      .from(profiles)
      // The org's row only gives orgMemberCondition a column to test.
      .innerJoin(organizations, eq(organizations.id, orgId))
      .where(and(isNull(profiles.disabledAt), isNotNull(profiles.email), ne(profiles.id, userId), isMember))
      .orderBy(asc(profiles.email))
      .limit(MAX_MEMBERS),
  ]);

  const ranked = members
    .map((c) => {
      const email = c.email!.toLowerCase();
      const name = slackNames.get(email) ?? null;
      return { id: c.id, email: c.email!, name, rank: rank(email, name, q) };
    })
    .filter((c) => c.rank !== null)
    .sort((a, b) => a.rank! - b.rank!)
    .slice(0, MAX_CANDIDATES);
  return ranked;
}

/**
 * The people a comment on `sessionId` can mention, best match first: members
 * of `orgId` who may view the session, not disabled, not the caller, whose
 * email or Slack name matches `query`. Exactly who notifyCommentMentions
 * would notify, so the list offers nobody who wouldn't hear of it.
 */
export async function mentionSuggestions({ sessionId, orgId, userId, query }: { sessionId: string; orgId: string; userId: string; query: string }): Promise<MentionSuggestion[]> {
  const ranked = await matchingMembers({ orgId, userId, query });
  const people: MentionSuggestion[] = [];
  for (const c of ranked) {
    if (people.length >= MAX_MENTION_SUGGESTIONS) break;
    if ((await getSessionAccess(sessionId, c.id, orgId))?.canView) people.push({ email: c.email, name: c.name });
  }
  return people;
}

/**
 * The people the owner of chat `sessionId` can @mention in a message, best
 * match first: any member of `orgId` (inviteChatMentions adds one who can't
 * view it as a viewer), not disabled, not the caller, each with whether they
 * can view it already.
 */
export async function chatMentionSuggestions({ sessionId, orgId, userId, query }: { sessionId: string; orgId: string; userId: string; query: string }): Promise<MentionSuggestion[]> {
  const ranked = (await matchingMembers({ orgId, userId, query })).slice(0, MAX_MENTION_SUGGESTIONS);
  return Promise.all(
    ranked.map(async (c) => ({ email: c.email, name: c.name, hasAccess: Boolean((await getSessionAccess(sessionId, c.id, orgId))?.canView) })),
  );
}
