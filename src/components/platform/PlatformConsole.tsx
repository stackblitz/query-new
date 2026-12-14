'use client';

import { Fragment, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { PlatformOrg } from '@/lib/platform/orgs';
import { announceImpersonation } from '@/lib/admin-status';
import { clearOrgScopedStorage } from '@/components/orgs/types';
import { formatQueryBytes, formatQuerySeconds } from '@/lib/warehouse/usage-format';

/**
 * The platform console's org list: status, members, usage, and per
 * org a suspend / reactivate action, its limit overrides and support
 * access as one of its members. The server checks every rule; this
 * only shows what it answers.
 */
export function PlatformConsole({ orgs, limitKeys }: { orgs: PlatformOrg[]; limitKeys: readonly string[] }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<PlatformOrg | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ orgId: string; view: LimitsView } | null>(null);
  const [loadingLimits, setLoadingLimits] = useState<string | null>(null);
  const [supporting, setSupporting] = useState<PlatformOrg | null>(null);

  const toggleLimits = async (org: PlatformOrg) => {
    if (editing?.orgId === org.id) {
      setEditing(null);
      return;
    }
    setLoadingLimits(org.id);
    try {
      setEditing({ orgId: org.id, view: await fetchLimits(org.id) });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load the limits');
    } finally {
      setLoadingLimits(null);
    }
  };

  const limitsSaved = async (orgId: string) => {
    router.refresh();
    try {
      setEditing({ orgId, view: await fetchLimits(orgId) });
    } catch {
      setEditing(null);
    }
  };

  const changeStatus = async () => {
    if (!confirming) return;
    const status = confirming.status === 'active' ? 'suspended' : 'active';
    setBusy(true);
    try {
      const res = await fetch(`/api/platform/orgs/${confirming.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reason.trim() ? { status, reason: reason.trim() } : { status }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? 'Could not change the status');
      toast.success(`${confirming.name} ${status === 'suspended' ? 'suspended' : 'reactivated'}`);
      setConfirming(null);
      setReason('');
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not change the status');
    } finally {
      setBusy(false);
    }
  };

  if (orgs.length === 0) return <p className="text-sm text-muted-foreground">No organizations.</p>;

  return (
    <>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">Organization</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium text-right">Members</th>
              <th className="px-3 py-2 font-medium">Created</th>
              <th className="px-3 py-2 font-medium text-right">Runs 24h / 30d</th>
              <th className="px-3 py-2 font-medium text-right">LLM tokens 24h / 30d</th>
              <th className="px-3 py-2 font-medium text-right">Warehouse queries 24h / 30d</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y">
            {orgs.map((org) => (
              <Fragment key={org.id}>
                <tr>
                  <td className="px-3 py-2">
                    <p className="font-medium">{org.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {org.slug}
                      {org.deployment && ' · deployment org'}
                    </p>
                  </td>
                  <td className="px-3 py-2">
                    {org.status === 'deleted' ? (
                      <>
                        <Badge variant="outline">Deleted</Badge>
                        {/* Restored only through restoreOrg (POST .../restore), never by reactivating. */}
                        <p className="mt-1 whitespace-nowrap text-xs text-muted-foreground">
                          {org.deletedAt?.slice(0, 10)} · purge {org.purgeAfter?.slice(0, 10)}
                        </p>
                      </>
                    ) : (
                      <Badge variant={org.status === 'active' ? 'secondary' : 'destructive'}>{org.status === 'active' ? 'Active' : 'Suspended'}</Badge>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(org.members)}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{org.createdAt.slice(0, 10)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{pair(org.usage.last24h.runs, org.usage.last30d.runs)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{pair(org.usage.last24h.llmTokens, org.usage.last30d.llmTokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {pair(org.usage.last24h.warehouseQueries, org.usage.last30d.warehouseQueries)}
                    {org.warehouseConnections.length > 0 && (
                      // Per connection over 30 days; bytes only from engines that report them.
                      <ul aria-label={`Warehouse usage by connection in ${org.name}`} title="Last 30 days: queries · query time · bytes processed" className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                        {org.warehouseConnections.map((c) => (
                          <li key={c.connectionId} className="whitespace-nowrap">
                            {c.connectionId}: {fmt(c.queries)} · {formatQuerySeconds(c.durationMs)}
                            {c.bytesProcessed !== null && ` · ${formatQueryBytes(c.bytesProcessed)}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        aria-expanded={editing?.orgId === org.id}
                        disabled={loadingLimits !== null}
                        onClick={() => void toggleLimits(org)}
                      >
                        {loadingLimits === org.id && <Loader2 className="h-4 w-4 animate-spin" />}
                        Limits{Object.keys(org.overrides).length > 0 && ` (${Object.keys(org.overrides).length})`}
                      </Button>
                      {!org.deployment && org.status === 'active' && (
                        <Button variant="outline" size="sm" aria-label={`Support access to ${org.name}`} onClick={() => setSupporting(org)}>
                          Support access
                        </Button>
                      )}
                      {!org.deployment && org.status !== 'deleted' && (
                        <Button
                          variant={org.status === 'active' ? 'destructive' : 'outline'}
                          size="sm"
                          aria-label={`${org.status === 'active' ? 'Suspend' : 'Reactivate'} ${org.name}`}
                          onClick={() => {
                            setReason('');
                            setConfirming(org);
                          }}
                        >
                          {org.status === 'active' ? 'Suspend' : 'Reactivate'}
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
                {editing?.orgId === org.id && (
                  <tr>
                    <td colSpan={8} className="bg-muted/30 px-3 py-3">
                      <LimitsEditor
                        key={JSON.stringify(editing.view.overrides)}
                        org={org}
                        limitKeys={limitKeys}
                        view={editing.view}
                        onSaved={() => void limitsSaved(org.id)}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      <AlertDialog open={!!confirming} onOpenChange={(open) => !open && !busy && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming?.status === 'active' ? `Suspend ${confirming?.name}?` : `Reactivate ${confirming?.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming?.status === 'active'
                ? 'Its members can no longer act in it: sign-ins move to their other organizations, and its API tokens, Slack replies, share links and scheduled queries stop. Runs already going finish.'
                : 'Its members, tokens, links and scheduled queries work again.'}{' '}
              Recorded in its audit log.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-1">
            <Label htmlFor="status-reason">Reason (optional, shown in its audit log)</Label>
            <Input id="status-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button variant={confirming?.status === 'active' ? 'destructive' : 'default'} disabled={busy} onClick={() => void changeStatus()}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {confirming?.status === 'active' ? 'Suspend' : 'Reactivate'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {supporting && <SupportAccessDialog key={supporting.id} org={supporting} onClose={() => setSupporting(null)} />}
    </>
  );
}

interface SupportMember {
  email: string;
  role: string;
  disabled?: boolean;
}

/**
 * Starts support access: acting as a chosen member of the org, for
 * a reason its owners are shown, until it is ended or expires. Then the app
 * opens as that member.
 */
function SupportAccessDialog({ org, onClose }: { org: PlatformOrg; onClose: () => void }) {
  const [members, setMembers] = useState<SupportMember[] | null>(null);
  const [maxMinutes, setMaxMinutes] = useState(60);
  const [email, setEmail] = useState('');
  const [reason, setReason] = useState('');
  const [minutes, setMinutes] = useState('60');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/platform/orgs/${org.id}/support-session`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error ?? 'Could not load the members');
        if (cancelled) return;
        setMembers(body.members);
        setMaxMinutes(body.maxMinutes);
        setMinutes(String(body.maxMinutes));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the members');
      });
    return () => {
      cancelled = true;
    };
  }, [org.id]);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/platform/orgs/${org.id}/support-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, reason: reason.trim(), minutes: Number(minutes) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? 'Could not start support access');
      // A full load: every request from here on runs as the member, in other
      // tabs too, which show it once told.
      clearOrgScopedStorage();
      announceImpersonation('start');
      window.location.href = '/';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start support access');
      setBusy(false);
    }
  };

  const minutesValid = /^\d+$/.test(minutes) && Number(minutes) >= 1 && Number(minutes) <= maxMinutes;

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Support access to {org.name}</AlertDialogTitle>
          <AlertDialogDescription>
            You act as the member you pick, in {org.name}, until you end it or it expires. Its owners are notified, and the start, the end and
            every change you make are recorded in its audit log with the reason.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="support-member">Act as</Label>
            <select
              id="support-member"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
              value={email}
              disabled={!members}
              onChange={(e) => setEmail(e.target.value)}
            >
              <option value="">{members ? 'Choose a member' : 'Loading…'}</option>
              {members?.map((m) => (
                // A disabled account can't be acted as: the POST answers 404.
                <option key={m.email} value={m.email} disabled={m.disabled}>
                  {m.email} ({m.role}{m.disabled ? ', disabled' : ''})
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="support-reason">Reason (required, shown to its owners)</Label>
            <Input id="support-reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="support-minutes">Minutes (at most {maxMinutes})</Label>
            <Input id="support-minutes" inputMode="numeric" className="w-24" value={minutes} onChange={(e) => setMinutes(e.target.value)} />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button disabled={busy || !email || !reason.trim() || !minutesValid} onClick={() => void start()}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Start support access
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

interface LimitsView {
  own: Record<string, number>;
  overrides: Record<string, number>;
  effective: Record<string, number | null>;
}

async function fetchLimits(orgId: string): Promise<LimitsView> {
  const res = await fetch(`/api/platform/orgs/${orgId}/limits`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? 'Could not load the limits');
  return body;
}

/** One org's overrides, next to its own setting and what applies. Blank = no override. */
function LimitsEditor({ org, limitKeys, view, onSaved }: { org: PlatformOrg; limitKeys: readonly string[]; view: LimitsView; onSaved: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(limitKeys.map((key) => [key, view.overrides[key] === undefined ? '' : String(view.overrides[key])])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const limits: Record<string, number> = {};
      for (const key of limitKeys) {
        const raw = values[key]?.trim();
        if (raw) limits[key] = Number(raw);
      }
      const res = await fetch(`/api/platform/orgs/${org.id}/limits`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limits }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? 'Could not save the limits');
      toast.success(`Limits saved for ${org.name}`);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the limits');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        The lower of the organization&apos;s own setting and the override applies. For any organization but the deployment&apos;s, an override
        also replaces the default as the most it may set, so it can raise a limit. Blank = no override.
      </p>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {limitKeys.map((key) => (
          <div key={key} className="space-y-1">
            <Label htmlFor={`limit-${org.id}-${key}`}>{key}</Label>
            <Input
              id={`limit-${org.id}-${key}`}
              inputMode="numeric"
              value={values[key] ?? ''}
              onChange={(e) => setValues({ ...values, [key]: e.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              Org setting: {view.own[key] === undefined ? 'unset' : fmt(view.own[key])} · applies:{' '}
              {view.effective[key] === undefined ? '—' : view.effective[key] === null ? 'no limit' : fmt(view.effective[key])}
            </p>
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button size="sm" disabled={saving} onClick={() => void save()}>
        {saving && <Loader2 className="h-4 w-4 animate-spin" />}
        Save limits
      </Button>
    </div>
  );
}

const fmt = (n: number) => n.toLocaleString('en-US');
const pair = (day: number, month: number) => `${fmt(day)} / ${fmt(month)}`;
