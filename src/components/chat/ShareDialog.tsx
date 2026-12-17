'use client';

import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';

interface SlackChannel {
  id: string;
  name: string;
}

interface ShareDialogProps {
  sessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ShareDialog({ sessionId, open, onOpenChange }: ShareDialogProps) {
  const [channels, setChannels] = useState<SlackChannel[]>([]);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedChannel, setSelectedChannel] = useState<SlackChannel | null>(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLoadingChannels(true);
    fetch('/api/slack/channels')
      .then((r) => r.json())
      .then((data) => setChannels(data.channels ?? []))
      .catch(() => toast.error('Failed to load Slack channels'))
      .finally(() => setLoadingChannels(false));
  }, [open]);

  const reset = () => {
    setSearch('');
    setSelectedChannel(null);
    setNote('');
  };

  const handleCopyLink = async () => {
    const url = window.location.href;
    await navigator.clipboard.writeText(url);

    fetch('/api/share-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        type: 'share',
        destination: 'clipboard',
      }),
    }).catch(() => {});

    toast.success('Link copied to clipboard');
    reset();
    onOpenChange(false);
  };

  const handleShareToSlack = async () => {
    if (!selectedChannel) return;
    setSending(true);
    try {
      const res = await fetch('/api/share-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          type: 'share',
          destination: 'slack',
          slackChannelId: selectedChannel.id,
          slackChannelName: selectedChannel.name,
          note: note || undefined,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || 'Failed to share');
      }

      toast.success(`Shared to #${selectedChannel.name}`);
      reset();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to share');
    } finally {
      setSending(false);
    }
  };

  const filtered = channels.filter((c) =>
    c.name.toLowerCase().includes(search.toLowerCase()),
  );

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share conversation</DialogTitle>
          <DialogDescription>
            Copy the link or share this conversation to a Slack channel.
          </DialogDescription>
        </DialogHeader>

        <button
          onClick={handleCopyLink}
          className="flex items-center gap-3 w-full rounded-field border border-input px-4 py-3 text-left hover:bg-muted transition-colors"
        >
          <CopyIcon className="h-4 w-4 text-muted-foreground shrink-0" />
          <div>
            <div className="text-sm font-medium">Copy link</div>
          </div>
        </button>

        <div className="border-t" />

        <div className="space-y-3">
          <div className="text-sm font-medium">Share to Slack</div>
          <SearchInput
            type="text"
            placeholder="Search channels..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="max-h-40 overflow-y-auto rounded-field border border-input">
            {loadingChannels ? (
              <div className="px-3 py-4 text-center text-sm text-muted-foreground">Loading channels...</div>
            ) : filtered.length === 0 ? (
              <div className="px-3 py-4 text-center text-sm text-muted-foreground">No channels found</div>
            ) : (
              filtered.map((ch) => (
                <button
                  key={ch.id}
                  onClick={() => setSelectedChannel(ch)}
                  className={`w-full px-3 py-2 text-left text-sm hover:bg-muted transition-colors ${
                    selectedChannel?.id === ch.id ? 'bg-muted font-medium' : ''
                  }`}
                >
                  #{ch.name}
                </button>
              ))
            )}
          </div>

          {selectedChannel && (
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Add a note (optional)"
              maxLength={2000}
              rows={2}
              className="resize-none"
            />
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => { reset(); onOpenChange(false); }} disabled={sending}>
            Cancel
          </Button>
          <Button size="sm" onClick={handleShareToSlack} disabled={!selectedChannel || sending}>
            {sending ? 'Sharing...' : selectedChannel ? `Share to #${selectedChannel.name}` : 'Select a channel'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CopyIcon({ className }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}
