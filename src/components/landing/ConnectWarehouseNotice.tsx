'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Database } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';

interface WarehouseStatus {
  configured: boolean;
  canSetUp: boolean;
}

/**
 * "Connect a database" on the landing page while no database is
 * configured (GET /api/warehouse/status): admins get a link to the setup page,
 * everyone else is told to ask one. Renders nothing once one is configured,
 * while loading, or if the status can't be read.
 */
export function ConnectWarehouseNotice() {
  const [status, setStatus] = useState<WarehouseStatus | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/warehouse/status', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: WarehouseStatus | null) => {
        if (data) setStatus(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  if (!status || status.configured) return null;

  return (
    <div className="mb-6 w-full px-4">
      <div role="status" className="mx-auto flex w-full max-w-2xl items-start gap-3 rounded-lg border p-4">
        <Database className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">Connect a database</p>
          <p className="text-sm text-muted-foreground">
            {status.canSetUp
              ? 'Upload a spreadsheet or connect a database to ask questions about your data.'
              : 'No database is connected yet, so questions about your data can’t be answered. Ask an admin to connect one in Settings.'}
          </p>
        </div>
        {status.canSetUp && (
          <Button asChild size="sm" className="shrink-0">
            <Link href={DATABASES_SETTINGS_PATH}>Connect a database</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
