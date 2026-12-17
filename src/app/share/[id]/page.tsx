'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Card, CardContent } from '@/components/ui/card';
import { MessageBubble } from '@/components/chat/MessageBubble';
import { ChartView } from '@/components/document/ChartView';
import { TableView } from '@/components/document/TableView';
import { KPICard } from '@/components/dashboard/KPICard';
import { ReactionBar } from '@/components/document/ReactionBar';
import { CommentsPanel } from '@/components/document/CommentsPanel';
import { ChatMessage, Artifact, ChartConfig, KPIConfig, TableData } from '@/types';
import { cn } from '@/lib/utils';
import { useBranding } from '@/hooks/useBranding';
import { formatDateTime } from '@/lib/format-date';

export const dynamic = 'force-dynamic';

interface Session {
  id: string;
  title: string | null;
  created_at: string;
}

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

export default function SharePage() {
  const params = useParams();
  const { productName } = useBranding();
  const shareId = params.id as string;

  const [session, setSession] = useState<Session | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [selectedArtifact, setSelectedArtifact] = useState<Artifact | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function fetchSharedSession() {
      try {
        const response = await fetch(`/api/share?id=${shareId}`);
        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || 'Failed to load shared session');
        }

        setSession(data.session);
        setMessages(
          data.messages.map((m: Message) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            timestamp: new Date(m.created_at),
          }))
        );
        setArtifacts(data.artifacts || []);

        // Auto-select the most recent panel artifact if any exist (story blocks render under their reply)
        const panel = ((data.artifacts || []) as Artifact[]).filter((a) => a.type !== 'block');
        if (panel.length > 0) {
          setSelectedArtifact(panel[panel.length - 1]);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'An error occurred');
      } finally {
        setLoading(false);
      }
    }

    if (shareId) {
      fetchSharedSession();
    }
  }, [shareId]);


  if (loading) {
    return (
      <div className="min-h-dvh flex items-center justify-center">
        <p className="text-muted-foreground">Loading shared conversation...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-dvh flex items-center justify-center">
        <Card className="max-w-md">
          <CardContent className="pt-6 text-center">
            <h2 className="text-xl font-semibold mb-2">Couldn&apos;t load conversation</h2>
            <p className="text-muted-foreground">{error}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Story blocks render under their reply, as in the chat; the panel lists the rest.
  const panelArtifacts = artifacts.filter((a) => a.type !== 'block');
  const hasArtifacts = panelArtifacts.length > 0;

  return (
    <div className="min-h-dvh bg-background flex flex-col">
      {/* Header */}
      <header className="border-b flex-shrink-0">
        <div className="max-w-7xl mx-auto px-4 py-3">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="font-semibold">
                {session?.title || 'Shared Conversation'}
              </h1>
              <p className="text-sm text-muted-foreground">
                Shared from {productName}
              </p>
            </div>
            <span className="text-xs bg-muted px-2 py-1 rounded">
              Read-only
            </span>
          </div>
        </div>
      </header>

      {/* Main content */}
      {/* Stacks below md — a hard 50/50 split gives each pane 187px on a phone,
          which is narrower than a single chart axis label. */}
      <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
        {/* Messages panel */}
        <div className={cn(
          'flex flex-col min-w-0',
          hasArtifacts ? 'w-full md:w-1/2 border-b md:border-b-0 md:border-r' : 'w-full max-w-4xl mx-auto'
        )}>
          <ScrollArea className="flex-1">
            <div className="py-4">
              {messages.length === 0 ? (
                <p className="text-center text-muted-foreground py-8">
                  No messages in this conversation
                </p>
              ) : (
                messages.map((message, i) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    enableCollaboration
                    shareId={shareId}
                    inlineArtifacts={artifacts.filter((a) => a.type === 'block' && a.message_id === message.id)}
                    // Each answer's place in the conversation, as in the chat.
                    answerNumber={
                      message.role === 'assistant'
                        ? messages.slice(0, i + 1).filter((m) => m.role === 'assistant').length
                        : undefined
                    }
                  />
                ))
              )}
            </div>
          </ScrollArea>
        </div>

        {/* Artifacts panel */}
        {hasArtifacts && (
          <div className="w-full md:w-1/2 flex flex-col min-w-0">
            {/* Artifact tabs */}
            <div className="border-b flex-shrink-0 overflow-x-auto">
              <div className="flex gap-1 p-2">
                {panelArtifacts.map((artifact, index) => (
                  <button
                    key={artifact.id}
                    onClick={() => setSelectedArtifact(artifact)}
                    className={cn(
                      'flex flex-col items-start px-3 py-2 rounded-lg text-left transition-colors min-w-[140px]',
                      selectedArtifact?.id === artifact.id
                        ? 'bg-neutral-100 dark:bg-neutral-800'
                        : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/50'
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <ArtifactIcon type={artifact.type} />
                      <span className="text-sm font-medium truncate max-w-[100px]">
                        {artifact.title || getDefaultTitle(artifact.type, index)}
                      </span>
                    </div>
                    <span className="text-[10px] text-muted-foreground mt-1">
                      {formatTimestamp(artifact.created_at)}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Selected artifact view */}
            <div className="flex-1 overflow-auto">
              {selectedArtifact ? (
                <div>
                  <div className="p-4 space-y-4">
                    <div className="flex items-center justify-between">
                      <h3 className="font-semibold">
                        {selectedArtifact.title || getDefaultTitle(selectedArtifact.type, panelArtifacts.indexOf(selectedArtifact))}
                      </h3>
                      <span className="text-xs text-muted-foreground">
                        Generated {formatTimestamp(selectedArtifact.created_at)}
                      </span>
                    </div>

                    {selectedArtifact.type === 'chart' && (
                      <ChartView
                        config={selectedArtifact.data as ChartConfig}
                      />
                    )}
                    {selectedArtifact.type === 'table' && (
                      <TableView data={selectedArtifact.data as TableData} />
                    )}
                    {selectedArtifact.type === 'kpi' && (
                      <div className="min-h-40 rounded-lg border bg-card">
                        <KPICard config={selectedArtifact.data as KPIConfig} />
                      </div>
                    )}
                    {selectedArtifact.type === 'document' && (
                      <div className="prose dark:prose-invert max-w-none">
                        <pre className="whitespace-pre-wrap text-sm">
                          {JSON.stringify(selectedArtifact.data, null, 2)}
                        </pre>
                      </div>
                    )}
                    {/* Reaction Bar */}
                    <ReactionBar artifactId={selectedArtifact.id} shareId={shareId} />
                  </div>

                  {/* Comments Panel */}
                  <CommentsPanel artifactId={selectedArtifact.id} shareId={shareId} />
                </div>
              ) : (
                <p className="text-center text-muted-foreground py-8">
                  Select an artifact to view
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function getDefaultTitle(type: string, index: number): string {
  const num = index + 1;
  switch (type) {
    case 'chart':
      return `Chart ${num}`;
    case 'table':
      return `Table ${num}`;
    case 'kpi':
      return `KPI ${num}`;
    case 'document':
      return `Document ${num}`;
    default:
      return `Artifact ${num}`;
  }
}

function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;

  return formatDateTime(date);
}

function ArtifactIcon({ type }: { type: string }) {
  if (type === 'chart') {
    return (
      <svg className="h-4 w-4 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M3 3v18h18" />
        <path d="m19 9-5 5-4-4-3 3" />
      </svg>
    );
  }
  if (type === 'table') {
    return (
      <svg className="h-4 w-4 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 9h18" />
        <path d="M3 15h18" />
        <path d="M9 3v18" />
      </svg>
    );
  }
  return (
    <svg className="h-4 w-4 text-muted-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
      <path d="M10 9H8" />
    </svg>
  );
}
