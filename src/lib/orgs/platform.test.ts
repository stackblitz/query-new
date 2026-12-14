import { afterEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { hostPolicyForOrg, isMultiTenant, isSignUpOpen, usesDeploymentSettings } from './platform';

describe('usesDeploymentSettings', () => {
  it("is the deployment's own org only", () => {
    expect(usesDeploymentSettings(SINGLE_ORG_ID)).toBe(true);
    expect(usesDeploymentSettings('00000000-0000-0000-0000-0000000000b2')).toBe(false);
    expect(usesDeploymentSettings('')).toBe(false);
  });
});

describe('isMultiTenant', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is on only for MULTI_TENANT === 'true', read per call", () => {
    vi.stubEnv('MULTI_TENANT', '');
    expect(isMultiTenant()).toBe(false);
    vi.stubEnv('MULTI_TENANT', '1');
    expect(isMultiTenant()).toBe(false);
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(isMultiTenant()).toBe(true);
  });
});

describe('isSignUpOpen', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is on only multi-tenant with SIGN_UP === 'open', read per call", () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    for (const value of ['', 'true', 'OPEN', 'closed']) {
      vi.stubEnv('SIGN_UP', value);
      expect(isSignUpOpen()).toBe(false);
    }
    vi.stubEnv('SIGN_UP', 'open');
    expect(isSignUpOpen()).toBe(true);
    vi.stubEnv('MULTI_TENANT', '');
    expect(isSignUpOpen()).toBe(false);
  });
});

describe('hostPolicyForOrg', () => {
  const TENANT = '00000000-0000-0000-0000-0000000000b2';

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows private networks for every org in a single-tenant install', () => {
    vi.stubEnv('MULTI_TENANT', '');
    expect(hostPolicyForOrg(SINGLE_ORG_ID)).toEqual({ allowPrivate: true });
    expect(hostPolicyForOrg(TENANT)).toEqual({ allowPrivate: true });
  });

  it("allows them multi-tenant only for the deployment's own org, read per call", () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(hostPolicyForOrg(SINGLE_ORG_ID)).toEqual({ allowPrivate: true });
    expect(hostPolicyForOrg(TENANT)).toEqual({ allowPrivate: false });
  });
});
