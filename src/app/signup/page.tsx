import { notFound, redirect } from 'next/navigation';
import { AuthBrand } from '@/components/auth/AuthBrand';
import { AuthForm } from '@/components/auth/AuthForm';
import { getAuthSettings } from '@/lib/auth/config';
import { SIGN_IN_ORG_ID } from '@/lib/auth/sign-in-org';
import { getEnabledProviders } from '@/lib/auth/providers';
import { signUpProviders } from '@/lib/auth/sign-up';
import { isMultiTenant, isSignUpOpen } from '@/lib/orgs/platform';

export const dynamic = 'force-dynamic';

interface SignUpPageProps {
  searchParams: Promise<{ error?: string }>;
}

/**
 * "Create an account": multi-tenant with sign-up open only
 * (isSignUpOpen). The methods that can prove an address (signUpProviders);
 * signing in with them creates the account. Closed, multi-tenant, it sends
 * old links to sign-in.
 */
export default async function SignUpPage({ searchParams }: SignUpPageProps) {
  if (!isMultiTenant()) notFound();
  if (!isSignUpOpen()) redirect('/login');
  const { error } = await searchParams;
  const settings = await getAuthSettings(SIGN_IN_ORG_ID);
  const providers = signUpProviders(settings.providers);
  if (providers.length === 0) notFound();

  return (
    <div className="flex flex-1 min-h-0 overflow-y-auto bg-background p-4">
      <div className="m-auto w-full max-w-md">
        <AuthBrand />
        <AuthForm error={error} providers={getEnabledProviders(providers)} allowedEmailDomains={[]} signUp={{ mode: 'sign-up' }} />
      </div>
    </div>
  );
}
