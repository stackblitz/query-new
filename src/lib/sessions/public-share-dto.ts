import type { artifacts, messages, sessions } from '@/lib/db/schema';
import { configWithoutSql } from '@/lib/dashboards/public-dto';
import type { ChartConfig } from '@/types';
import { mentionsWithoutEmails } from '@/lib/comments/mentions';

/**
 * What GET /api/share gives anyone who holds a session's share link, signed in
 * or not: only what /share/[id] renders, as toPublicDeckDTO does for decks.
 * A whitelist: no message metadata (files and images uploaded in
 * chat, tool steps, connection ids, the SQL-to-connection map, Slack reply
 * channels), no owner id, and no comments or reactions, which the page loads
 * through /api/comments and /api/reactions. A chart's data loses the SQL its
 * config holds (per grain, the aggregate's) as a signed-out dashboard viewer's
 * does: a chat opened from a dashboard chart stores the widget's config there.
 * A user message's @mention reads without the teammate's email it stores
 * (mentionsWithoutEmails): "@Jane Doe", or "@jane" for one stored as an email.
 * The title too, which can be the first message's text.
 */

type SessionRow = typeof sessions.$inferSelect;
type MessageRow = typeof messages.$inferSelect;
type ArtifactRow = typeof artifacts.$inferSelect;

export type PublicShareSessionRow = Pick<SessionRow, 'id' | 'title' | 'createdAt'>;
export type PublicShareMessageRow = Pick<MessageRow, 'id' | 'role' | 'content' | 'createdAt'>;
export type PublicShareArtifactRow = Pick<ArtifactRow, 'id' | 'messageId' | 'type' | 'title' | 'data' | 'createdAt'>;

export interface PublicShareSession { id: string; title: string | null; created_at: SessionRow['createdAt']; }
export interface PublicShareMessage { id: string; role: string; content: string; created_at: MessageRow['createdAt']; }
export interface PublicShareArtifact {
  id: string;
  message_id: string | null;
  type: string;
  title: string | null;
  data: ArtifactRow['data'];
  created_at: ArtifactRow['createdAt'];
}
export interface PublicShareDTO { session: PublicShareSession | null; messages: PublicShareMessage[]; artifacts: PublicShareArtifact[]; }

export function toPublicShareDTO(
  session: PublicShareSessionRow | undefined,
  messageRows: PublicShareMessageRow[],
  artifactRows: PublicShareArtifactRow[],
): PublicShareDTO {
  return {
    session: session ? { id: session.id, title: session.title === null ? null : mentionsWithoutEmails(session.title), created_at: session.createdAt } : null,
    messages: messageRows.map((m) => ({ id: m.id, role: m.role, content: m.role === 'user' ? mentionsWithoutEmails(m.content) : m.content, created_at: m.createdAt })),
    artifacts: artifactRows.map((a) => ({
      id: a.id,
      message_id: a.messageId,
      type: a.type,
      title: a.title,
      data: a.type === 'chart' ? configWithoutSql('chart', a.data as ChartConfig) : a.data,
      created_at: a.createdAt,
    })),
  };
}
