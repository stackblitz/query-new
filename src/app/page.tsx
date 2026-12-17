'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ChatPanel } from '@/components/chat/ChatPanel';
import { DocumentPanel } from '@/components/document/DocumentPanel';
import { ArtifactSqlPanel } from '@/components/document/ArtifactSqlPanel';
import { LandingSearchBox } from '@/components/landing/LandingSearchBox';
import { LandingExplore } from '@/components/landing/LandingExplore';
import { ConnectWarehouseNotice } from '@/components/landing/ConnectWarehouseNotice';
import { LandingStarters } from '@/components/landing/LandingStarters';
import { RoutingConfirmDialog } from '@/components/routing/RoutingConfirmDialog';
import { useChat } from '@/hooks/useChat';
import { usePlan } from '@/hooks/usePlan';
import { PlanPanel, artifactTitlesOf, messageLinkTargets } from '@/components/chat/PlanPanel';
import { useDocument } from '@/hooks/useDocument';
import { useArtifactSqlUpdates } from '@/hooks/useArtifactSqlUpdates';
import { useRoutingMode } from '@/hooks/useRoutingMode';
import { useChartRenderMode } from '@/hooks/useChartRenderMode';
import { writePendingPrompt, buildHashFragment, cleanupPendingPrompt } from '@/lib/pending-prompt';
import { Button } from '@/components/ui/button';
import { ActiveDocument, Artifact, ChartConfig, ImageAttachment, FileAttachment, Label } from '@/types';
import { cn } from '@/lib/utils';
import { AppShell } from '@/components/layout/AppShell';
import { useSidebar } from '@/hooks/useSidebar';
import { useSessionViewed } from '@/hooks/useSessionViewed';
import { toast } from 'sonner';

