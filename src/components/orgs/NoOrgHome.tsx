'use client';

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useSession } from 'next-auth/react';
import { Button } from '@/components/ui/button';
import { SignOutButton } from '@/components/auth/SignOutButton';
import { OrganizationsManager } from './OrganizationsManager';
import { reloadIntoOrg, ROLE_LABELS, type MyInvite, type MyOrgs } from './types';

/**
 * Every page for an account in no org, in place of the app: its
 * invitations to answer and "Create organization". It shows no org's data;
 * the server refuses this account any org anyway (src/lib/orgs/context.ts).
 */
export function NoOrgHome() {
  const { data: session } = useSession();
  const [invites, setInvites] = useState<MyInvite[]>([]);
  const [answering, setAnswering] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    fetch('/api/orgs')
      .then(async (res) => {
        const body = (await res.json()) as MyOrgs & { error?: string };
        if (!res.ok) throw new Error(body.error ?? 'Could not load invitations');
        if (current) setInvites(body.invites ?? []);
      })
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : 'Could not load invitations'));
    return () => {
      current = false;
    };
  }, []);

  const answer = async (invite: MyInvite, action: 'accept' | 'decline') => {
    setAnswering(invite.id);
    try {
      const res = await fetch(`/api/orgs/invites/${invite.id}/${action}`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `Could not ${action} the invitation`);
      if (action === 'accept') {
        // Their only org now, so the one they act in (src/lib/orgs/context.ts).
        reloadIntoOrg();
        return;
      }
      setInvites((current) => current.filter((i) => i.id !== invite.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Could not ${action} the invitation`);
    }
    setAnswering(null);
  };

  return (
    <main className="flex-1 overflow-y-auto">
      <div className="max-w-2xl mx-auto p-4 sm:p-6 space-y-6">
        <div className="space-y-1">
          <h1 className="text-3xl font-bold">Welcome</h1>
          <p className="text-sm text-muted-foreground">
            {session?.user?.email ? `You're signed in as ${session.user.email}. ` : ''}
            You aren&apos;t in an organization yet. Join one you were invited to, or create your own.
          </p>
        </div>

        {invites.length > 0 && (
          <section className="space-y-2" aria-label="Invitations">
            <h2 className="font-semibold">Invitations</h2>
            <div className="divide-y rounded-md border">
              {invites.map((invite) => (
                <div key={invite.id} role="group" aria-label={invite.orgName} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                  <p className="text-sm">
                    <span className="font-medium">{invite.orgName}</span>{' '}
                    <span className="text-xs text-muted-foreground">{ROLE_LABELS[invite.role]}</span>
                  </p>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      aria-label={`Accept invitation to ${invite.orgName}`}
                      disabled={answering !== null}
                      onClick={() => void answer(invite, 'accept')}
                    >
                      {answering === invite.id && <Loader2 className="h-4 w-4 animate-spin" />}
                      Accept
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`Decline invitation to ${invite.orgName}`}
                      disabled={answering !== null}
                      onClick={() => void answer(invite, 'decline')}
                    >
                      Decline
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <OrganizationsManager />

        <SignOutButton />
      </div>
    </main>
  );
}
