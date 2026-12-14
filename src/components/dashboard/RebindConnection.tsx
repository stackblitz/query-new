'use client';

import { useState } from 'react';
import { Link2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Label as FieldLabel } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import type { DashboardWidget } from '@/types';

interface ConnectionChoice {
  id: string;
  label: string;
  type: string;
  default: boolean;
}

interface RebindConnectionProps {
  widget: Pick<DashboardWidget, 'id' | 'dashboard_id' | 'title'>;
  /** The SQL's engine, as the unbound id names it, when it does. */
  unboundType?: string;
  /** After the widget is rebound, so the dashboard rereads and refreshes it. */
  onRebound: (widgetId: string) => void;
}

/**
 * Picks one of the org's enabled connections for an unbound widget. The choices and the check are the
 * server's (GET / PUT .../connection), so this offers only what the PUT accepts.
 */
export function RebindConnection({ widget, unboundType, onRebound }: RebindConnectionProps) {
  const [open, setOpen] = useState(false);
  const [choices, setChoices] = useState<ConnectionChoice[] | null>(null);
  const [picked, setPicked] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const url = `/api/dashboards/${widget.dashboard_id}/widgets/${widget.id}/connection`;

  const load = async () => {
    setChoices(null);
    setPicked('');
    setError(null);
    try {
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Could not list connections (${res.status})`);
      setChoices(data.connections as ConnectionChoice[]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not list connections');
      setChoices([]);
    }
  };

  const rebind = async () => {
    if (!picked) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connection_id: picked }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? `Could not rebind (${res.status})`);
      setOpen(false);
      onRebound(widget.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rebind');
    } finally {
      setSaving(false);
    }
  };

  const selectId = `rebind-${widget.id}`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void load();
      }}
    >
      <DialogTrigger asChild>
        {/* no-capture: like the Unbound badge, kept out of the thumbnail and image export, which viewers see. */}
        <Button
          variant="ghost"
          size="icon"
          className="no-capture h-8 w-8 md:h-6 md:w-6"
          title="Rebind to a connection"
          aria-label="Rebind to a connection"
        >
          <Link2 className="h-3 w-3" />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rebind &quot;{widget.title ?? 'Untitled'}&quot;</DialogTitle>
          <DialogDescription>
            Pick one of this org&apos;s enabled connections to run this widget&apos;s SQL on. The dashboard refreshes once
            it is rebound.
            {unboundType && <> The SQL was written for {unboundType}: on a connection of another type it may not run.</>}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <FieldLabel htmlFor={selectId}>Connection</FieldLabel>
          <NativeSelect
            id={selectId}
            value={picked}
            onChange={(e) => setPicked(e.target.value)}
            disabled={!choices || choices.length === 0 || saving}
          >
            <option value="" disabled>
              {!choices ? 'Loading connections…' : choices.length === 0 ? 'No enabled connections' : 'Pick a connection'}
            </option>
            {choices?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} ({c.type}{c.default ? ', default' : ''})
              </option>
            ))}
          </NativeSelect>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={rebind} disabled={!picked || saving}>
            {saving ? 'Rebinding…' : 'Rebind'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
