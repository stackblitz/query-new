'use client';

import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { clearOrgScopedStorage } from '@/components/orgs/types';
import { EXIT_FAILED_NOTICE, announceImpersonation, exitImpersonation, stashExitWarning, unrecordedExitWarning } from '@/lib/admin-status';
import { reachesRole } from '@/lib/roles/reach';

type Role = 'owner' | 'admin' | 'member';

interface User {
  id: string;
  email: string;
  role?: Role;
  disabledAt?: string | null;
}

export function AdminUserSwitcher() {
  const [users, setUsers] = useState<User[]>([]);
  // The admin's own role: only an owner can impersonate an owner.
  const [viewerRole, setViewerRole] = useState<Role | null>(null);
  // Why the server refused the last Switch, e.g. a role that changed since the list loaded.
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [impersonating, setImpersonating] = useState<string | null>(null);
  // Set by an Exit whose request failed; cleared when Exit is tried again.
  const [exitFailed, setExitFailed] = useState(false);

  useEffect(() => {
    async function load() {
      try {
        const [usersRes, statusRes] = await Promise.all([
          fetch('/api/admin/users'),
          fetch('/api/admin/status'),
        ]);
        if (usersRes.ok) {
          const data = await usersRes.json();
          setUsers(data.users);
          setViewerRole(data.viewer?.role ?? null);
        }
        if (statusRes.ok) {
          const data = await statusRes.json();
          setImpersonating(data.impersonating);
        }
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  async function handleSwitch(email: string) {
    setSwitching(true);
    setSwitchError(null);
    const res = await fetch('/api/admin/impersonate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (res.ok) {
      // The new cookie is the whole browser's: other tabs show the new target.
      clearOrgScopedStorage();
      announceImpersonation('start');
      window.location.assign('/');
    } else {
      const data = await res.json().catch(() => null);
      setSwitchError(typeof data?.error === 'string' ? data.error : `Couldn't switch to ${email}`);
    }
    setSwitching(false);
  }

  async function handleExit() {
    setSwitching(true);
    setExitFailed(false);
    const outcome = await exitImpersonation();
    if (!outcome.ok) {
      // The cookie may still be set: keep the controls usable for a retry.
      setExitFailed(true);
      setSwitching(false);
    } else {
      clearOrgScopedStorage();
      // AdminBanner shows the warning after the reload.
      if (outcome.unrecordedUntil && impersonating) stashExitWarning(unrecordedExitWarning(impersonating, outcome.unrecordedUntil));
      window.location.reload();
    }
  }

  const filtered = users.filter((u) =>
    u.email.toLowerCase().includes(search.toLowerCase())
  );

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading users...</p>;
  }

  return (
    <div className="space-y-4">
      {impersonating && (
        <div className="flex items-center justify-between p-3 bg-amber-500/10 border border-amber-500/30 rounded-md">
          <span className="text-sm">
            Currently viewing as <strong>{impersonating}</strong>
          </span>
          {exitFailed && (
            <span role="alert" className="ml-auto mr-2 text-sm text-red-600">
              {EXIT_FAILED_NOTICE}
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={handleExit}
            disabled={switching}
          >
            Exit
          </Button>
        </div>
      )}

      {switchError && (
        <p role="alert" className="text-sm text-red-600">
          {switchError}
        </p>
      )}

      <Input
        placeholder="Search users by email..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <div className="max-h-64 overflow-y-auto border rounded-md divide-y">
        {filtered.length === 0 ? (
          <p className="p-3 text-sm text-muted-foreground">No users found</p>
        ) : (
          filtered.map((user) => {
            // Unknown roles (an older server) are left to the POST to refuse.
            const outranks = Boolean(viewerRole && user.role && !reachesRole(viewerRole, user.role));
            return (
              <div
                key={user.id}
                className="flex items-center justify-between px-3 py-2"
              >
                <span className="text-sm">{user.email}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => handleSwitch(user.email)}
                  // A disabled account can't be impersonated: the POST answers 404.
                  // Nor can a role above the admin's own: it answers 403.
                  disabled={switching || user.email === impersonating || Boolean(user.disabledAt) || outranks}
                  title={outranks ? 'Only an owner can impersonate an owner' : undefined}
                >
                  {user.email === impersonating ? 'Active' : user.disabledAt ? 'Disabled' : outranks ? 'Owner' : 'Switch'}
                </Button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
