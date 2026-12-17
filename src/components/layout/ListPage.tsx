'use client';

import { AppShell } from '@/components/layout/AppShell';
import { Skeleton } from '@/components/ui/skeleton';

/** The list pages' headings, shared by each page and its loading state so the two never differ. */
export const LIST_PAGES = {
  papers: { title: 'Papers', description: 'Docs you write together, with Query and your real data' },
  dashboards: { title: 'Dashboards', description: 'Create a custom dashboard to monitor company metrics' },
  apps: { title: 'Apps', description: 'Create custom apps to share data and insights with others' },
} as const;

export type ListPage = keyof typeof LIST_PAGES;

/** A list page's frame: the scroller and the centred column every list page sits in. */
export function ListPageFrame({ children }: { children: React.ReactNode }) {
  return (
    <AppShell>
      <div className="scrollbar-stable flex-1 overflow-y-auto">
        <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">{children}</div>
      </div>
    </AppShell>
  );
}

export function ListPageHeader({ page }: { page: ListPage }) {
  const { title, description } = LIST_PAGES[page];
  return (
    <div>
      <h1 className="text-3xl font-bold">{title}</h1>
      <p className="mt-1 text-muted-foreground">{description}</p>
    </div>
  );
}

/**
 * A list page while its route loads: the real heading, in place, over a
 * placeholder tab row and card grid. Without it a navigation between list
 * pages showed the root `loading.tsx`, a chat skeleton laid out on a centred
 * column, for a moment before the page.
 */
export function ListPageSkeleton({ page }: { page: ListPage }) {
  return (
    <ListPageFrame>
      <ListPageHeader page={page} />
      <div className="space-y-8" aria-hidden>
        <div className="flex items-center justify-between gap-4">
          <Skeleton className="h-11 w-60 rounded-field md:h-9" />
          <Skeleton className="h-9 w-72 max-w-[45%] rounded-field" />
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-32 rounded-xl" />
          ))}
        </div>
      </div>
    </ListPageFrame>
  );
}
