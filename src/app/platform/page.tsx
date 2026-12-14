import { notFound } from 'next/navigation';
import { AppShell } from '@/components/layout/AppShell';
import { BackLink } from '@/components/layout/BackLink';
import { PlatformConsole } from '@/components/platform/PlatformConsole';
import { sessionPlatformAdmin } from '@/lib/platform/admins';
import { LIMIT_KEYS } from '@/lib/platform/limits';
import { listPlatformOrgs, PLATFORM_ORG_LIST_LIMIT } from '@/lib/platform/orgs';
import { settingsHref } from '../settings/tabs';

export const dynamic = 'force-dynamic';

// The platform console: every org, for platform admins only
// (PLATFORM_ADMIN_EMAILS). Anyone else gets the plain 404, so it isn't revealed.
export default async function PlatformPage() {
  if (!(await sessionPlatformAdmin())) notFound();
  const { orgs, truncated } = await listPlatformOrgs();

  return (
    <AppShell>
      <div className="scrollbar-stable flex-1 overflow-y-auto overflow-x-hidden">
        <div className="max-w-7xl mx-auto p-4 sm:p-6 space-y-6">
          <div className="space-y-1">
            <BackLink href={settingsHref('organization')}>Settings</BackLink>
            <h1 className="text-3xl font-bold">Platform</h1>
            <p className="text-sm text-muted-foreground">
              Every organization on this deployment. Suspending one, changing its limits and support access into it are recorded in
              its own audit log, where its owners see them.
            </p>
            {truncated && <p className="text-sm text-muted-foreground">Showing the newest {PLATFORM_ORG_LIST_LIMIT}.</p>}
          </div>
          <PlatformConsole orgs={orgs} limitKeys={LIMIT_KEYS} />
        </div>
      </div>
    </AppShell>
  );
}
