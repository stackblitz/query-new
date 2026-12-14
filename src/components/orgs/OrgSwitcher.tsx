'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Check, ChevronsUpDown, Loader2, Plus, Settings, Settings2 } from 'lucide-react';
import { toast } from 'sonner';
import { settingsHref } from '@/app/settings/tabs';
import { Button } from '@/components/ui/button';
import { SidebarNavButton } from '@/components/layout/SidebarNavItem';
import { useBranding } from '@/hooks/useBranding';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { OrgMark } from './OrgMark';
import { ROLE_LABELS, switchToOrg, type MyInvite, type MyOrg, type MyOrgs } from './types';

// One request per page load, not per navigation: the list only changes on a
// switch or a create, and both reload the page, or on answering an
// invitation, which reads it again.
let orgsRequest: Promise<MyOrgs | null> | null = null;

function loadOrgs(): Promise<MyOrgs | null> {
  orgsRequest ??= fetch('/api/orgs')
    .then((res) => (res.ok ? (res.json() as Promise<MyOrgs>) : null))
    // No switcher; the header works without it.
    .catch(() => null);
  return orgsRequest;
}

/** Tests only: forget the cached list. */
export function resetOrgSwitcherCache(): void {
  orgsRequest = null;
}

async function switchOrToast(orgId: string): Promise<void> {
  try {
    await switchToOrg(orgId);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : 'Could not switch organization');
  }
}

/**
 * The header's org switcher. Renders nothing unless the server says
 * the user may switch: multi-tenant and not impersonating. Lists the user's
 * open invitations to other orgs too, to accept or decline without signing out.
 *
 * `sidebar`: the history panel's footer: full width, the org's mark in place
 * of the building glyph, and the app's Settings in the menu, since the footer
 * has no row of its own for it. `collapsed` (the icon rail) shows the mark
 * only. `fallback` renders until the server says the user may switch: while
 * the list loads, and for good when they may not (or it can't be read), so
 * the footer's Settings row is server-rendered and swaps in place. `onNavigate` runs when one of its links
 * is followed (the mobile overlay closes on it).
 */
