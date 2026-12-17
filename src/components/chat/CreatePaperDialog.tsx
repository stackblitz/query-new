'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

// "Create paper" on a chat: pick the questions that go in (all by
// default), say what to stress, and query drafts the paper from them in the
// paper's own chat, which opens to show it writing.

interface Turn {
  id: string;
  question: string;
  blocks: number;
}

const MAX_FOCUS = 500;

export function CreatePaperDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const router = useRouter();
  const [turns, setTurns] = useState<Turn[] | { error: string } | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/sessions/${sessionId}/paper`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok || !Array.isArray(data.turns)) return setTurns({ error: data.error || 'Could not read this conversation' });
        setTurns(data.turns);
        setPicked(new Set(data.turns.map((t: Turn) => t.id)));
      })
      .catch(() => live && setTurns({ error: 'Could not read this conversation' }));
    return () => {
      live = false;
    };
  }, [sessionId]);

  const list = Array.isArray(turns) ? turns : [];
  const all = list.length > 0 && picked.size === list.length;
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const create = async () => {
    setCreating(true);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/paper`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Every question: no list, so one asked since this opened goes in too.
        body: JSON.stringify({ ...(!all && { turns: list.filter((t) => picked.has(t.id)).map((t) => t.id) }), ...(focus.trim() && { focus: focus.trim() }) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.url !== 'string') {
        toast.error(data.error || 'Failed to create paper');
        setCreating(false);
        return;
      }
      const notes: string[] = [
        ...(data.snapshotOnly?.length ? [`${data.snapshotOnly.length === 1 ? 'A chart' : 'Some charts'} went in as a snapshot and can't be refreshed.`] : []),
        ...(Array.isArray(data.warnings) ? data.warnings.slice(0, 2) : []),
      ];
      toast.success(data.draftRunId ? 'Paper created: Query is drafting it' : 'Paper created', { description: notes.length ? notes.join(' ') : undefined });
      // Open on the paper's chat, where the draft is being written.
      // Stays busy while the page navigates: a second click would make a second paper.
      router.push(data.draftRunId ? `${data.url}?drafting=1` : data.url);
    } catch (err) {
      console.error('Failed to create paper:', err);
      toast.error('Failed to create paper');
      setCreating(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !creating && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Turn this conversation into a paper</DialogTitle>
          <DialogDescription>Query drafts a short paper from it: A summary, the main findings next to their charts, and the details in collapsible sections. The draft shows up as suggestions you can accept or change.</DialogDescription>
        </DialogHeader>

        {turns === null ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Reading the conversation…
          </p>
        ) : 'error' in turns ? (
          <p role="alert" className="text-sm text-destructive">
            {turns.error}
          </p>
        ) : (
          <>
            {list.length > 1 && (
              <fieldset className="min-w-0 space-y-2">
                <div className="flex items-center justify-between">
                  <legend className="text-sm font-medium">Questions to include</legend>
                  <button
                    type="button"
                    className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    onClick={() => setPicked(all ? new Set() : new Set(list.map((t) => t.id)))}
                  >
                    {all ? 'Clear all' : 'Select all'}
                  </button>
                </div>
                <ul className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-1">
                  {list.map((t, i) => (
                    <li key={t.id}>
                      <label className={cn('flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-sm hover:bg-accent', !picked.has(t.id) && 'text-muted-foreground')}>
                        <input type="checkbox" className="mt-0.5 shrink-0" checked={picked.has(t.id)} onChange={() => toggle(t.id)} aria-label={`Include question ${i + 1}`} />
                        <span className="line-clamp-2 min-w-0 flex-1">{t.question || '(no text)'}</span>
                        {t.blocks > 0 && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {t.blocks} chart{t.blocks === 1 ? '' : 's'}
                          </span>
                        )}
                      </label>
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">
                  {picked.size} of {list.length} questions
                </p>
              </fieldset>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="paper-focus">Anything to stress? (optional)</Label>
              <Input
                id="paper-focus"
                value={focus}
                maxLength={MAX_FOCUS}
                onChange={(e) => setFocus(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && picked.size > 0 && !creating) {
                    e.preventDefault();
                    void create();
                  }
                }}
                placeholder="e.g. the churn spike, for the exec team"
              />
            </div>
          </>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={creating}>
            Cancel
          </Button>
          <Button onClick={() => void create()} disabled={!Array.isArray(turns) || picked.size === 0 || creating}>
            {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {creating ? 'Creating…' : 'Draft paper'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
