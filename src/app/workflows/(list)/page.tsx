'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AppWindow, Compass, Plus } from 'lucide-react';
import { ListPageFrame, ListPageHeader, ListPageSkeleton } from '@/components/layout/ListPage';
import { AppCard } from '@/components/apps/AppCard';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { TabsToolbarLabel, TabsToolbarRow, tabsToolbarSearchClassName } from '@/components/layout/TabsToolbar';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { WorkflowSummary } from '@/types';
import { orgVisibleApps } from '@/lib/workflow-app/org-apps';

const VALID_TABS = ['mine', 'shared', 'explore'] as const;
type Tab = (typeof VALID_TABS)[number];

interface Lists {
  own: WorkflowSummary[];
  /** Others' apps the user bookmarked into My Apps. */
  bookmarked: WorkflowSummary[];
  shared: WorkflowSummary[];
  explore: WorkflowSummary[];
}

const byUpdated = (a: WorkflowSummary, b: WorkflowSummary) => b.updated_at.localeCompare(a.updated_at);

/** My Apps: the user's own and the ones they bookmarked, newest first, as the other lists. */
function myApps(lists: Lists): WorkflowSummary[] {
  const own = new Set(lists.own.map((w) => w.id));
  return [...lists.own, ...lists.bookmarked.filter((w) => !own.has(w.id))].sort(byUpdated);
}

/** The Apps list — deliberately the same page shape as /dashboard. */
export default function AppsPage() {
  return (
    <Suspense fallback={<ListPageSkeleton page="apps" />}>
      <AppsList />
    </Suspense>
  );
}

function AppsList() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const tabParam = searchParams.get('tab');
  const activeTab: Tab = VALID_TABS.includes(tabParam as Tab) ? (tabParam as Tab) : 'mine';

  const [lists, setLists] = useState<Lists>({ own: [], bookmarked: [], shared: [], explore: [] });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/workflows');
      const data = await res.json();
      // Explore is every org-visible app, the user's own and shared ones
      // included, as the Dashboards Explore tab lists the user's own.
      setLists({ own: data.own ?? [], bookmarked: data.bookmarked ?? [], shared: data.shared ?? [], explore: orgVisibleApps(data) });
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function onTabChange(value: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (value === 'mine') params.delete('tab');
    else params.set('tab', value);
    const qs = params.toString();
    router.replace(`/workflows${qs ? `?${qs}` : ''}`, { scroll: false });
  }

  const handleDelete = useCallback(async (id: string) => {
    await fetch(`/api/workflows/${id}`, { method: 'DELETE' });
    setLists((prev) => ({ ...prev, own: prev.own.filter((w) => w.id !== id), explore: prev.explore.filter((w) => w.id !== id) }));
  }, []);

  // A bookmark from any tab shows in every list at once: added to or dropped
  // from My Apps, and the toggle's state the same on each card.
  const handleBookmarkChange = useCallback((id: string, isBookmarked: boolean) => {
    setLists((prev) => {
      const mark = (w: WorkflowSummary) => (w.id === id ? { ...w, is_bookmarked: isBookmarked } : w);
      const app = [...prev.shared, ...prev.explore, ...prev.bookmarked].find((w) => w.id === id);
      const rest = prev.bookmarked.filter((w) => w.id !== id);
      return {
        own: prev.own,
        bookmarked: isBookmarked && app ? [{ ...app, is_bookmarked: true }, ...rest] : rest,
        shared: prev.shared.map(mark),
        explore: prev.explore.map(mark),
      };
    });
  }, []);

  const filtered = useMemo((): Record<Tab, WorkflowSummary[]> => {
    const q = search.trim().toLowerCase();
    const match = (w: WorkflowSummary) => !q || `${w.name} ${w.description ?? ''}`.toLowerCase().includes(q);
    return { mine: myApps(lists).filter(match), shared: lists.shared.filter(match), explore: lists.explore.filter(match) };
  }, [lists, search]);

  return (
    <ListPageFrame>
      <ListPageHeader page="apps" />

      <Tabs value={activeTab} onValueChange={onTabChange} className="w-full">
        <TabsToolbarRow
          tabs={
            <TabsList>
              <TabsTrigger value="mine">My Apps</TabsTrigger>
              <TabsTrigger value="shared">Shared with me</TabsTrigger>
              <TabsTrigger value="explore">Explore</TabsTrigger>
            </TabsList>
          }
        >
          <SearchInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search..."
            aria-label="Search apps"
            className={tabsToolbarSearchClassName()}
          />
          <Button asChild size="field">
            <Link href="/double-agent">
              <Plus className="h-4 w-4" />
              <TabsToolbarLabel short="New">New App</TabsToolbarLabel>
            </Link>
          </Button>
        </TabsToolbarRow>

        {VALID_TABS.map((tab) => (
          <TabsContent key={tab} value={tab} className="mt-8">
            <AppGrid
              apps={filtered[tab]}
              loading={loading}
              filtering={!!search.trim()}
              variant={tab === 'mine' ? 'mine' : tab === 'shared' ? 'shared' : 'public'}
              onDelete={tab === 'mine' ? handleDelete : undefined}
              onBookmarkChange={handleBookmarkChange}
              onClearSearch={() => setSearch('')}
              onBrowseExplore={() => onTabChange('explore')}
            />
          </TabsContent>
        ))}
      </Tabs>
    </ListPageFrame>
  );
}

function AppGrid({
  apps,
  loading,
  filtering,
  variant,
  onDelete,
  onBookmarkChange,
  onClearSearch,
  onBrowseExplore,
}: {
  apps: WorkflowSummary[];
  loading: boolean;
  filtering: boolean;
  variant: 'mine' | 'shared' | 'public';
  onDelete?: (id: string) => void;
  onBookmarkChange: (id: string, bookmarked: boolean) => void;
  onClearSearch: () => void;
  onBrowseExplore: () => void;
}) {
  if (loading) return <div className="text-sm text-muted-foreground">Loading...</div>;

  if (apps.length === 0 && filtering) {
    return (
      <div className="space-y-2 py-16 text-center">
        <p className="text-muted-foreground">No apps match your search.</p>
        <Button variant="ghost" size="sm" onClick={onClearSearch}>
          Clear search
        </Button>
      </div>
    );
  }

  if (apps.length === 0) {
    const copy = {
      mine: {
        title: 'No apps yet',
        body: 'Bookmark apps from Explore to keep them here, or describe one and the builder will make it, live.',
      },
      shared: { title: 'Nothing shared with you yet', body: 'Apps teammates share with you appear here.' },
      public: { title: 'No public apps yet', body: 'Apps people make public appear here.' },
    }[variant];
    return (
      <div className="space-y-4 py-16 text-center">
        <AppWindow className="mx-auto h-12 w-12 text-muted-foreground/40" />
        <p className="text-muted-foreground">{copy.title}</p>
        <p className="text-sm text-muted-foreground/60">{copy.body}</p>
        {variant === 'mine' && (
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" onClick={onBrowseExplore}>
              <Compass className="h-4 w-4" />
              Browse Explore
            </Button>
            <Button asChild>
              <Link href="/double-agent">
                <Plus className="h-4 w-4" />
                Create App
              </Link>
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
      {apps.map((app) => (
        <AppCard key={app.id} app={app} variant={variant} onDelete={onDelete} onBookmarkChange={onBookmarkChange} />
      ))}
    </div>
  );
}
