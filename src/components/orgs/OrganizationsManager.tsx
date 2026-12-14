'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { slugifyOrgName } from '@/lib/orgs/slug';
import { ROLE_LABELS, reloadIntoOrg, switchToOrg, type MyOrg, type MyOrgs } from './types';

/**
 * "Your organizations": the orgs the user is in, switching
 * between them, and creating one. The server enforces every rule
 * (src/lib/orgs/create.ts); the form only shows the default URL.
 */
export function OrganizationsManager() {
  const [data, setData] = useState<MyOrgs | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/orgs');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? 'Could not load organizations');
      setData(body);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load organizations');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // "New organization…" in the header links to #new; Next changes the hash
  // without remounting when already here.
  useEffect(() => {
    const focusNew = () => {
      if (window.location.hash === '#new') nameInput.current?.focus();
    };
    focusNew();
    window.addEventListener('hashchange', focusNew);
    return () => window.removeEventListener('hashchange', focusNew);
  }, [loading]);

  const choose = async (org: MyOrg) => {
    setSwitching(org.id);
    try {
      await switchToOrg(org.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not switch organization');
      setSwitching(null);
    }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const res = await fetch('/api/orgs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(slug.trim() ? { name, slug: slug.trim() } : { name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? 'Could not create organization');
      // The server made it the active org; reload so nothing shows the previous one.
      reloadIntoOrg();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create organization');
      setCreating(false);
    }
  };

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading organizations…</p>;
  }

  return (
    <div className="space-y-6">
      {/* An account in no org has nothing to list. */}
      {(data?.orgs.length ?? 0) > 0 && (
      <div className="divide-y rounded-md border">
        {data!.orgs.map((org) => (
          <div key={org.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-medium">
                <span className="truncate">{org.name}</span>
                {org.active && <Badge variant="secondary">Current</Badge>}
              </p>
              <p className="text-xs text-muted-foreground">
                {org.slug}
                {org.role && ` · ${ROLE_LABELS[org.role]}`}
              </p>
            </div>
            {!org.active && data?.canSwitch && (
              <Button
                variant="outline"
                size="sm"
                aria-label={`Switch to ${org.name}`}
                disabled={switching !== null}
                onClick={() => void choose(org)}
              >
                {switching === org.id && <Loader2 className="h-4 w-4 animate-spin" />}
                Switch
              </Button>
            )}
          </div>
        ))}
      </div>
      )}

      {data && !data.canSwitch ? (
        // Impersonating: the target's orgs aren't the admin's to change.
        <p className="text-sm text-muted-foreground">Switching and creating organizations aren&apos;t available while impersonating.</p>
      ) : (
      <form id="new" onSubmit={create} className="space-y-3 rounded-md border p-4">
        <h2 className="font-semibold">Create organization</h2>
        <p className="text-xs text-muted-foreground">
          You become its owner and switch to it. It starts empty: connect its warehouse and set up sign-in in
          Settings → Admin.
        </p>
        <div className="space-y-1">
          <Label htmlFor="org-name">Name</Label>
          <Input
            id="org-name"
            ref={nameInput}
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="org-slug">URL (optional)</Label>
          <Input
            id="org-slug"
            value={slug}
            placeholder={slugifyOrgName(name) || 'my-team'}
            maxLength={63}
            onChange={(e) => setSlug(e.target.value)}
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button type="submit" size="sm" disabled={creating || !name.trim()}>
          {creating && <Loader2 className="h-4 w-4 animate-spin" />}
          Create organization
        </Button>
      </form>
      )}
    </div>
  );
}
