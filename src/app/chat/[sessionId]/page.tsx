"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { DocumentPanel } from "@/components/document/DocumentPanel";
import { LinkedCommentContext, useLinkedComment } from "@/hooks/useLinkedComment";
import { ArtifactSqlPanel } from "@/components/document/ArtifactSqlPanel";
import { useDocument } from "@/hooks/useDocument";
import { useArtifactSqlUpdates } from "@/hooks/useArtifactSqlUpdates";
import { useChat } from "@/hooks/useChat";
import { useChartRenderMode } from "@/hooks/useChartRenderMode";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FileText, MoreHorizontal } from "lucide-react";
import { ChartConfig, Artifact, ActiveDocument, ImageAttachment, FileAttachment, Label } from "@/types";
import { useSidebar } from "@/hooks/useSidebar";
import { useSessionViewed } from "@/hooks/useSessionViewed";
import { useSessionPresence } from "@/hooks/useSessionPresence";
import { PresenceIndicator } from "@/components/chat/PresenceIndicator";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { ChatSkeleton } from "@/components/chat/ChatSkeleton";
import { downloadFile } from "@/lib/charts/export";
import { ShareDialog } from "@/components/chat/ShareDialog";
import { useMessageFeedback } from "@/hooks/useMessageFeedback";
import { usePlan } from "@/hooks/usePlan";
import { PlanPanel, artifactTitlesOf, messageLinkTargets } from "@/components/chat/PlanPanel";
import { CreatePaperDialog } from "@/components/chat/CreatePaperDialog";

interface SessionSource {
  dashboard_id: string | null;
  dashboard_title: string | null;
  widget_id: string | null;
  widget_title: string | null;
}

interface BackingDashboard {
  id: string;
  title: string;
}

