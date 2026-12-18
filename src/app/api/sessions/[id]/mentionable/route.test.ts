import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SessionAccess } from '@/lib/sessions/access';

let user: { id: string; email: string; isImpersonating?: boolean; supportSessionId?: string } | null = { id: 'me', email: 'me@acme.com' };
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => user }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => 'org' }));
const chatMentionSuggestions = vi.fn(async () => [{ email: 'jane@acme.com', name: 'Jane', hasAccess: false }]);
vi.mock('@/lib/comments/mentionable', () => ({ chatMentionSuggestions }));
let access: Partial<SessionAccess> | null = null;
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess: async () => access }));
let path = '/chat/s1';
vi.mock('@/lib/comments/target', () => ({ sessionPath: async () => path }));

const { GET } = await import('./route');
const get = (query = 'q=ja') => GET(new NextRequest(`https://app.example/api/sessions/s1/mentionable?${query}`), { params: Promise.resolve({ id: 's1' }) });

beforeEach(() => {
  user = { id: 'me', email: 'me@acme.com' };
  access = { canView: true, role: 'owner' };
  path = '/chat/s1';
  chatMentionSuggestions.mockClear();
});

describe('GET /api/sessions/[id]/mentionable', () => {
  it('answers 401 signed out', async () => {
    user = null;
    expect((await get()).status).toBe(401);
  });

  it.each([{ isImpersonating: true }, { supportSessionId: 'sess-1' }])('answers 403 while acting as another user (%j)', async (actingAs) => {
    user = { id: 'me', email: 'me@acme.com', ...actingAs };
    const res = await get();
    expect([res.status, await res.json()]).toEqual([403, { error: 'Members cannot be invited while acting as another user' }]);
    expect(chatMentionSuggestions).not.toHaveBeenCalled();
  });

  it("suggests org members to the chat's owner", async () => {
    const res = await get('q=ja');
    expect(await res.json()).toEqual({ people: [{ email: 'jane@acme.com', name: 'Jane', hasAccess: false }] });
    expect(chatMentionSuggestions).toHaveBeenCalledWith({ sessionId: 's1', orgId: 'org', userId: 'me', query: 'ja' });
  });

  it("answers 404 on a chat the caller can't view", async () => {
    access = { canView: false, role: null };
    expect((await get()).status).toBe(404);
    access = null;
    expect((await get()).status).toBe(404);
    expect(chatMentionSuggestions).not.toHaveBeenCalled();
  });

  it('answers 403 to an editor or viewer', async () => {
    access = { canView: true, role: 'editor' };
    expect((await get()).status).toBe(403);
    expect(chatMentionSuggestions).not.toHaveBeenCalled();
  });

  // inviteChatMentions acts only in a plain conversation; a dashboard's backing session also opens at /chat/<id>.
  it.each(['/paper/p1', '/dashboard/d1', '/workflows/w1/s1'])("answers 403 to the owner of a session that isn't a plain conversation (%s)", async (p) => {
    path = p;
    expect((await get()).status).toBe(403);
    expect(chatMentionSuggestions).not.toHaveBeenCalled();
  });
});
