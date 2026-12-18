import Link from 'next/link';
import { AppShell } from '@/components/layout/AppShell';
import { GuidedSetup, type SetupExtra } from '@/components/setup/GuidedSetup';
import { Button } from '@/components/ui/button';
import { isLocalOnly } from '@/lib/app-url';
import { getRequestAppUrl } from '@/lib/request-url';
import { getRequestBranding } from '@/lib/org-config/request-branding';
import { requireAdminPage } from '../settings/admin/access';
import { settingsHref } from '../settings/tabs';

export const dynamic = 'force-dynamic';

/**
 * The guided setup: one admin-only flow from an empty install to a first good
 * answer, each step the settings form that already does it. ?step= opens a
 * step (the landing page's Finish setup list links each one); without it the
 * flow resumes at the first step still open. The optional extras link to the
 * settings pages that do them: inviting teammates, and the MCP server for
 * Claude and other AI apps. An install opened at an address only its own
 * computer can reach (the desktop app, or a server at localhost) says it is
 * for one person instead of offering invitations nobody could use.
 */
export default async function GetStartedPage({ searchParams }: { searchParams: Promise<{ step?: string }> }) {
  await requireAdminPage('/get-started');
  const { step } = await searchParams;
  const {
    branding: { productName },
  } = await getRequestBranding();

  const extras: SetupExtra[] = [
    // The address this request came on, for display only: what the admin sees is about where they opened it.
    isLocalOnly(await getRequestAppUrl())
      ? {
          id: 'solo',
          title: 'This install is for one person',
          why: `It runs on this computer only, so nobody else can sign in or open a link it makes. Invitations, sharing and comments need ${productName} on a server your team can reach.`,
          content: <p className="text-sm text-muted-foreground">To work with teammates, ask whoever looks after your team&apos;s tools to self-host it. Everyone then uses it from a browser.</p>,
        }
      : {
          id: 'invite',
          title: 'Invite your teammates',
          why: 'Conversations, dashboards and papers can be shared with everyone on the team.',
          content: (
            <Button variant="outline" asChild>
              <Link href="/settings/admin/users">Invite a teammate</Link>
            </Button>
          ),
        },
    {
      id: 'mcp',
      title: 'Connect Claude and other AI apps',
      why: `Ask ${productName} from Claude and other apps that speak MCP, without leaving your conversation.`,
      content: (
        <Button variant="outline" asChild>
          <Link href={settingsHref('integrations')}>Open the connection settings</Link>
        </Button>
      ),
    },
  ];

  return (
    <AppShell>
      <div className="scrollbar-stable flex-1 overflow-y-auto overflow-x-hidden">
        <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
          <div className="space-y-1">
            <h1 className="text-3xl font-bold">Get started</h1>
            <p className="text-sm text-muted-foreground">
              Everything {productName} needs for good answers, one question at a time. Steps that are already done are skipped.
            </p>
          </div>
          <GuidedSetup requestedStep={step ?? null} extras={extras} />
        </div>
      </div>
    </AppShell>
  );
}
