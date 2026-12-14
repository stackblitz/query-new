'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';

/**
 * Bookmarking someone else's app into My Apps, for its card and its
 * header alike. Flips at once and flips back if the request fails. Adding one
 * says where it went, the step that was missing: the app is kept, but nothing
 * said My Apps is where to find it.
 */
export function useAppBookmark(
  appId: string,
  initial: boolean,
  onChange?: (id: string, bookmarked: boolean) => void,
) {
  const router = useRouter();
  const [bookmarked, setBookmarked] = useState(initial);
  const [busy, setBusy] = useState(false);

  // A reload of the list, or the same app's toggle elsewhere on the page, can
  // change it under us: taken during render, not in an effect.
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) {
    setPrevInitial(initial);
    setBookmarked(initial);
  }

  const toggle = useCallback(async () => {
    if (busy) return;
    const next = !bookmarked;
    setBusy(true);
    setBookmarked(next);
    try {
      const res = await fetch(`/api/workflows/${appId}/bookmark`, { method: next ? 'POST' : 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onChange?.(appId, next);
      if (next) {
        toast.success("Bookmarked. It's in My Apps.", {
          action: { label: 'View', onClick: () => router.push('/workflows') },
        });
      }
    } catch {
      setBookmarked(!next);
      toast.error(next ? "Couldn't bookmark this app" : "Couldn't remove the bookmark");
    } finally {
      setBusy(false);
    }
  }, [appId, bookmarked, busy, onChange, router]);

  return { bookmarked, busy, toggle };
}
