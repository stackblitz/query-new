'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Download, LayoutDashboard, Loader2, Plus } from 'lucide-react';
import { Dashboard } from '@/types';
import { DashboardCard } from './DashboardCard';
import { LabelFilter } from '@/components/labels/LabelFilter';
import { useBranding } from '@/hooks/useBranding';
import { TabToolbar, TabsToolbarLabel, tabsToolbarIconButtonClassName, tabsToolbarSearchClassName } from '@/components/layout/TabsToolbar';

export function MyDashboardsTab() {
  const [dashboards, setDashboards] = useState<Dashboard[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [labelFilter, setLabelFilter] = useState<string[]>([]);
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const router = useRouter();
  const { productName } = useBranding();

  const load = useCallback(async (search: string, labelIds: string[]) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('search', search.trim());
      if (labelIds.length) params.set('labels', labelIds.join(','));
      const qs = params.toString();
      const res = await fetch(`/api/dashboards${qs ? `?${qs}` : ''}`);
      const data = await res.json();
      setDashboards(Array.isArray(data) ? data : []);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  // Label changes apply immediately; typing is debounced.
  useEffect(() => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);

    if (searchQuery.trim()) {
      searchTimeoutRef.current = setTimeout(() => load(searchQuery, labelFilter), 300);
    } else {
      load('', labelFilter);
    }

    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, [searchQuery, labelFilter, load]);

  const handleCreate = async () => {
    setCreating(true);
    try {
      const res = await fetch('/api/dashboards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Untitled Dashboard' }),
      });
      const data = await res.json();
      router.push(`/dashboard/${data.id}`);
    } catch {
      setCreating(false);
    }
  };

  const handleDelete = useCallback(async (id: string) => {
    await fetch(`/api/dashboards/${id}`, { method: 'DELETE' });
    setDashboards((prev) => prev.filter((d) => d.id !== id));
  }, []);

  // Import a dashboard manifest exported from another query.new instance.
  // Warnings (frozen inline data, endpoints the target lacks) are surfaced
  // rather than swallowed — a widget that silently stops resolving reads as a
  // data bug, not a transfer artefact.
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importNote, setImportNote] = useState<string | null>(null);

  const handleImport = async (file: File) => {
    setImporting(true);
    setImportNote(null);
    try {
      const res = await fetch('/api/dashboards/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: await file.text(),
      });
      const data = await res.json();
      if (!res.ok) {
        setImportNote(data.error ?? `Import failed (${res.status})`);
        return;
      }
      if (data.warnings?.length) {
        setImportNote(
          `Imported "${data.title}" with ${data.warnings.length} note(s): ` +
            data.warnings.map((w: { widget: string; detail: string }) => `${w.widget} — ${w.detail}`).join('; '),
        );
        await load(searchQuery, labelFilter);
        return;
      }
      router.push(`/dashboard/${data.id}`);
    } catch (err) {
      setImportNote(`Import failed: ${(err as Error).message}`);
    } finally {
      setImporting(false);
    }
  };

  const filtering = searchQuery.trim().length > 0 || labelFilter.length > 0;

  return (
    <div className="space-y-4">
      <TabToolbar>
        <SearchInput
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search..."
          aria-label="Search your dashboards or labels"
          className={tabsToolbarSearchClassName()}
        />
        <LabelFilter value={labelFilter} onChange={setLabelFilter} usage="dashboard" />
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) handleImport(f);
          }}
        />
        <Button
          onClick={() => fileRef.current?.click()}
          disabled={importing}
          size="field"
          variant="outline"
          className={tabsToolbarIconButtonClassName}
          title={`Import a dashboard exported from another ${productName} instance`}
        >
          {/* A spinner in place of the glyph: icon-only, the label can't say it's busy. */}
          {importing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          <TabsToolbarLabel>{importing ? 'Importing...' : 'Import'}</TabsToolbarLabel>
        </Button>
        <Button onClick={handleCreate} disabled={creating} size="field">
          {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
          <TabsToolbarLabel short="New">{creating ? 'Creating...' : 'New Dashboard'}</TabsToolbarLabel>
        </Button>
      </TabToolbar>

      {importNote && (
        <div className="rounded border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {importNote}
        </div>
      )}

      {loading ? (
        <div className="text-muted-foreground text-sm">Loading...</div>
      ) : dashboards.length === 0 && filtering ? (
        <div className="text-center py-16 space-y-2">
          <p className="text-muted-foreground">No dashboards match your filters.</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearchQuery('');
              setLabelFilter([]);
            }}
          >
            Clear filters
          </Button>
        </div>
      ) : dashboards.length === 0 ? (
        <div className="text-center py-16 space-y-4">
          <LayoutDashboard className="h-12 w-12 mx-auto text-muted-foreground/40" />
          <p className="text-muted-foreground">No dashboards yet</p>
          <p className="text-sm text-muted-foreground/60">
            Describe the data you want to see and your agent will build a dashboard for you.
          </p>
          <Button onClick={handleCreate} disabled={creating}>
            <Plus className="h-4 w-4" />
            Create dashboard
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {dashboards.map((d) => (
            <DashboardCard
              key={d.id}
              dashboard={{
                id: d.id,
                title: d.title,
                description: d.description,
                thumbnail: d.thumbnail,
                updated_at: d.updated_at,
                bookmark_count: d.bookmark_count,
                certified_by: d.certified_by,
                certified_at: d.certified_at,
                labels: d.labels,
              }}
              variant="mine"
              onDelete={handleDelete}
            />
          ))}
        </div>
      )}
    </div>
  );
}
