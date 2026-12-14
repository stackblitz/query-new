// GET /api/orgs (src/app/api/orgs/route.ts).

import { FONT_CSS_STORAGE_KEY, FONT_SELECTION_STORAGE_KEY } from '@/lib/fonts/css';
import type { MyInvite } from '@/lib/roles/my-invite';

export type { MyInvite };

export type OrgRole = 'owner' | 'admin' | 'member';

export interface MyOrg {
  id: string;
  slug: string;
  name: string;
  role: OrgRole | null;
  active: boolean;
}

export interface MyOrgs {
  orgs: MyOrg[];
  /** Null for an account in no org yet. */
  activeOrgId: string | null;
  canSwitch: boolean;
  invites: MyInvite[];
}

export const ROLE_LABELS: Record<OrgRole, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };

// InputArea's queued follow-up; it must not outlive the org it was typed in.
const QUEUED_PROMPT_KEY = 'queued-prompt';

// Per-org state cached in this browser: the uploaded-font stylesheet the boot
// script replays before hydration, and the font selection that names org fonts.
const ORG_SCOPED_STORAGE_KEYS = [QUEUED_PROMPT_KEY, FONT_CSS_STORAGE_KEY, FONT_SELECTION_STORAGE_KEY];

/** Drops cached org state before an org or principal change, even if storage is unavailable. */
export function clearOrgScopedStorage(): void {
  for (const key of ORG_SCOPED_STORAGE_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Blocked or unavailable storage: nothing to clear, still navigate.
    }
  }
}

/** Reloads at '/' so no client cache still shows the previous org's data. */
export function reloadIntoOrg(): void {
  clearOrgScopedStorage();
  window.location.assign('/');
}

/**
 * Makes `orgId` the org the user acts in, then reloads via
 * `reloadIntoOrg`. Throws the server's refusal.
 */
export async function switchToOrg(orgId: string): Promise<void> {
  const res = await fetch('/api/orgs/active', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Could not switch organization');
  reloadIntoOrg();
}