export function OrgSwitcher({
  variant = 'header',
  collapsed = false,
  fallback = null,
  onNavigate,
}: {
  variant?: 'header' | 'sidebar';
  collapsed?: boolean;
  fallback?: React.ReactNode;
  onNavigate?: () => void;
} = {}) {
  const [data, setData] = useState<MyOrgs | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [answering, setAnswering] = useState<string | null>(null);
  const branding = useBranding();

  useEffect(() => {
    let cancelled = false;
    void loadOrgs().then((body) => {
      if (!cancelled) setData(body);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!data?.canSwitch) return fallback;
  const inSidebar = variant === 'sidebar';
  const rail = inSidebar && collapsed;
  const active = data.orgs.find((org) => org.active);
  const invites = data.invites ?? [];

  const choose = async (org: MyOrg) => {
    if (org.active) return;
    setSwitching(org.id);
    try {
      await switchToOrg(org.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not switch organization');
      setSwitching(null);
    }
  };

  const answer = async (invite: MyInvite, action: 'accept' | 'decline') => {
    setAnswering(invite.id);
    try {
      const res = await fetch(`/api/orgs/invites/${invite.id}/${action}`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? 'Could not answer the invitation');
      if (action === 'accept') {
        // Switching is the user's call: offered here, and the org is now in the list.
        toast.success(`Joined ${invite.orgName}`, {
          action: { label: 'Switch', onClick: () => void switchOrToast(invite.orgId) },
        });
      } else {
        toast.success(`Declined ${invite.orgName}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not answer the invitation');
    } finally {
      // Either way the server's list is now the truth (a refused add may have expired or closed).
      resetOrgSwitcherCache();
      const next = await loadOrgs();
      if (next) setData(next);
      setAnswering(null);
    }
  };

  const label = `Organization: ${active?.name ?? 'none'}${
    invites.length > 0 ? `, ${invites.length} invitation${invites.length === 1 ? '' : 's'}` : ''
  }`;

  // The org's branding is the active org's (the root layout resolves it for
  // the org the user acts in), so an admin's logo is this org's mark, as it is
  // the brand row's; the rail's 36px button takes a narrower one.
  const mark = switching ? (
    <Loader2 aria-hidden className="size-4 animate-spin" />
  ) : (
    <OrgMark name={active?.name} logoUrl={branding.logoUrl} className={rail ? 'max-w-7' : undefined} />
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {inSidebar ? (
          <SidebarNavButton
            icon={mark}
            label={active?.name ?? 'Organization'}
            collapsed={rail}
            aria-label={label}
            // The 20px mark centred on the menu's glyph column (10px + 10px)
            // and the name on its label column, as in the brand row.
            className={rail ? undefined : 'gap-2 px-2.5'}
          >
            {!rail && <ChevronsUpDown aria-hidden className="ml-auto text-muted-foreground" />}
            {invites.length > 0 && <span aria-hidden className="absolute right-1.5 top-1.5 size-2 rounded-full bg-primary" />}
          </SidebarNavButton>
        ) : (
          <Button variant="ghost" size="sm" className="relative max-w-48 gap-1.5" aria-label={label}>
            {mark}
            <span className="truncate">{active?.name ?? 'Organization'}</span>
            <ChevronsUpDown className="h-3.5 w-3.5 text-muted-foreground" />
            {invites.length > 0 && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />}
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={inSidebar ? (rail ? 'end' : 'start') : 'end'}
        side={inSidebar ? (rail ? 'right' : 'top') : 'bottom'}
        sideOffset={rail ? 8 : undefined}
        className="w-64"
      >
        <DropdownMenuLabel className="text-xs text-muted-foreground">Organizations</DropdownMenuLabel>
        {data.orgs.map((org) => {
          const item = (
            <DropdownMenuItem
              key={org.id}
              disabled={switching !== null}
              onSelect={() => void choose(org)}
              className={cn(org.active && 'min-w-0 flex-1')}
            >
              <Check className={`h-4 w-4 ${org.active ? '' : 'invisible'}`} aria-hidden />
              {/* The role reads with the name, not as a column at the edge. */}
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="truncate">
                  {org.name}
                  {org.active && <span className="sr-only"> (current)</span>}
                </span>
                {org.role && <span className="shrink-0 text-xs text-muted-foreground">{ROLE_LABELS[org.role]}</span>}
              </span>
            </DropdownMenuItem>
          );
          if (!org.active) return item;
          // The org's own settings sit on its row; Settings below is the app's.
          return (
            <div key={org.id} className="flex items-stretch gap-0.5">
              {item}
              <DropdownMenuItem asChild className="shrink-0 px-2">
                <Link href={settingsHref('organization')} onClick={onNavigate} aria-label={`${org.name} settings`} title={`${org.name} settings`}>
                  <Settings className="h-4 w-4" />
                </Link>
              </DropdownMenuItem>
            </div>
          );
        })}
        {invites.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs text-muted-foreground">Invitations</DropdownMenuLabel>
            {invites.map((invite) => (
              <div key={invite.id} role="group" aria-label={invite.orgName} className="flex items-center gap-1 px-2 py-1">
                {answering === invite.id && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-label="Answering" />}
                <span className="flex-1 truncate text-sm">
                  {invite.orgName} <span className="text-xs text-muted-foreground">{ROLE_LABELS[invite.role]}</span>
                </span>
                <DropdownMenuItem
                  className="text-xs"
                  disabled={answering !== null || switching !== null}
                  aria-label={`Accept invitation to ${invite.orgName}`}
                  onSelect={() => void answer(invite, 'accept')}
                >
                  Accept
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-xs text-muted-foreground"
                  disabled={answering !== null || switching !== null}
                  aria-label={`Decline invitation to ${invite.orgName}`}
                  onSelect={() => void answer(invite, 'decline')}
                >
                  Decline
                </DropdownMenuItem>
              </div>
            ))}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings/organizations#new" onClick={onNavigate}>
            <Plus className="h-4 w-4" />
            New organization…
          </Link>
        </DropdownMenuItem>
        {/* The header keeps its own Settings button beside the switcher. */}
        {inSidebar && (
          <DropdownMenuItem asChild>
            <Link href="/settings" onClick={onNavigate}>
              <Settings2 className="h-4 w-4" />
              Settings
            </Link>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

