import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { AuthBrand } from '@/components/auth/AuthBrand';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { db } from '@/lib/db';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { organizations } from '@/lib/db/schema';
import { canManageTokens } from '@/lib/mcp-server/access';
import { parseAuthorizeRequest } from '@/lib/mcp-server/oauth/authorize-request';
import { oauthUrls } from '@/lib/mcp-server/oauth/config';
import { getBranding } from '@/lib/org-config/get-branding';
import { resolveOrgId } from '@/lib/orgs/context';
import { isMultiTenant } from '@/lib/orgs/platform';
import { getTrustedRequestAppUrl } from '@/lib/request-url';

export const dynamic = 'force-dynamic';

/** The request's parameters the approval form passes on; the POST validates them again. */
const FORWARDED = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope'] as const;

interface AuthorizePageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function Shell({ title, description, children }: { title: string; description?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex flex-1 min-h-0 overflow-y-auto bg-background p-4">
      <div className="m-auto w-full max-w-md">
        <AuthBrand />
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{title}</CardTitle>
            {description && <CardDescription>{description}</CardDescription>}
          </CardHeader>
          {children && <CardContent className="space-y-4">{children}</CardContent>}
        </Card>
      </div>
    </div>
  );
}

/**
 * OAuth consent for the MCP server: an MCP client such as Claude
 * sends the user here to approve acting as them. Signed out, the proxy sends
 * them to /login first and back here after (?returnTo).
 */
export default async function AuthorizePage({ searchParams }: AuthorizePageProps) {
  const params = await searchParams;
  // A repeated parameter is malformed (RFC 6749 §3.1): read it as absent.
  const get = (name: string) => {
    const value = params[name];
    return typeof value === 'string' ? value : null;
  };

  const urls = oauthUrls(await getTrustedRequestAppUrl());
  // Errors are shown, never redirected to the client (see parseAuthorizeRequest).
  const parsed = parseAuthorizeRequest(get, urls.resource);
  if (!parsed.ok) return <Shell title="This connection can't be completed" description={parsed.show} />;
  const { client, redirectUri } = parsed.request;

  const user = await getAuthenticatedUser();
  if (!user) {
    const query = new URLSearchParams(FORWARDED.flatMap((name) => (get(name) === null ? [] : [[name, get(name)!]])));
    redirect(`/login?returnTo=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
  }

  if (isActingAsSomeoneElse(user)) {
    return <Shell title="Stop acting as another user first" description="Apps can only be connected to your own account." />;
  }
  const orgId = await resolveOrgId(user);
  const { productName } = await getBranding(orgId);
  if (!(await canManageTokens(user.email, orgId))) {
    return <Shell title={`Connecting apps to ${productName} isn't enabled for your account yet`} />;
  }

  const redirectHost = new URL(redirectUri).host;
  // Multi-tenant, say which org the grant will act in (it is pinned below).
  const [org] = isMultiTenant()
    ? await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId)).limit(1)
    : [];
  return (
    <Shell
      title={`Connect ${client.name} to ${productName}?`}
      description={
        <>
          It will act as <span className="font-medium text-foreground">{user.email}</span>
          {org && (
            <>
              {' '}in <span className="font-medium text-foreground">{org.name}</span>
            </>
          )}
          .
        </>
      }
    >
      <ul className="list-disc space-y-1.5 pl-4 text-sm text-muted-foreground">
        <li>Ask questions about your company data, using your connections, memory and history.</li>
        <li>Read your papers and create or edit them, with your access.</li>
      </ul>
      <p className="text-sm text-muted-foreground">
        You&apos;ll be sent back to <span className="font-medium text-foreground">{redirectHost}</span>. Only approve if
        you just added {productName} there. You can disconnect it any time in Settings → Connect to {productName}.
      </p>
      <form method="post" action="/api/oauth/authorize" className="flex gap-2">
        {FORWARDED.map((name) => {
          const value = get(name);
          return value === null ? null : <input key={name} type="hidden" name={name} value={value} />;
        })}
        <input type="hidden" name="org_id" value={orgId} />
        <Button type="submit" name="decision" value="approve" className="flex-1">
          Approve
        </Button>
        <Button type="submit" name="decision" value="deny" variant="outline" className="flex-1">
          Cancel
        </Button>
      </form>
    </Shell>
  );
}
