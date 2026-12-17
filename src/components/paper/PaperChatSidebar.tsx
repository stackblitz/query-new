'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { ChatPanel } from '@/components/chat/ChatPanel';
import { PlanPanel, messageLinkTargets } from '@/components/chat/PlanPanel';
import { Button } from '@/components/ui/button';
import { useChat } from '@/hooks/useChat';
import { usePlan } from '@/hooks/usePlan';

interface PaperChatSidebarProps {
  sessionId: string;
  paperId: string;
  /** One-shot prompt to send (Review, Ask query, a block's Explain); re-sent when the nonce changes. */
  prompt?: { text: string; nonce: number } | null;
  onPromptConsumed?: () => void;
  /** Text to put in the composer, unsent. */
  draft?: { text: string; nonce: number };
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** The chat's current run: the inline bar reviews only its suggestions. */
  onRunChange?: (runId: string | null) => void;
  /** The chat's error: the inline bar shows it while the chat is hidden. */
  onErrorChange?: (error: string | null) => void;
}

/** The paper's chat: query with every chat tool, plus the paper tools acting on this paper. */
export function PaperChatSidebar({ sessionId, paperId, prompt, onPromptConsumed, draft: draftProp, onClose, onBusyChange, onRunChange, onErrorChange }: PaperChatSidebarProps) {
  const { plan, canEdit: canEditPlan, applyPlan, reload: reloadPlan, save: savePlan } = usePlan(sessionId);
  const { messages, isLoading, isQueued, queueVersion, error, activeRunId, sendMessage, stopGeneration, steerMessage, canSteer, members, canEdit, canDownload, deleteMessage, loadSession, connectionIds, setConnectionIds } = useChat({
    initialSessionId: sessionId,
    paperId,
    onPlan: applyPlan,
    onPlanStale: reloadPlan,
  });
  const planMessageIds = useMemo(() => messageLinkTargets(messages), [messages]);

  const [historyLoaded, setHistoryLoaded] = useState(false);
  const loadSessionRef = useRef(loadSession);
  useEffect(() => {
    loadSessionRef.current = loadSession;
  }, [loadSession]);
  const loadedRef = useRef<string | null>(null);
  useEffect(() => {
    if (loadedRef.current === sessionId) return;
    loadedRef.current = sessionId;
    void loadSessionRef.current(sessionId).finally(() => setHistoryLoaded(true));
  }, [sessionId]);

  // Sends wait for the history: a load landing after a send would replace it.
  const sentNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!historyLoaded || !prompt || sentNonce.current === prompt.nonce) return;
    sentNonce.current = prompt.nonce;
    void sendMessage(prompt.text);
    onPromptConsumed?.();
  }, [historyLoaded, prompt, sendMessage, onPromptConsumed]);

  useEffect(() => onBusyChange?.(isLoading || isQueued), [isLoading, isQueued, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  useEffect(() => onRunChange?.(activeRunId), [activeRunId, onRunChange]);
  useEffect(() => onErrorChange?.(error), [error, onErrorChange]);
  useEffect(() => () => onErrorChange?.(null), [onErrorChange]);

  const [ownDraft, setOwnDraft] = useState<{ text: string; nonce: number } | undefined>(undefined);
  // The newer of the page's draft (a selection to ask about) and an example clicked here.
  const draft = draftProp && (!ownDraft || draftProp.nonce > ownDraft.nonce) ? draftProp : ownDraft;
  const suggest = useCallback((text: string) => setOwnDraft({ text, nonce: Date.now() }), []);

  return (
    <div className="flex h-full flex-col border-l bg-background">
      <div className="flex items-center justify-between border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-4 w-4 text-violet-600 dark:text-violet-300" />
          <div className="min-w-0">
            <h2 className="text-sm font-medium">Ask Query</h2>
            <p className="truncate text-xs text-muted-foreground">Edits show up as suggestions you can accept</p>
          </div>
        </div>
        <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onClose} aria-label="Close chat"><X className="h-4 w-4" /></Button>
      </div>
      {plan && <PlanPanel plan={plan} canEdit={canEditPlan && canEdit} onSave={savePlan} messageIds={planMessageIds} compact />}
      <div className="min-h-0 flex-1">
        <ChatPanel
          messages={messages}
          isLoading={isLoading}
          isQueued={isQueued}
          queueVersion={queueVersion}
          error={error}
          onSend={sendMessage}
          onStop={stopGeneration}
          onSteer={steerMessage}
          sources={{ value: connectionIds, onChange: setConnectionIds }}
          canSteer={canSteer}
          sessionId={sessionId}
          members={members}
          canEdit={canEdit}
          canDownload={canDownload}
          onDeleteMessage={deleteMessage}
          disabled={!historyLoaded}
          inputPlaceholder={historyLoaded ? 'Ask Query to write, chart or review…' : 'Loading conversation…'}
          inputDraft={draft}
          emptyState={
            <div className="flex h-full flex-col items-center justify-center space-y-3 px-4 text-muted-foreground">
              <p className="text-center text-sm">query works with your data and writes into this paper. Everything it adds shows up as a suggestion you accept or reject.</p>
              <div className="space-y-1.5 text-xs">
                {[
                  'Add KPI tiles for revenue, orders and AOV this month vs last',
                  'Draft an executive summary from what’s here',
                  'Chart weekly active users for the last 12 weeks under "Evidence"',
                  'Review this paper and check the numbers',
                ].map((s) => (
                  <button key={s} type="button" onClick={() => suggest(s)} className="block w-full rounded-md border px-2 py-1.5 text-left hover:bg-accent">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          }
        />
      </div>
    </div>
  );
}