export default function ChatSessionPage() {
  const params = useParams();
  // A notification's link to a comment on one of this chat's artifacts or messages.
  const linked = useLinkedComment();
  const router = useRouter();
  const sessionId = params.sessionId as string;

  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [isOwner, setIsOwner] = useState(true);
  const [isForking, setIsForking] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [sessionTitle, setSessionTitle] = useState<string | null>(null);
  const [sessionLabels, setSessionLabels] = useState<Label[]>([]);
  const [viaMcp, setViaMcp] = useState(false);
  const [source, setSource] = useState<SessionSource | null>(null);
  const [backingDashboard, setBackingDashboard] = useState<BackingDashboard | null>(null);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [showPaperDialog, setShowPaperDialog] = useState(false);
  const metaLoadedForSession = useRef<string | null>(null);

  const { activeDocument, showDocument, closeDocument, resetDismissed } = useDocument();
  const { mode: chartRenderMode } = useChartRenderMode();
  const chartRenderModeRef = useRef(chartRenderMode);
  useEffect(() => {
    chartRenderModeRef.current = chartRenderMode;
  }, [chartRenderMode]);


  const { feedbackMap, submitFeedback, removeFeedback } = useMessageFeedback(sessionId);
  const { plan, canEdit: canEditPlan, applyPlan, reload: reloadPlan, save: savePlan } = usePlan(sessionId);
  const { notifySessionsChanged, renamedSession } = useSidebar();
  // A rename from the history panel wins over the title loaded with the page.
  const shownTitle = renamedSession?.id === sessionId ? renamedSession.title : sessionTitle;
  // Who else has this session open; the session stream nudges refresh.
  const { viewers: otherViewers, refresh: refreshPresence } = useSessionPresence(sessionId);

  // The history sidebar keeps its own copy of each session's labels for the
  // filter/list — nudge it to refetch whenever they change here.
  const handleLabelsChange = useCallback(
    (next: Label[]) => {
      setSessionLabels(next);
      notifySessionsChanged();
    },
    [notifySessionsChanged],
  );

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
    loadSession,
    members,
    canEdit,
    canDownload,
    deleteMessage,
    setMembers,
    connectionIds,
    setConnectionIds,
  } = useChat({
    initialSessionId: sessionId,
    onDocument: (doc: ActiveDocument) => {
      const newArtifact: Artifact = {
        id: doc.artifactId || crypto.randomUUID(),
        session_id: sessionId || "",
        message_id: doc.messageId ?? null,
        type: doc.type,
        title: doc.title || null,
        data: doc.data,
        created_at: new Date().toISOString(),
      };
      setArtifacts((prev) => {
        if (prev.some((a) => a.id === newArtifact.id)) return prev;
        return [...prev, newArtifact];
      });
      // In inline mode, charts render inside the message bubble — don't open the panel.
      // Story blocks always render in the reply.
      if (doc.type === 'block' || (doc.type === 'chart' && chartRenderModeRef.current === 'inline')) {
        return;
      }
      showDocument(doc);
    },
    onArtifactsRefresh: (fresh: Artifact[]) => {
      // After a run completes, message IDs are rewritten from client UUIDs to
      // DB UUIDs. Replace artifacts with the DB-backed set so message_id
      // references resolve correctly (needed for inline chart rendering).
      setArtifacts(fresh);
    },
    onPlan: applyPlan,
    onPlanStale: reloadPlan,
    onPresenceStale: refreshPresence,
  });
  // Clears this session's "new result" bar in the history list.
  useSessionViewed(sessionId, isLoading || isQueued);

  const openArtifact = useCallback((artifactId: string) => {
    const artifact = artifacts.find((a) => a.id === artifactId);
    if (!artifact) return;
    showDocument({
      type: artifact.type,
      data: artifact.data,
      title: artifact.title || (artifact.data as ChartConfig).title,
      artifactId: artifact.id,
    }, { force: true });
  }, [artifacts, showDocument]);
  // A link followed while this chat is open changes only the query, so the
  // page stays mounted: open its artifact here. fetchSessionMeta opens the
  // one the page was loaded with.
  const openedLink = useRef(linked.artifactId);
  useEffect(() => {
    const id = linked.artifactId;
    if (id === openedLink.current || (id && !artifacts.some((a) => a.id === id))) return;
    openedLink.current = id;
    if (id) openArtifact(id);
  }, [linked.artifactId, artifacts, openArtifact]);
  const artifactTitles = useMemo(() => artifactTitlesOf(artifacts), [artifacts]);
  const planMessageIds = useMemo(() => messageLinkTargets(messages), [messages]);

  const { activeArtifact, onArtifactChange: handleArtifactChange } = useArtifactSqlUpdates({
    artifacts,
    setArtifacts,
    activeDocument,
    showDocument,
  });

  const handleSend = (
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean; mentionInvites?: boolean },
  ) => {
    resetDismissed();
    sendMessage(message, images, files, sendOptions);
  };

  // Load session data (messages via useChat, plus owner/artifacts from session API)
  const fetchSessionMeta = useCallback(async () => {
    if (!sessionId) return;
    if (metaLoadedForSession.current === sessionId) return;
    metaLoadedForSession.current = sessionId;
    try {
      const response = await fetch(`/api/sessions?id=${sessionId}`);
      const data = await response.json();
      if (response.ok) {
        setIsOwner(data.isOwner);
        if (data.session?.title) {
          setSessionTitle(data.session.title);
        }
        setSource(data.source ?? null);
        setBackingDashboard(data.dashboard ?? null);
        setSessionLabels(data.labels ?? []);
        setViaMcp(data.via_mcp === true);
        if (data.artifacts && data.artifacts.length > 0) {
          setArtifacts(data.artifacts);
          // In inline mode, skip auto-opening a chart artifact — charts render inline.
          // Still auto-open the most recent non-chart artifact if one exists.
          const candidatePool = data.artifacts.filter(
            (a: Artifact) => a.type !== 'block' && (chartRenderModeRef.current !== 'inline' || a.type !== 'chart'),
          );
          const linkedArtifact = linked.artifactId ? data.artifacts.find((a: Artifact) => a.id === linked.artifactId) : undefined;
          if (linkedArtifact || candidatePool.length > 0) {
            const lastArtifact = linkedArtifact ?? candidatePool[candidatePool.length - 1];
            showDocument({
              type: lastArtifact.type,
              data: lastArtifact.data,
              title:
                lastArtifact.title || (lastArtifact.data as ChartConfig).title,
              artifactId: lastArtifact.id,
            }, { force: true });
          }
        }
        setSessionLoaded(true);
      }
    } catch (err) {
      console.error("Failed to load session metadata:", err);
    }
  }, [sessionId, showDocument, linked.artifactId]);

  useEffect(() => {
    loadSession(sessionId);
    fetchSessionMeta();
  }, [sessionId, loadSession, fetchSessionMeta]);

  useEffect(() => {
    const hash = window.location.hash;
    if (!hash.startsWith('#message-') || messages.length === 0) return;
    const el = document.getElementById(hash.slice(1));
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('bg-yellow-50', 'dark:bg-yellow-900/20');
      const timer = setTimeout(() => el.classList.remove('bg-yellow-50', 'dark:bg-yellow-900/20'), 3000);
      return () => clearTimeout(timer);
    }
  }, [messages.length]);

  // Fork session
  const handleFork = async () => {
    setIsForking(true);
    try {
      const response = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          forkFromSessionId: sessionId,
        }),
      });

      const data = await response.json();

      if (response.ok && data.session) {
        router.push(`/chat/${data.session.id}`);
      } else {
        setForkError(data.error || "Failed to fork conversation");
      }
    } catch (err) {
      console.error("Failed to fork session:", err);
      setForkError("Failed to fork conversation");
    } finally {
      setIsForking(false);
    }
  };

  const handleShare = () => {
    setShowShareDialog(true);
  };

  const handleExportJSON = () => {
    const exportData = {
      exported_at: new Date().toISOString(),
      session: {
        id: sessionId,
      },
      messages: messages.map(({ id, role, content, metadata, timestamp, senderEmail }) => ({
        id,
        role,
        content,
        metadata: metadata ?? null,
        timestamp: timestamp instanceof Date ? timestamp.toISOString() : timestamp,
        sender_email: senderEmail ?? null,
      })),
      artifacts: artifacts.map(({ id, type, title, data, created_at }) => ({
        id,
        type,
        title,
        data,
        created_at,
      })),
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
    downloadFile(blob, `conversation-${sessionId}.json`);
    toast.success("Conversation exported");
  };

  const sourceLink = source?.dashboard_id
    ? {
        href: `/dashboard/${source.dashboard_id}`,
        label: source.widget_title
          ? `Drilldown on ${source.widget_title}`
          : `Back to ${source.dashboard_title ?? 'dashboard'}`,
      }
    : backingDashboard
      ? {
          href: `/dashboard/${backingDashboard.id}`,
          label: `Back to ${backingDashboard.title}`,
        }
      : undefined;

  // Story blocks render in their reply whatever the chart mode; the panel can't show them.
  const inlineChartArtifacts = artifacts.filter(
    (artifact) => artifact.type === 'block' || (chartRenderMode === 'inline' && artifact.type === 'chart'),
  );
  const panelArtifacts = artifacts.filter((artifact) => artifact.type !== 'block');

  const moreMenu = (
    <>
    {/* Export and Share, behind one button so the bar keeps to the
        chat's own controls. Share: admins get a dialog with Slack, others
        get copy-link. */}
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="More conversation actions" title="More">
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem onSelect={handleShare}>
          <ShareIcon className="h-4 w-4" />
          Share
        </DropdownMenuItem>
        {messages.length > 0 && (
          <DropdownMenuItem onSelect={handleExportJSON}>
            <DownloadIcon className="h-4 w-4" />
            Export conversation
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  );

  // In the chat's own bar, after Invite: the app header no longer repeats the
  // title, so from md up the conversation has one bar.
  const headerActions = (
    <>
      <PresenceIndicator viewers={otherViewers} />
      {/* Artifacts button - show when artifacts exist but panel is closed */}
      {panelArtifacts.length > 0 && !activeDocument && (
        <Button
          variant="outline"
          size="xs"
          onClick={() => {
            const lastArtifact = panelArtifacts[panelArtifacts.length - 1];
            showDocument({
              type: lastArtifact.type,
              data: lastArtifact.data,
              title:
                lastArtifact.title ||
                (lastArtifact.data as ChartConfig).title,
              artifactId: lastArtifact.id,
            }, { force: true });
          }}
          aria-label={`${panelArtifacts.length} ${panelArtifacts.length === 1 ? "artifact" : "artifacts"}`}
        >
          <ArtifactIcon type={panelArtifacts[panelArtifacts.length - 1]?.type || "chart"} />
          {/* Below sm only the count shows, beside the bar's other buttons. */}
          <span>
            {panelArtifacts.length}
            <span className="hidden sm:inline">
              {" "}
              {panelArtifacts.length === 1 ? "Artifact" : "Artifacts"}
            </span>
          </span>
        </Button>
      )}
      {/* A drill-down's chat too, once asked something: its seed alone is no analysis. A dashboard's own chat isn't one to save. */}
      {isOwner && sessionLoaded && !backingDashboard && messages.some((m) => m.role === "user") && !isLoading && (
        <Button
          variant="outline"
          size="xs"
          onClick={() => setShowPaperDialog(true)}
          aria-label="Create paper from this conversation"
          title="Turn this conversation into a paper"
        >
          <FileText className="size-3.5" />
          {/* Below sm only the icon shows, beside the bar's other buttons. */}
          <span className="hidden sm:inline">Create paper</span>
        </Button>
      )}
      {moreMenu}
    </>
  );

  return (
    <AppShell
      headerProps={{
        titleLink: true,
        viaMcp,
        sourceLink,
      }}
    >
      {/* Hold a skeleton until the conversation is in hand. Rendering the chat
          early shows its empty state, which reads as the landing page. Release
          the gate on error: `sessionLoaded` is only set on a 2xx and never
          retries, so a 403/404 would otherwise spin forever — and the error
          text, the read-only banner and Fork all live in the other branch. */}
      {!sessionLoaded && messages.length === 0 && !error ? (
        <ChatSkeleton showHeader={false} />
      ) : (
      <div className="relative flex flex-1 min-w-0 min-h-0">
        {/* Chat Panel - Left side */}
        <div
          className={`flex flex-col flex-1 min-w-0 min-h-0 ${activeDocument ? "md:w-1/2" : "w-full"}`}
        >
          {/* Read-only banner */}
          {!isOwner && !canEdit && (
            <div className="bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-800 px-4 py-3">
              <div className="flex items-center justify-between max-w-4xl mx-auto">
                <div className="flex items-center gap-2">
                  <EyeIcon className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                  <span className="text-sm text-amber-800 dark:text-amber-200">
                    You&apos;re viewing a shared conversation (read-only)
                  </span>
                </div>
                <Button
                  onClick={handleFork}
                  disabled={isForking}
                  size="sm"
                  className="bg-amber-600 hover:bg-amber-700 text-white"
                >
                  {isForking ? (
                    <>
                      <LoadingSpinner className="h-3.5 w-3.5" />
                      Forking...
                    </>
                  ) : (
                    <>
                      <ForkIcon className="h-3.5 w-3.5" />
                      Fork to continue
                    </>
                  )}
                </Button>
              </div>
            </div>
          )}

          {/* The working plan, pinned above the conversation */}
          {plan && (
            <PlanPanel
              plan={plan}
              canEdit={canEditPlan && (isOwner || canEdit)}
              onSave={savePlan}
              onOpenArtifact={openArtifact}
              artifactTitles={artifactTitles}
              messageIds={planMessageIds}
            />
          )}

          {/* Chat */}
          <LinkedCommentContext.Provider value={linked}>
          <ChatPanel
            messages={messages}
            isLoading={isLoading}
            isQueued={isQueued}
            queueVersion={queueVersion}
            error={error || forkError}
            onSend={handleSend}
            onStop={stopGeneration}
            onSteer={steerMessage}
            sources={{ value: connectionIds, onChange: setConnectionIds }}
            canSteer={canSteer}
            className="flex-1"
            disabled={!isOwner && !canEdit}
            enableCollaboration={sessionLoaded}
            sessionId={sessionId}
            members={members}
            isOwner={isOwner}
            canEdit={canEdit}
            canDownload={canDownload}
            onDeleteMessage={deleteMessage}
            onMembersChange={setMembers}
            labels={sessionLabels}
            onLabelsChange={handleLabelsChange}
            artifacts={inlineChartArtifacts}
            onArtifactChange={handleArtifactChange}

            feedbackMap={feedbackMap}
            title={shownTitle}
            onFeedbackSubmit={submitFeedback}
            onFeedbackRemove={removeFeedback}
            headerActions={headerActions}
            // Once loaded: isOwner starts true, and the composer shouldn't swap fields under a non-owner.
            // Not a dashboard's backing session: its people are shared from the dashboard (inviteChatMentions skips it).
            mentionInvites={sessionLoaded && !backingDashboard}
          />
          </LinkedCommentContext.Provider>
        </div>

        {/* Document Panel - Right side (only when artifact is selected) */}
        {activeDocument && (
          <div className="w-full md:w-1/2 absolute md:relative inset-0 md:inset-auto z-10 md:z-auto flex flex-col border-l-0 md:border-l bg-background">
            {/* Artifact header - matches main header exactly */}
            <header className="flex items-center justify-between px-4 py-3 border-b">
              <div className="flex items-center gap-2 overflow-x-auto min-w-0">
                {panelArtifacts
                  .filter((a) => chartRenderMode !== 'inline' || a.type !== 'chart')
                  .map((artifact, index) => (
                    <button
                      key={artifact.id}
                      onClick={() =>
                        showDocument({
                          type: artifact.type,
                          data: artifact.data,
                          title:
                            artifact.title ||
                            (artifact.data as ChartConfig).title,
                          artifactId: artifact.id,
                        }, { force: true })
                      }
                      className={cn(
                        "flex items-center gap-2 px-2 py-1 rounded-md text-left transition-colors whitespace-nowrap",
                        activeDocument?.artifactId === artifact.id
                          ? "bg-neutral-100 dark:bg-neutral-800"
                          : "hover:bg-neutral-50 dark:hover:bg-neutral-800/50",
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
              <div className="flex items-center gap-1 shrink-0 ml-2">
                {/* Below md the panel covers the chat and its bar: Share and
                    Export stay reachable from here. */}
                <div className="md:hidden">{moreMenu}</div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => closeDocument()}
                >
                  <CloseIcon className="h-4 w-4" />
                </Button>
              </div>
            </header>

            {/* Document content */}
            <DocumentPanel
              document={activeDocument}
              onClose={closeDocument}
              className="flex-1 border-l-0"
              hideHeader
              artifactId={activeDocument.artifactId}
              focusCommentId={linked.artifactId && linked.artifactId === activeDocument.artifactId ? linked.commentId : null}
              footer={
                activeArtifact && (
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
      )}

      <ShareDialog
        sessionId={sessionId}
        open={showShareDialog}
        onOpenChange={setShowShareDialog}
      />
      {/* The conversation as a private paper, drafted by query from the questions picked. */}
      {showPaperDialog && <CreatePaperDialog sessionId={sessionId} onClose={() => setShowPaperDialog(false)} />}
    </AppShell>
  );
}

function DownloadIcon({ className }: { className?: string }) {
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
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" x2="12" y1="15" y2="3" />
    </svg>
  );
}

function ShareIcon({ className }: { className?: string }) {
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
      <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
      <polyline points="16 6 12 2 8 6" />
      <line x1="12" x2="12" y1="2" y2="15" />
    </svg>
  );
}

function EyeIcon({ className }: { className?: string }) {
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
      <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function ForkIcon({ className }: { className?: string }) {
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
      <circle cx="12" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="6" r="3" />
      <path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" />
      <path d="M12 12v3" />
    </svg>
  );
}

function LoadingSpinner({ className }: { className?: string }) {
  return (
    <svg
      className={`animate-spin ${className || ""}`}
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
      />
    </svg>
  );
}

function ArtifactIcon({ type }: { type: string }) {
  if (type === "chart") {
    return (
      <svg
        className="h-3.5 w-3.5 text-muted-foreground"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      >
        <path d="M3 3v18h18" />
        <path d="m19 9-5 5-4-4-3 3" />
      </svg>
    );
  }
  if (type === "table") {
    return (
      <svg
        className="h-3.5 w-3.5 text-muted-foreground"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      >
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 9h18" />
        <path d="M3 15h18" />
        <path d="M9 3v18" />
      </svg>
    );
  }
  if (type === "kpi") {
    return (
      <svg
        className="h-3.5 w-3.5 text-muted-foreground"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      >
        <path d="M4 19V5" />
        <path d="M4 19h16" />
        <path d="M8 15l3-3 3 2 5-6" />
      </svg>
    );
  }
  return (
    <svg
      className="h-3.5 w-3.5 text-muted-foreground"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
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
    case "chart":
      return `Chart ${num}`;
    case "table":
      return `Table ${num}`;
    case "kpi":
      return `KPI ${num}`;
    case "document":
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

  if (diffMins < 1) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;

  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
