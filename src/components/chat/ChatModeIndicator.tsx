'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { MessageSquare, ArrowRightLeft } from 'lucide-react';
import { writePendingPrompt, buildHashFragment, cleanupPendingPrompt } from '@/lib/pending-prompt';
import { toast } from 'sonner';

interface ChatModeIndicatorProps {
  sessionId: string | null;
  firstUserMessage?: string;
  onStopGeneration?: () => void;
  /** The conversation's Sources picks (useChat); none = every connection. */
  connectionIds?: string[];
}

export function ChatModeIndicator({ sessionId, firstUserMessage, onStopGeneration, connectionIds }: ChatModeIndicatorProps) {
  const router = useRouter();
  const [isRouted, setIsRouted] = useState(false);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!sessionId) {
      setIsRouted(false);
      return;
    }
    try {
      const flag = sessionStorage.getItem(`query-new-routed-${sessionId}`);
      setIsRouted(flag === 'chat');
    } catch {
      // ignore
    }
  }, [sessionId]);

  if (!isRouted) return null;

  const handleSwitchToDashboard = async () => {
    if (!firstUserMessage || switching) return;

    const confirmed = confirm('Start a new dashboard with this prompt? The current chat will remain in your history.');
    if (!confirmed) return;

    setSwitching(true);

    const nonce = writePendingPrompt({
      prompt: firstUserMessage,
      mode: 'dashboard',
      // The dashboard's chat is its own useChat: without them its run would use every database.
      ...(connectionIds && connectionIds.length > 0 ? { connectionIds } : {}),
    });
    if (!nonce) {
      toast.error('Could not switch — try again');
      setSwitching(false);
      return;
    }

    onStopGeneration?.();

    try {
      const res = await fetch('/api/dashboards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Untitled Dashboard' }),
      });
      if (!res.ok) throw new Error('Dashboard creation failed');
      const dashboard = await res.json();
      router.push(`/dashboard/${dashboard.id}${buildHashFragment(nonce)}`);
    } catch {
      cleanupPendingPrompt(nonce);
      toast.error('Could not create dashboard');
      setSwitching(false);
    }
  };

  return (
    <div className="flex items-center gap-2 px-4 py-1.5 border-b flex-shrink-0">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <MessageSquare className="h-3 w-3" />
        <span>Chat Mode</span>
      </div>
      {firstUserMessage && (
        <button
          onClick={handleSwitchToDashboard}
          disabled={switching}
          className="flex items-center gap-1 text-xs text-primary-text hover:underline disabled:opacity-50"
        >
          <ArrowRightLeft className="h-3 w-3" />
          Switch to Dashboard
        </button>
      )}
    </div>
  );
}
