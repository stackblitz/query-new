'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import type { Editor } from '@tiptap/react';
import { toast } from 'sonner';
import { AppShell } from '@/components/layout/AppShell';
import { EmojiPicker } from '@/components/document/EmojiPicker';
import { PaperEditor } from '@/components/paper/PaperEditor';
import { PaperHeader } from '@/components/paper/PaperHeader';
import { PaperCommentsPanel } from '@/components/paper/PaperCommentsPanel';
import { PaperChatSidebar } from '@/components/paper/PaperChatSidebar';
import { PaperShareDialog } from '@/components/paper/PaperShareDialog';
import { PaperVersionHistory } from '@/components/paper/PaperVersionHistory';
import { InsertFromDialog } from '@/components/paper/InsertFromDialog';
import { PaperContext, type PaperContextValue } from '@/components/paper/PaperContext';
import { usePaperPeople } from '@/components/paper/PaperPresence';
import { PaperCommentMargin } from '@/components/paper/PaperCommentMargin';
import { useAuth } from '@/hooks/useAuth';
import { colorOf } from '@/lib/paper/colors';
import { PaperSyncProvider, type PaperSyncStatus } from '@/lib/paper/provider';
import { resolveSuggestions } from '@/lib/paper/suggestions';
import type { Insertable, PaperAwarenessUser, PaperDetail, PaperThreadComment } from '@/lib/paper/types';
import { orphanThreadIds, type ThreadAnchor } from '@/lib/paper/comment-anchor';
import { useLinkedComment } from '@/hooks/useLinkedComment';
import { downloadFile } from '@/lib/charts/export';
import { cn } from '@/lib/utils';
import { usePaperTitle } from './usePaperTitle';

const REVIEW_PROMPT =
  'Review this paper. Read it, check its claims and numbers against the data where you can, and leave comments on the exact text for anything wrong, unclear or unsupported, each saying what would fix it. Suggest an edit only where the fix is certain. Then give me a short summary here.';

