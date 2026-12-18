import { and, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { notifications, profiles, sessionMembers } from '@/lib/db/schema';
import { insertUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAppUrl } from '@/lib/app-url';
import { excerpt, quoteMrkdwn } from '@/lib/comments/format';
import { mentionsAsText, parseMentions } from '@/lib/comments/mentions';
import { emailNotifications } from '@/lib/notifications/email';
import { getBranding } from '@/lib/org-config/get-branding';
import { findOrgMemberByEmail, withLiveInvitee } from '@/lib/orgs/invitee';
import { sessionPath } from '@/lib/comments/target';
import { getSlackClient } from '@/lib/slack/credentials';
import { escapeMrkdwn, SECTION_TEXT_MAX } from '@/lib/slack/mrkdwn';
import { getSessionAccess } from './access';

export interface ChatMentionAuthor {
  id: string;
  email: string;
  /** The admin impersonating the author, for the audit row. */
  realEmail?: string;
  isImpersonating?: boolean;
  supportSessionId?: string;
}

interface Recipient {
  id: string;
  email: string;
  /** Granted viewer by this message; false when they could already view. */
  invited: boolean;
}

/**
 * Handles the @mentions in a chat message its session's owner sent: each
 * person mentioned who can't view the conversation yet is added as a viewer
 * (the same grant as the Share dialog's invite, audited as session.member_add),
 * and everyone mentioned gets an in-app notification and, when the org has its
 * own Slack app, a Slack DM linking to the message. A role someone already has
 * is never changed.
 *
 * A mention is one picked from the composer's @ list or an "@email" typed out,
 * as in comments (parseMentions); the hint under the composer names both
 * before the message is sent.
 *
 * A mention reaches existing members of `orgId` only (findOrgMemberByEmail):
 * unlike the Share dialog's resolveInvitee it never creates a profile, since an
 * address pasted into a prompt shouldn't email someone who never signed in.
 * Never the author, never a disabled or deleted account. Only the owner
 * invites (POST /api/sessions/[id]/members is owner-only too), and only in a
 * plain conversation (one opened at /chat/): a paper's, dashboard's or
 * workflow's people are shared from there. Never while an admin acts as the
 * owner, as POST /api/sessions/[id]/members refuses then too.
 *
 * Each message notifies afresh: there is no dedupe across messages.
 * Never throws: a failed invite must not fail the message.
 */
export async function inviteChatMentions({
  sessionId,
  messageId,
  content,
  author,
  orgId,
  appUrl,
}: {
  sessionId: string;
  messageId: string;
  content: string;
  author: ChatMentionAuthor;
  orgId: string;
  /** The host the message was sent on (a preview's own); the DM links there. Default getAppUrl(). */
  appUrl?: string;
}): Promise<void> {
  try {
    // The grant would outlive the impersonation: the admin could invite themselves.
    if (isActingAsSomeoneElse(author)) return;
    const authorEmail = author.email.toLowerCase();
    const emails = parseMentions(content).filter((e) => e !== authorEmail);
    if (emails.length === 0) return;

    const authorAccess = await getSessionAccess(sessionId, author.id, orgId);
    if (authorAccess?.role !== 'owner') return;
    const path = await sessionPath(sessionId, orgId);
    if (!path.startsWith('/chat/')) return;

    const resolved: { id: string; email: string }[] = [];
    for (const email of emails) {
      const member = await findOrgMemberByEmail(email, orgId);
      if (member && member.id !== author.id) resolved.push({ id: member.id, email });
    }
    if (resolved.length === 0) return;
    const live = new Set(
      (
        await db
          .select({ id: profiles.id })
          .from(profiles)
          .where(and(inArray(profiles.id, resolved.map((r) => r.id)), isNull(profiles.disabledAt), isNull(profiles.deletedAt)))
      ).map((p) => p.id),
    );

    const recipients: Recipient[] = [];
    for (const person of resolved) {
      if (!live.has(person.id)) continue;
      if ((await getSessionAccess(sessionId, person.id, orgId))?.canView) {
        recipients.push({ ...person, invited: false });
        continue;
      }
      const granted = await withLiveInvitee(person.id, async (tx) => {
        const [member] = await tx
          .insert(sessionMembers)
          .values({ sessionId, userId: person.id, role: 'viewer', invitedBy: author.id })
          // A grant made meanwhile (the Share dialog, another message) stands as it is.
          .onConflictDoNothing()
          .returning({ id: sessionMembers.id });
        if (member) {
          await insertUserAuditEvent(tx, author, { orgId, action: 'session.member_add', target: sessionId, metadata: { member: person.email, role: 'viewer', via: 'mention' } });
        }
        return { invited: Boolean(member) };
      });
      if (granted) recipients.push({ ...person, invited: granted.invited });
    }
    if (recipients.length === 0) return;

    const sessionTitle = authorAccess.title || 'Untitled conversation';
    const link = `${path}#message-${messageId}`;
    const text = mentionsAsText(content);
    const inserted = await db
      .insert(notifications)
      .values(
        recipients.map((r) => ({
          orgId,
          userId: r.id,
          type: 'chat_mention',
          title: r.invited ? `${author.email} invited you to a conversation` : `${author.email} mentioned you`,
          body: `In "${sessionTitle}": ${excerpt(text)}`,
          link,
        })),
      )
      .returning({ id: notifications.id, userId: notifications.userId });

    await Promise.allSettled(
      inserted.map((n) => db.execute(sql`SELECT pg_notify('user_notifications', ${`${n.userId}:${n.id}`})`)),
    );
    // In parallel, so a slow mail server doesn't hold up the Slack DMs.
    await Promise.all([
      emailNotifications(orgId, inserted.map((n) => n.id)),
      sendSlackDms(recipients, { author: author.email, sessionTitle, content: text, url: `${appUrl ?? getAppUrl()}${link}`, orgId }),
    ]);
  } catch (err) {
    console.error('[chat-mentions] mention invite failed (non-fatal):', err);
  }
}

async function sendSlackDms(
  recipients: Recipient[],
  { author, sessionTitle, content, url, orgId }: { author: string; sessionTitle: string; content: string; url: string; orgId: string },
): Promise<void> {
  // The org's own Slack app only, as for comment mentions (notify-mentions.ts).
  const slack = await getSlackClient(orgId);
  if (!slack) return;
  const { productName } = await getBranding(orgId);
  const results = await Promise.allSettled(
    recipients.map(async (r) => {
      const slackUserId = await slack.getSlackUserIdByEmail(r.email);
      if (!slackUserId) return;
      const action = r.invited ? 'invited you to view' : 'mentioned you in';
      const heading = `*${escapeMrkdwn(author)}* ${action} *${escapeMrkdwn(sessionTitle)}*:`;
      await slack.postMessage({
        channel: slackUserId, // a user ID as `channel` opens the bot DM (needs im:write)
        text: escapeMrkdwn(`${author} ${action} "${sessionTitle}"`),
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `${heading}\n${quoteMrkdwn(content, SECTION_TEXT_MAX - heading.length - 1)}` } },
          { type: 'context', elements: [{ type: 'mrkdwn', text: `<${url}|Open in ${escapeMrkdwn(productName)}>` }] },
        ],
      });
    }),
  );
  for (const result of results) {
    if (result.status === 'rejected') console.error('[chat-mentions] mention Slack DM failed (non-fatal):', result.reason);
  }
}
