import { and, desc, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { messageFeedback, messages, sessions } from '@/lib/db/schema';

// Step 6 of the guided setup, "Ask your first question": its
// "Did this look right?" is the chat's own message feedback
// (POST /api/message-feedback), so an answer rated there counts too.

export interface LatestAnswer {
  sessionId: string;
  messageId: string;
  title: string | null;
}

/** The latest reply in a conversation `profileId` started in `orgId`, or null when they haven't asked anything yet. */
export async function latestAnswer(orgId: string, profileId: string): Promise<LatestAnswer | null> {
  const [row] = await db
    .select({ sessionId: messages.sessionId, messageId: messages.id, title: sessions.title })
    .from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(eq(sessions.orgId, orgId), eq(sessions.userId, profileId), eq(messages.role, 'assistant')))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  return row ?? null;
}

/** Whether anyone has rated an answer in `orgId`, either way: an admin joining a team that is set up has nothing to prove. */
export async function hasRatedAnswer(orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: messageFeedback.id })
    .from(messageFeedback)
    .where(eq(messageFeedback.orgId, orgId))
    .limit(1);
  return row !== undefined;
}
