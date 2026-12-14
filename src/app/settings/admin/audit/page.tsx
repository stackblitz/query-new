import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AuditLog } from '@/components/settings/AuditLog';
import { LiveSupportSessions } from '@/components/settings/LiveSupportSessions';
import { requireAdminPage } from '../access';

export const dynamic = 'force-dynamic';

// ?action= pre-applies the action filter: a support-access notification
// opens the org's support sessions.
export default async function AuditLogPage({ searchParams }: { searchParams: Promise<{ action?: string | string[] }> }) {
  const { role } = await requireAdminPage('/settings/admin/audit');
  const { action } = await searchParams;
  const initialAction = typeof action === 'string' ? action.slice(0, 100) : '';

  return (
    <Card>
      <CardHeader>
        <CardTitle>Audit log</CardTitle>
        <CardDescription>
          Privileged actions in this organization, newest first: who did what, to what. Secret values are never recorded, only their names.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Owners end live platform support sessions here; the API checks the role too. */}
        {role === 'owner' && <LiveSupportSessions />}
        {/* Keyed, so following another ?action= link from this page applies it. */}
        <AuditLog key={initialAction} initialAction={initialAction} />
      </CardContent>
    </Card>
  );
}