export default function Home() {
  const router = useRouter();
  const pathname = usePathname();
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [sessionLabels, setSessionLabels] = useState<Label[]>([]);
  const { notifySessionsChanged, askedPrompt, clearAskedPrompt } = useSidebar();
  const { activeDocument, showDocument, closeDocument, resetDismissed } = useDocument();
  const { mode: routingMode } = useRoutingMode();
  // A new chat's first conversation runs on this page (the URL is swapped to
  // /chat/<id> without remounting), so it must honour the setting too.
  const { mode: chartRenderMode } = useChartRenderMode();
  const chartRenderModeRef = useRef(chartRenderMode);
  useEffect(() => {
    chartRenderModeRef.current = chartRenderMode;
  }, [chartRenderMode]);

  const [isRouting, setIsRouting] = useState(false);
  // What's typed on the landing page, which the dashboards and apps below search by.
  const [landingDraft, setLandingDraft] = useState('');
  // The sticky composer's height: the Explore header sticks just under it.
  const [composerHeight, setComposerHeight] = useState(0);
  const [routerResult, setRouterResult] = useState<{ mode: 'chat' | 'dashboard'; title?: string } | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState('');
  const [pendingImages, setPendingImages] = useState<ImageAttachment[] | undefined>();
  const [pendingFiles, setPendingFiles] = useState<FileAttachment[] | undefined>();
  // Held across the router's confirm dialog so the manual-select path keeps the
  // "notify me when done" choice made in the composer.
  const [pendingNotify, setPendingNotify] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const routedSessionRef = useRef(false);
  const dialogResolvedRef = useRef(false);
  const routingInFlightRef = useRef(false);

  const {
    messages,
    isLoading,
    isQueued,
    queueVersion,
    error,
    sendMessage,
    stopGeneration,
    steerMessage,
    canSteer,
    sessionId,
    members,
    setMembers,
    canEdit,
    canDownload,
    deleteMessage,
    clearMessages,
    connectionIds,
    setConnectionIds,
  } = useChat({
    onDocument: (doc: ActiveDocument) => {
      const newArtifact: Artifact = {
        id: doc.artifactId || crypto.randomUUID(),
        session_id: sessionId || '',
        message_id: doc.messageId ?? null,
        type: doc.type,
        title: doc.title || null,
        data: doc.data,
        created_at: new Date().toISOString(),
      };
      setArtifacts(prev => {
        if (prev.some(a => a.id === newArtifact.id)) return prev;
        return [...prev, newArtifact];
      });
      // Inline charts and story blocks render under their reply, as on /chat/[id].
      if (doc.type === 'block' || (doc.type === 'chart' && chartRenderModeRef.current === 'inline')) return;
      showDocument(doc);
    },
    // The saved artifacts, with their SQL, once the run ends (as on /chat/[id]).
    onArtifactsRefresh: setArtifacts,
    // usePlan needs the session id this hook returns, so it is reached through a ref.
    onPlan: (next) => planRef.current?.applyPlan(next),
    onPlanStale: () => void planRef.current?.reload(),
    onSessionChange: (newSessionId: string) => {
      window.history.replaceState(null, '', `/chat/${newSessionId}`);
      if (routedSessionRef.current) {
        try {
          sessionStorage.setItem(`query-new-routed-${newSessionId}`, 'chat');
        } catch {
          // ignore
        }
        routedSessionRef.current = false;
      }
    },
  });

  // The first run is watched here, before /chat/[id] ever mounts.
  useSessionViewed(sessionId, isLoading || isQueued);

  const planState = usePlan(sessionId);
  const planRef = useRef<typeof planState | null>(null);
  useEffect(() => {
    planRef.current = planState;
  }, [planState]);
  const { plan } = planState;
  const artifactTitles = useMemo(() => artifactTitlesOf(artifacts), [artifacts]);
  const planMessageIds = useMemo(() => messageLinkTargets(messages), [messages]);

  const { activeArtifact, onArtifactChange: handleArtifactChange } = useArtifactSqlUpdates({
    artifacts,
    setArtifacts,
    activeDocument,
    showDocument,
  });

  // "New chat" is a plain link to "/", but the replaceState above leaves the
  // router tree pointing at "/" while the URL says /chat/<id>. Navigating there
  // therefore reconciles this component in place instead of remounting it, so
  // without an explicit reset the next message posts to the session we just
  // left and replays its history. Arming on /chat/* (rather than testing
  // `pathname === '/' && sessionId`) keeps this from firing on the render where
  // sessionId is already set but the low-priority pathname update hasn't
  // committed — which would wipe the conversation as it starts streaming.
  const wasConversation = useRef(false);
  useEffect(() => {
    if (pathname.startsWith('/chat/')) {
      wasConversation.current = true;
    } else if (wasConversation.current) {
      wasConversation.current = false;
      clearMessages();
      setArtifacts([]);
      setSessionLabels([]);
      closeDocument();
    }
  }, [pathname, clearMessages, closeDocument]);

  // The history sidebar keeps its own copy of each session's labels for the
  // filter/list — nudge it to refetch whenever they change here.
  const handleLabelsChange = useCallback(
    (next: Label[]) => {
      setSessionLabels(next);
      notifySessionsChanged();
    },
    [notifySessionsChanged],
  );

  const executeChatFlow = useCallback((
    prompt: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean },
  ) => {
    routedSessionRef.current = true;
    resetDismissed();
    sendMessage(prompt, images, files, sendOptions);
  }, [sendMessage, resetDismissed]);

  const executeDashboardFlow = useCallback(async (
    prompt: string,
    title?: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean },
  ) => {
    const nonce = writePendingPrompt({
      prompt,
      mode: 'dashboard',
      title,
      notifyOnComplete: sendOptions?.notifyOnComplete,
      // The dashboard's chat is its own useChat: without them its run would use every database.
      ...(connectionIds.length > 0 ? { connectionIds } : {}),
    });
    if (!nonce) {
      toast.error('Could not save prompt, starting chat instead');
      executeChatFlow(prompt, images, files, sendOptions);
      return;
    }
    try {
      const res = await fetch('/api/dashboards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title || 'Untitled Dashboard' }),
      });
      if (!res.ok) throw new Error('Dashboard creation failed');
      const dashboard = await res.json();
      router.push(`/dashboard/${dashboard.id}${buildHashFragment(nonce)}`);
    } catch {
      cleanupPendingPrompt(nonce);
      toast.error('Could not create dashboard, starting chat instead');
      executeChatFlow(prompt, images, files, sendOptions);
    }
  }, [executeChatFlow, router, connectionIds]);

  const handleRouteAndSend = useCallback(async (
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean },
  ) => {
    if (routingInFlightRef.current) return;
    routingInFlightRef.current = true;

    setPendingPrompt(message);
    setPendingImages(images);
    setPendingFiles(files);
    setPendingNotify(sendOptions?.notifyOnComplete ?? false);
    setIsRouting(true);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    try {
      const res = await fetch('/api/route-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: message }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      let result: { mode: 'chat' | 'dashboard'; title?: string } = { mode: 'chat' };
      if (res.ok) {
        const data = await res.json();
        if (data.mode === 'chat' || data.mode === 'dashboard') {
          result = data;
        }
        if (data.debug) {
          console.log('[route-prompt] mode:', data.mode, '| reason:', data.debug.reason);
          console.log('[route-prompt] model:', data.debug.model, '| latency:', data.debug.latencyMs + 'ms', '| stopReason:', data.debug.stopReason);
          console.log('[route-prompt] usage:', data.debug.usage, '| truncated:', data.debug.truncated);
        }
      }

      if (routingMode === 'manual') {
        setRouterResult(result);
        dialogResolvedRef.current = false;
        setShowConfirmDialog(true);
        setIsRouting(false);
        return;
      }

      // Auto mode — force chat when attachments are present (dashboard can't use them)
      const hasAttachments = (images && images.length > 0) || (files && files.length > 0);
      if (result.mode === 'dashboard' && !hasAttachments) {
        await executeDashboardFlow(message, result.title, images, files, sendOptions);
      } else {
        executeChatFlow(message, images, files, sendOptions);
      }
    } catch (err) {
      console.warn('[routing] classifier failed, falling back to chat:', (err as Error)?.message);
      clearTimeout(timeoutId);
      executeChatFlow(message, images, files, sendOptions);
    } finally {
      routingInFlightRef.current = false;
      setIsRouting(false);
    }
  }, [routingMode, executeChatFlow, executeDashboardFlow]);

  const handleManualSelect = useCallback(async (mode: 'chat' | 'dashboard') => {
    if (dialogResolvedRef.current) return;
    dialogResolvedRef.current = true;
    setShowConfirmDialog(false);
    setIsRouting(true);

    const hasAttachments = (pendingImages && pendingImages.length > 0) || (pendingFiles && pendingFiles.length > 0);
    const sendOptions = { notifyOnComplete: pendingNotify };
    if (mode === 'dashboard' && !hasAttachments) {
      await executeDashboardFlow(pendingPrompt, routerResult?.title, pendingImages, pendingFiles, sendOptions);
    } else {
      executeChatFlow(pendingPrompt, pendingImages, pendingFiles, sendOptions);
    }

    setIsRouting(false);
    setRouterResult(null);
  }, [pendingPrompt, pendingImages, pendingFiles, routerResult, executeChatFlow, executeDashboardFlow]);

  const handleSend = (
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean; mentionInvites?: boolean },
  ) => {
    resetDismissed();
    sendMessage(message, images, files, sendOptions);
  };

  const isLanding = messages.length === 0 && !isLoading;

  // A prompt asked from the history search ("Ask … about") starts a new
  // conversation, sent as if typed here. Asked away from "/" (including a
  // conversation this page hosts at /chat/<id>), it waits for the navigation
  // to bring back the empty landing. Asked on "/" while that can't happen (an
  // earlier prompt is being routed or waits on the confirm dialog, or its
  // conversation has started but the URL isn't /chat/<id> yet), nothing would
  // bring the landing back, so it is turned down with a notice rather than
  // held and sent later, unasked. So is one whose wait ends on a landing that
  // isn't fresh: clearMessages leaves a run that is still going loading, and
  // that run's `done` sets its session id again, so sending then would post
  // into the conversation just left. The refs keep a re-run from sending it twice.
  const handledAskRef = useRef<typeof askedPrompt>(null);
  const awaitedAskRef = useRef<typeof askedPrompt>(null);
  const routerBusy = isRouting || showConfirmDialog;
  useEffect(() => {
    if (!askedPrompt || handledAskRef.current === askedPrompt) return;
    if (pathname !== '/') {
      awaitedAskRef.current = askedPrompt;
      return;
    }
    const canSend = isLanding && !sessionId && !routerBusy && !routingInFlightRef.current;
    const awaited = awaitedAskRef.current === askedPrompt;
    // Back on "/", but the reset to the empty landing hasn't committed yet.
    if (!canSend && awaited && messages.length > 0) return;
    handledAskRef.current = askedPrompt;
    clearAskedPrompt();
    if (canSend) void handleRouteAndSend(askedPrompt.prompt);
    else if (awaited) toast.info('Your last question is still running. Ask again once it finishes.');
    else toast.info('Your last question is still starting. Ask again in a moment.');
  }, [askedPrompt, isLanding, sessionId, messages.length, pathname, routerBusy, clearAskedPrompt, handleRouteAndSend]);

  const inlineArtifacts = artifacts.filter(
    (artifact) => artifact.type === 'block' || (chartRenderMode === 'inline' && artifact.type === 'chart'),
  );
  // The panel can't show story blocks; inline charts stay out of its tabs, as on /chat/[id].
  const panelArtifacts = artifacts.filter((artifact) => artifact.type !== 'block');

  const artifactsAction = panelArtifacts.length > 0 && !activeDocument ? (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => {
        const lastArtifact = panelArtifacts[panelArtifacts.length - 1];
        showDocument({
          type: lastArtifact.type,
          data: lastArtifact.data,
          title: lastArtifact.title || (lastArtifact.data as ChartConfig).title,
          artifactId: lastArtifact.id,
        }, { force: true });
      }}
      className="text-xs"
    >
      <ArtifactIcon type={panelArtifacts[panelArtifacts.length - 1]?.type || 'chart'} />
      <span className="ml-1.5">{panelArtifacts.length} {panelArtifacts.length === 1 ? 'Artifact' : 'Artifacts'}</span>
    </Button>
  ) : null;

  if (isLanding) {
    return (
      <AppShell>
        {/* One scroll column: the composer sticks to its top while the
            dashboards and apps below scroll under it. */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <div className="flex min-h-full flex-col items-center">
            {/* A fixed top spacer, so the composer holds still while the
                dashboards below change with what's typed. */}
            <div aria-hidden className="h-[16vh] shrink-0" />
            <ConnectWarehouseNotice />
            <LandingSearchBox
              onSend={handleRouteAndSend}
              isLoading={isRouting}
              disabled={isRouting}
              onInputChange={setLandingDraft}
              onComposerResize={setComposerHeight}
              sources={{ value: connectionIds, onChange: setConnectionIds }}
            />
            {/* A refused first message (no LLM set up, an org limit) drops back here: say why. */}
            {error && (
              <p role="alert" className="mt-3 max-w-2xl px-4 text-center text-sm text-destructive">
                {error}
              </p>
            )}
            <LandingStarters onAsk={handleRouteAndSend} disabled={isRouting} />
            <div aria-hidden className="min-h-10 grow" />
            <div className="w-full shrink-0 pb-6">
              <LandingExplore query={landingDraft} stickyTop={composerHeight} />
            </div>
            <footer className="shrink-0 px-4 pb-3 text-center text-xs text-muted-foreground">
              Query can make mistakes.
            </footer>
          </div>
        </div>

        <RoutingConfirmDialog
          open={showConfirmDialog}
          onOpenChange={(open) => {
            if (!open) {
              setShowConfirmDialog(false);
              if (!dialogResolvedRef.current) {
                // User dismissed without selecting — return to landing
                setRouterResult(null);
              }
              dialogResolvedRef.current = false;
            }
          }}
          recommendation={routerResult?.mode ?? 'chat'}
          onSelect={handleManualSelect}
        />
      </AppShell>
    );
  }

  return (
    <AppShell
      headerProps={{
        actions: artifactsAction,
      }}
    >
      <div className="relative flex flex-1 min-w-0 min-h-0">
        <div className={`flex flex-col flex-1 min-w-0 min-h-0 ${activeDocument ? 'md:w-1/2' : 'w-full'}`}>
          {plan && (
            <PlanPanel
              plan={plan}
              canEdit={planState.canEdit}
              onSave={planState.save}
              onOpenArtifact={(id) => {
                const artifact = artifacts.find((a) => a.id === id);
                if (artifact) {
                  showDocument({
                    type: artifact.type,
                    data: artifact.data,
                    title: artifact.title || (artifact.data as ChartConfig).title,
                    artifactId: artifact.id,
                  }, { force: true });
                }
              }}
              messageIds={planMessageIds}
              artifactTitles={artifactTitles}
            />
          )}
          <ChatPanel
            messages={messages}
            isLoading={isLoading}
            isQueued={isQueued}
            queueVersion={queueVersion}
            error={error}
            onSend={handleSend}
            onStop={stopGeneration}
            onSteer={steerMessage}
            sources={{ value: connectionIds, onChange: setConnectionIds }}
            canSteer={canSteer}
            className="flex-1"
            enableCollaboration={!!sessionId}
            sessionId={sessionId}
            members={members}
            onMembersChange={setMembers}
            isOwner={true}
            // Home stays mounted once its conversation starts (the URL is only replaced), so as on /chat/[id].
            mentionInvites={!!sessionId}
            canEdit={canEdit}
            canDownload={canDownload}
            onDeleteMessage={deleteMessage}
            labels={sessionLabels}
            onLabelsChange={handleLabelsChange}
            artifacts={inlineArtifacts}
            onArtifactChange={handleArtifactChange}
          />
        </div>

        {activeDocument && (
          <div className="w-full md:w-1/2 absolute md:relative inset-0 md:inset-auto z-10 md:z-auto flex flex-col border-l-0 md:border-l bg-background">
            <header className="flex items-center justify-between px-4 py-3 border-b">
              <div className="flex items-center gap-2 overflow-x-auto min-w-0">
                {panelArtifacts
                  .filter((a) => chartRenderMode !== 'inline' || a.type !== 'chart')
                  .map((artifact, index) => (
                  <button
                    key={artifact.id}
                    onClick={() => showDocument({
                      type: artifact.type,
                      data: artifact.data,
                      title: artifact.title || (artifact.data as ChartConfig).title,
                      artifactId: artifact.id,
                    }, { force: true })}
                    className={cn(
                      'flex items-center gap-2 px-2 py-1 rounded-md text-left transition-colors whitespace-nowrap',
                      activeDocument?.artifactId === artifact.id
                        ? 'bg-neutral-100 dark:bg-neutral-800'
                        : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/50'
                    )}
                  >
                    <ArtifactIcon type={artifact.type} />
                    <span className="text-sm font-medium">
                      {artifact.title || getArtifactTitle(artifact.type, index)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {formatArtifactTime(artifact.created_at)}
                    </span>
                  </button>
                ))}
              </div>
              <Button variant="ghost" size="icon" onClick={closeDocument} className="shrink-0 ml-2">
                <CloseIcon className="h-4 w-4" />
              </Button>
            </header>

            <DocumentPanel
              document={activeDocument}
              onClose={closeDocument}
              className="flex-1 border-l-0"
              hideHeader
              footer={
                activeArtifact && sessionId && (
                  <ArtifactSqlPanel
                    key={activeArtifact.id}
                    sessionId={sessionId}
                    artifact={activeArtifact}
                    canEdit={canEdit}
                    onArtifactChange={handleArtifactChange}
                  />
                )
              }
            />
          </div>
        )}
      </div>
    </AppShell>
  );
}

function ArtifactIcon({ type }: { type: string }) {
  if (type === 'chart') {
    return (
      <svg className="h-3.5 w-3.5 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M3 3v18h18" />
        <path d="m19 9-5 5-4-4-3 3" />
      </svg>
    );
  }
  if (type === 'table') {
    return (
      <svg className="h-3.5 w-3.5 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 9h18" />
        <path d="M3 15h18" />
        <path d="M9 3v18" />
      </svg>
    );
  }
  return (
    <svg className="h-3.5 w-3.5 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function getArtifactTitle(type: string, index: number): string {
  const num = index + 1;
  switch (type) {
    case 'chart':
      return `Chart ${num}`;
    case 'table':
      return `Table ${num}`;
    case 'document':
      return `Doc ${num}`;
    default:
      return `Artifact ${num}`;
  }
}

function formatArtifactTime(timestamp: string): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;

  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