export default function PaperPage() {
  const { id: paperId } = useParams<{ id: string }>();
  const router = useRouter();
  const { user: authUser } = useAuth();

  const [paper, setPaper] = useState<PaperDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The paper on screen, once loaded. */
  const loadedRef = useRef<string | null>(null);
  const loadPaper = useCallback(async () => {
    const res = await fetch(`/api/papers/${paperId}`);
    if (!res.ok) {
      // A re-read (each meta nudge) that fails keeps an open paper on screen; only a 404 takes it away.
      if (res.status === 404) setLoadError('This paper doesn’t exist, or it isn’t shared with you.');
      else if (loadedRef.current !== paperId) setLoadError('Could not load the paper');
      return null;
    }
    const data = (await res.json()) as PaperDetail;
    loadedRef.current = paperId;
    setPaper(data);
    return data;
  }, [paperId]);
  useEffect(() => {
    // Fetch on mount; the state is set once the response lands.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadPaper();
  }, [loadPaper]);

  // One provider per paper and viewer; it outlives re-renders. Replaced (with
  // its document) when edit access comes back to a tab that holds the public
  // view: editing that document would delete the blocks' SQL ('reset').
  const [provider, setProvider] = useState<PaperSyncProvider | null>(null);
  const [generation, setGeneration] = useState(0);
  const canEdit = paper?.can_edit ?? false;
  const viewerId = paper?.viewer_id ?? null;
  useEffect(() => {
    if (!paper) return;
    const p = new PaperSyncProvider(paperId, { canEdit, canComment: paper.can_comment, userId: paper.viewer_id });
    // The provider is an external connection this effect owns and closes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setProvider(p);
    return () => p.destroy();
    // Recreated when the paper, the viewer or the view changes, never per
    // render. Not per edit right: the old provider's unsent edits are kept
    // only for the next provider of the same user.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paperId, !!paper, viewerId, generation]);
  useEffect(() => provider?.setCanEdit(canEdit), [provider, canEdit]);
  // A provider replaced on the stream's 'reset' is built from the read before access came back.
  const canComment = paper?.can_comment ?? false;
  useEffect(() => provider?.setCanComment(canComment), [provider, canComment]);

  // Page settings live in the document (a Y.Map beside the content), so they
  // sync live without a column; restoring a version leaves them as they are.
  const [fullWidth, setFullWidth] = useState(false);
  useEffect(() => {
    if (!provider) return;
    const settings = provider.doc.getMap('settings');
    const read = () => setFullWidth(settings.get('fullWidth') === true);
    read();
    settings.observe(read);
    return () => settings.unobserve(read);
  }, [provider]);

  // Per provider, as synced below.
  const [statusOf, setStatusOf] = useState<{ provider: PaperSyncProvider; status: PaperSyncStatus } | null>(null);
  const status: PaperSyncStatus = statusOf && statusOf.provider === provider ? statusOf.status : (provider?.status ?? 'connecting');
  const [pendingOf, setPendingOf] = useState<{ provider: PaperSyncProvider; pending: boolean } | null>(null);
  const pending = !!pendingOf && pendingOf.provider === provider && pendingOf.pending;
  // Per provider: a replaced one's document starts empty again.
  const [syncedFor, setSyncedFor] = useState<PaperSyncProvider | null>(null);
  const synced = !!provider && syncedFor === provider;
  // 'failed' (a restored edit refused before the first 'connected') never turns 'synced': the editor shows what it holds, to copy.
  const loading = !synced && status !== 'synced' && status !== 'failed';
  useEffect(() => {
    if (!provider) return;
    const offs = [
      provider.on('status', (s) => {
        setStatusOf({ provider, status: s });
        if (s === 'synced') setSyncedFor(provider);
        if (s === 'revoked') setLoadError('You no longer have access to this paper.');
      }),
      provider.on('pending', (p) => setPendingOf({ provider, pending: p })),
      provider.on('meta', () => void loadPaper()),
      provider.on('reset', () => setGeneration((g) => g + 1)),
    ];
    return () => offs.forEach((off) => off());
  }, [provider, loadPaper]);

  // Comments: loaded once, then re-read when the stream says they changed.
  const [comments, setComments] = useState<PaperThreadComment[]>([]);
  const [commentsLoaded, setCommentsLoaded] = useState(false);
  const loadComments = useCallback(async () => {
    const res = await fetch(`/api/papers/${paperId}/comments`);
    if (!res.ok) return;
    setComments((await res.json()).comments ?? []);
    setCommentsLoaded(true);
  }, [paperId]);
  /** Threads whose mark outlived them (see orphanThreadIds): opening one opens nothing. */
  const orphanRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!paper?.can_comment) return;
    // Fetch on mount, as loadPaper.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadComments();
  }, [paper?.can_comment, loadComments]);
  useEffect(() => provider?.on('comments', () => void loadComments()), [provider, loadComments]);
  // Open threads and their sizes, for the margin bubbles.
  const marginThreads = useMemo(
    () => comments.filter((c) => !c.parent_id && !c.resolved_at).map((t) => ({ id: t.id, count: 1 + comments.filter((r) => r.parent_id === t.id).length })),
    [comments],
  );

  // The profile id, as comments and cursors carry it.
  const authId = paper?.viewer_id ?? null;
  const authEmail = authUser?.email ?? '';
  const authName = authUser?.name ?? '';
  const me: PaperAwarenessUser | null = useMemo(
    () => (authId ? { id: authId, email: authEmail, name: authName || authEmail.split('@')[0], color: colorOf(authId) } : null),
    [authId, authEmail, authName],
  );
  const anonymous = useMemo<PaperAwarenessUser>(() => ({ id: 'anon', email: '', name: 'Guest', color: '#64748b' }), []);
  const people = usePaperPeople(provider?.awareness ?? null, me?.id ?? null);

  // Side panel: chat or comments. A notification's link opens its thread.
  const linked = useLinkedComment();
  const [panel, setPanel] = useState<'chat' | 'comments' | null>(() => (linked.threadId ? 'comments' : null));
  const [prompt, setPrompt] = useState<{ text: string; nonce: number } | null>(null);
  // Text put in the chat composer for the user to finish (a selection to ask about).
  const [chatDraft, setChatDraft] = useState<{ text: string; nonce: number } | undefined>(undefined);
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentRunId, setAgentRunId] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  // Made from a chat: open on the chat, where query is drafting it.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('drafting')) return;
    // Read once on arrival, from the URL; dropped from it so a reload opens the paper as usual.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPanel('chat');
    params.delete('drafting');
    const query = params.toString();
    // Through the router: it keeps its own copy of the URL, which a bare history.replaceState is overwritten by.
    router.replace(`${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`, { scroll: false });
  }, [router]);
  const askQuery = useCallback((text: string) => {
    setPanel('chat');
    setPrompt({ text, nonce: Date.now() });
  }, []);
  // From the inline bar: the same chat runs it, but the panel stays as it is.
  const askInline = useCallback((text: string) => setPrompt({ text, nonce: Date.now() }), []);

  const [activeThread, setActiveThread] = useState<string | null>(() => linked.threadId);
  // A link followed while this paper is open changes only the query, so the
  // page stays mounted: open its thread here.
  const [openedLink, setOpenedLink] = useState(linked);
  if (openedLink !== linked) {
    setOpenedLink(linked);
    if (linked.threadId) {
      setPanel('comments');
      setActiveThread(linked.threadId);
    }
  }
  const [draft, setDraft] = useState<ThreadAnchor | null>(null);
  const editorRef = useRef<Editor | null>(null);
  // Also as state, for what renders from the editor (the comment margin).
  const [editor, setEditor] = useState<Editor | null>(null);
  const onEditor = useCallback((e: Editor | null) => {
    editorRef.current = e;
    setEditor(e);
  }, []);
  const [article, setArticle] = useState<HTMLElement | null>(null);

  const contextValue: PaperContextValue = useMemo(
    () => ({
      paperId,
      canEdit,
      canRun: paper?.can_run ?? false,
      askQuery,
      openThread: (threadId) => {
        if (orphanRef.current.has(threadId)) return;
        setPanel('comments');
        setActiveThread(threadId);
      },
      resolveSuggestion: (id, accept) => {
        if (editorRef.current) resolveSuggestions(editorRef.current, new Set([id]), accept);
      },
    }),
    [paperId, canEdit, paper?.can_run, askQuery],
  );

  // Title and icon: saved after a pause, and re-read when someone else changes them.
  const { draft: titleDraft, status: titleStatus, setTitle: saveTitle, retry: retryTitle } = usePaperTitle(paperId, paper?.title ?? null, setPaper);
  const setIcon = async (icon: string | null) => {
    const res = await fetch(`/api/papers/${paperId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ icon }) });
    if (res.ok) setPaper(await res.json());
  };

  const [suggestionCount, setSuggestionCount] = useState(0);
  const [threadOrder, setThreadOrder] = useState<string[]>([]);
  const orphans = useMemo(() => (commentsLoaded ? orphanThreadIds(threadOrder, comments) : []), [commentsLoaded, threadOrder, comments]);
  useEffect(() => {
    orphanRef.current = new Set(orphans);
  }, [orphans]);
  const [shareOpen, setShareOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [insertOpen, setInsertOpen] = useState(false);

  const insertFrom = (item: Insertable) => {
    editorRef.current
      ?.chain()
      .focus()
      .insertContent({
        type: 'dataBlock',
        attrs: { kind: item.kind, payload: item.payload, sql: item.sql, connectionId: item.connectionId, title: item.title, refreshedAt: item.created_at || new Date().toISOString() },
      })
      .run();
  };

  const contentRef = useRef<HTMLDivElement>(null);
  const exportPaper = async (format: 'md' | 'pdf') => {
    if (!paper) return;
    if (format === 'md') {
      downloadFile(`/api/papers/${paperId}/export?format=md`, `${paper.title}.md`);
      return;
    }
    const root = contentRef.current?.querySelector('.ProseMirror') as HTMLElement | null;
    if (!root) return;
    const toastId = toast.loading('Building PDF…');
    try {
      const { exportPaperPdf } = await import('@/lib/paper/pdf');
      const blob = await exportPaperPdf(root, paper.title);
      downloadFile(blob, `${paper.title.replace(/[^\w\- ]+/g, '').trim() || 'paper'}.pdf`);
      toast.success('PDF ready', { id: toastId });
    } catch {
      toast.error('Could not build the PDF', { id: toastId });
    }
  };

  const duplicate = async () => {
    const res = await fetch(`/api/papers/${paperId}/duplicate`, { method: 'POST' });
    if (!res.ok) return toast.error('Could not duplicate');
    const copy = await res.json();
    router.push(`/paper/${copy.id}`);
  };
  const remove = async () => {
    if (!paper || !confirm(`Delete "${paper.title}"? Its comments, chat and history go with it.`)) return;
    const res = await fetch(`/api/papers/${paperId}`, { method: 'DELETE' });
    if (res.ok) router.push('/papers');
    else toast.error('Could not delete');
  };

  if (loadError) {
    return (
      <AppShell>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-muted-foreground">
          {loadError}
          {/* Signed out, a private paper reads as missing: offer to sign in (on this host). */}
          {!authUser && <Link href="/login" className="text-sm text-primary-text underline underline-offset-2">Sign in to open it</Link>}
        </div>
      </AppShell>
    );
  }
  if (!paper || !provider) {
    return (
      <AppShell>
        <div className="flex flex-1 items-center justify-center text-muted-foreground">Loading paper…</div>
      </AppShell>
    );
  }

  const openThreads = marginThreads.length;
  const title = titleDraft ?? paper.title;

  return (
    <AppShell>
      <PaperContext.Provider value={contextValue}>
        <div className="flex min-h-0 flex-1 flex-col">
          <PaperHeader
            paper={paper}
            status={status}
            pending={pending || titleStatus === 'saving'}
            titleFailed={titleStatus === 'failed'}
            onRetryTitle={retryTitle}
            people={people}
            suggestionCount={suggestionCount}
            openThreads={openThreads}
            panel={panel}
            agentBusy={agentBusy}
            onPanel={setPanel}
            onReview={() => askQuery(REVIEW_PROMPT)}
            onAcceptAll={() => editorRef.current && resolveSuggestions(editorRef.current, null, true)}
            onRejectAll={() => editorRef.current && resolveSuggestions(editorRef.current, null, false)}
            onShare={() => setShareOpen(true)}
            onHistory={() => setHistoryOpen(true)}
            onExport={exportPaper}
            onDuplicate={duplicate}
            onDelete={remove}
            fullWidth={fullWidth}
            onToggleWidth={() => provider.doc.getMap('settings').set('fullWidth', !fullWidth)}
            onLabelsChange={(labels) => setPaper((prev) => (prev ? { ...prev, labels } : prev))}
          />
          <div className="relative flex min-h-0 flex-1">
            <div ref={contentRef} className="scrollbar-stable min-w-0 flex-1 overflow-y-auto">
              <article ref={setArticle} className={cn('relative mx-auto px-6 pb-40 pt-10 sm:px-12', fullWidth ? 'max-w-none lg:px-24' : 'max-w-3xl')}>
                {panel !== 'comments' && (
                  <PaperCommentMargin
                    editor={editor}
                    root={article}
                    threads={marginThreads}
                    activeThreadId={activeThread}
                    onOpen={(threadId) => {
                      setPanel('comments');
                      setActiveThread(threadId);
                    }}
                  />
                )}
                <div className="group mb-2 flex items-center gap-2">
                  {paper.icon ? (
                    <button type="button" className="text-5xl leading-none" title={canEdit ? 'Remove icon' : undefined} disabled={!canEdit} onClick={() => setIcon(null)}>
                      {paper.icon}
                    </button>
                  ) : (
                    canEdit && <span className="opacity-0 transition-opacity group-hover:opacity-100"><EmojiPicker onSelect={(emoji) => setIcon(emoji)} /></span>
                  )}
                </div>
                <textarea
                  value={title === 'Untitled' && canEdit ? (titleDraft ?? '') : title}
                  onChange={(e) => saveTitle(e.target.value.replace(/\n/g, ' '))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      editorRef.current?.commands.focus('start');
                    }
                  }}
                  readOnly={!canEdit}
                  placeholder="Untitled"
                  rows={1}
                  aria-label="Title"
                  className="mb-4 w-full resize-none overflow-hidden bg-transparent text-4xl font-bold leading-tight tracking-tight placeholder:text-muted-foreground/40 focus:outline-none [field-sizing:content]"
                />
                {loading ? (
                  <div className="space-y-3 pt-2" aria-busy>
                    <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
                    <div className="h-4 w-2/3 animate-pulse rounded bg-muted" />
                    <div className="h-4 w-1/2 animate-pulse rounded bg-muted" />
                  </div>
                ) : null}
                <div className={loading ? 'hidden' : undefined}>
                  {/* One editor per provider: its Collaboration stays bound to the document it was built with. */}
                  <PaperEditor
                    key={provider.clientId}
                    paperId={paperId}
                    provider={provider}
                    user={me ?? anonymous}
                    canEdit={canEdit}
                    canComment={canComment}
                    onEditor={onEditor}
                    onAskQuery={(selection) => {
                      if (!paper.can_run) return void toast.error('Only editors can ask query');
                      setPanel('chat');
                      if (selection) setChatDraft({ text: `About this passage in the paper:\n\n> ${selection.replace(/\n/g, '\n> ')}\n\n`, nonce: Date.now() });
                    }}
                    onAskInline={askInline}
                    agentBusy={agentBusy}
                    agentRunId={agentRunId}
                    agentError={agentError}
                    canAsk={paper.can_run}
                    onStartThread={(anchor) => {
                      if (!canComment) return;
                      setPanel('comments');
                      setDraft(anchor);
                      setActiveThread(null);
                    }}
                    onOpenThread={(threadId) => {
                      if (orphanRef.current.has(threadId)) return;
                      setPanel('comments');
                      setActiveThread(threadId);
                    }}
                    onInsertFrom={() => setInsertOpen(true)}
                    onSuggestionsChange={setSuggestionCount}
                    onThreadOrderChange={setThreadOrder}
                  />
                </div>
              </article>
            </div>
            {/* The chat stays mounted while hidden, so an inline ask runs without opening it. */}
            {paper.can_run && (
              <div className={cn('absolute inset-0 z-30 bg-background md:relative md:inset-auto md:z-auto md:w-[400px] md:flex-shrink-0', panel !== 'chat' && 'hidden')}>
                <PaperChatSidebar
                  sessionId={paper.session_id}
                  paperId={paperId}
                  prompt={prompt}
                  draft={chatDraft}
                  onPromptConsumed={() => setPrompt(null)}
                  onClose={() => setPanel(null)}
                  onBusyChange={setAgentBusy}
                  onRunChange={setAgentRunId}
                  onErrorChange={setAgentError}
                />
              </div>
            )}
            {panel === 'comments' && (
              <div className="absolute inset-0 z-30 bg-background md:relative md:inset-auto md:z-auto md:w-[400px] md:flex-shrink-0">
                <PaperCommentsPanel
                    paperId={paperId}
                    comments={comments}
                    currentUserId={me?.id ?? null}
                    canComment={paper.can_comment}
                    canEdit={canEdit}
                    activeThreadId={activeThread}
                    draft={draft}
                    order={threadOrder}
                    onDraftDone={(threadId) => {
                      setDraft(null);
                      if (threadId) setActiveThread(threadId);
                    }}
                    onSelectThread={(threadId) => {
                      setActiveThread(threadId);
                      const el = contentRef.current?.querySelector(`[data-comment="${threadId}"]`);
                      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    }}
                    onChanged={() => void loadComments()}
                    onClose={() => setPanel(null)}
                  />
              </div>
            )}
          </div>
        </div>
        <PaperShareDialog paper={paper} open={shareOpen} onOpenChange={setShareOpen} onChanged={setPaper} />
        {canEdit && <PaperVersionHistory paperId={paperId} open={historyOpen} onOpenChange={setHistoryOpen} />}
        <InsertFromDialog open={insertOpen} onOpenChange={setInsertOpen} onInsert={insertFrom} />
        {activeThread && <style>{`[data-comment="${activeThread.replace(/[^\w-]/g, '')}"] { background: rgb(251 191 36 / 0.45); }`}</style>}
        {orphans.length > 0 && <style>{`${orphans.map((id) => `.paper-comment[data-comment="${id.replace(/[^\w-]/g, '')}"]`).join(', ')} { background: none; border-bottom: none; cursor: auto; }`}</style>}
      </PaperContext.Provider>
    </AppShell>
  );
}
