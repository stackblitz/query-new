import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Startup order: role seeds are judged against the sign-in domains, which the
 * pack bootstrap may be about to store, so roles must wait for it to settle;
 * the setup link waits for both, as either may give the install its owner.
 * The demo orgs go next: their owners are judged against the same domains.
 * The one-time widget unbind goes last: the pack or a demo org may add a
 * connection widgets already name.
 */

const order: string[] = [];
let releasePack!: () => void;
let packFails = false;
const bootstrapOrgConfigPack = vi.fn(
  () =>
    new Promise<string>((resolve, reject) => {
      releasePack = () => {
        order.push('pack');
        if (packFails) reject(new Error('missing pack'));
        else resolve('seeded');
      };
    }),
);
let rolesFail = false;
const bootstrapRoles = vi.fn(async () => {
  order.push('roles');
  if (rolesFail) throw new Error('db down');
  return 'seeded';
});
const announceSetupLink = vi.fn(async () => {
  order.push('setup');
});
let demoFails = false;
const bootstrapDemoOrgs = vi.fn(async (): Promise<'disabled' | 'busy' | unknown[]> => {
  order.push('demo');
  if (demoFails) throw new Error('bad DEMO_ORG_PACKS');
  return 'disabled';
});

vi.mock('./lib/org-config/pack', () => ({ getDeclaredPackConfig: () => undefined }));
vi.mock('./lib/org-config/bootstrap', () => ({ bootstrapOrgConfigPack }));
vi.mock('./lib/roles/bootstrap', () => ({ bootstrapRoles }));
vi.mock('./lib/auth/setup', () => ({ announceSetupLink }));
vi.mock('./lib/orgs/demo-orgs', () => ({ bootstrapDemoOrgs }));
vi.mock('./lib/scheduler/scheduler', () => ({ startScheduler: vi.fn() }));
// Never settles: the start must not wait for it.
const checkAppDatabaseAtStartup = vi.fn(() => new Promise<never>(() => {}));
vi.mock('./lib/db/startup-check', () => ({ checkAppDatabaseAtStartup }));
vi.mock('./lib/db/schema-version', () => ({ checkSchemaVersionAtStartup: vi.fn(async () => {}) }));
let pinFails = false;
const pinUnsetSavedSqlOffSnowflakeDefaults = vi.fn(async () => {
  if (pinFails) throw new Error('db down');
  return { status: 'already-done' };
});
vi.mock('./lib/warehouse/pin-off-snowflake-defaults', () => ({ pinUnsetSavedSqlOffSnowflakeDefaults }));
let unbindFails = false;
const unbindForeignWidgetConnections = vi.fn(async () => {
  order.push('unbind');
  if (unbindFails) throw new Error('UPDATE "app"."dashboard_widgets" SET ... params: SELECT secret_sql', { cause: { code: '57P01' } });
  return { status: 'already-done' };
});
vi.mock('./lib/dashboards/unbind-foreign-connections', () => ({ unbindForeignWidgetConnections }));

const { register } = await import('./instrumentation');

beforeEach(() => {
  order.length = 0;
  packFails = false;
  rolesFail = false;
  demoFails = false;
  pinFails = false;
  unbindFails = false;
  bootstrapRoles.mockClear();
  pinUnsetSavedSqlOffSnowflakeDefaults.mockClear();
  unbindForeignWidgetConnections.mockClear();
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('DATABASE_URL', 'postgres://u:p@localhost:5432/querynew');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('register', () => {
  it('fails the start on an unknown QN_MODE, before any bootstrap', async () => {
    vi.stubEnv('QN_MODE', 'dekstop');
    bootstrapOrgConfigPack.mockClear();
    try {
      await expect(register()).rejects.toThrow('QN_MODE="dekstop" is not a runtime mode');
      expect(bootstrapOrgConfigPack).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv('QN_MODE', undefined);
    }
  });

  it('fails the start when no app database is configured, before any bootstrap', async () => {
    vi.stubEnv('DATABASE_URL', undefined);
    vi.stubEnv('DATABASE_HOST', undefined);
    bootstrapOrgConfigPack.mockClear();
    await expect(register()).rejects.toThrow('No app database configured');
    expect(bootstrapOrgConfigPack).not.toHaveBeenCalled();
  });

  it('fails the start in production on a placeholder AUTH_SECRET, before any bootstrap', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_SECRET', 'your-auth-secret');
    bootstrapOrgConfigPack.mockClear();
    await expect(register()).rejects.toThrow('AUTH_SECRET is a placeholder');
    expect(bootstrapOrgConfigPack).not.toHaveBeenCalled();
  });

  it('checks the app database at start without waiting for it, in server mode only', async () => {
    checkAppDatabaseAtStartup.mockClear();
    await register();
    expect(checkAppDatabaseAtStartup).toHaveBeenCalledOnce();
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));

    checkAppDatabaseAtStartup.mockClear();
    vi.stubEnv('QN_MODE', 'desktop');
    try {
      order.length = 0;
      await register();
      releasePack();
      await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
      expect(checkAppDatabaseAtStartup).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv('QN_MODE', undefined);
    }
  });

  it('bootstraps roles only after the pack bootstrap has settled, and the demo orgs last', async () => {
    await register();
    await Promise.resolve();
    expect(bootstrapRoles).not.toHaveBeenCalled();
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
  });

  it('still offers the setup link when role bootstrap fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rolesFail = true;
    await register();
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
    expect(console.error).toHaveBeenCalledWith('[roles] Bootstrap failed:', expect.any(Error));
  });

  it('still bootstraps roles when the pack bootstrap fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    packFails = true;
    await register();
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
    expect(console.error).toHaveBeenCalledWith('[org-config] Pack bootstrap failed:', expect.any(Error));
  });

  it('logs a failed demo org bootstrap', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    demoFails = true;
    await register();
    releasePack();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith('[demo-orgs] Bootstrap failed:', expect.any(Error)));
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
  });

  it('runs the one-time unbind of widget connections only after the pack and the demo orgs, and a failure logs only its code', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    unbindFails = true;
    await register();
    await Promise.resolve();
    expect(unbindForeignWidgetConnections).not.toHaveBeenCalled();
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith("[dashboards] One-time unbind of widgets off their org's connections failed (57P01); they stay as stored until a start runs it"),
    );
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret_sql');
  });

  it('leaves the unbind to the replica holding the demo lock, which runs it once the demo configs are saved', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // Two replicas sharing the demo orgs' nonblocking lock.
    let held = false;
    let saveDemoConfigs!: () => void;
    const demo = async () => {
      if (held) {
        order.push('demo:busy');
        return 'busy' as const;
      }
      held = true;
      order.push('demo:locked');
      await new Promise<void>((resolve) => (saveDemoConfigs = resolve));
      order.push('demo:configs-saved');
      held = false;
      return [];
    };
    bootstrapDemoOrgs.mockImplementationOnce(demo).mockImplementationOnce(demo);

    await register(); // replica A
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo:locked']));
    await register(); // replica B
    releasePack();
    await vi.waitFor(() =>
      expect(console.log).toHaveBeenCalledWith("[dashboards] One-time unbind of widgets off their org's connections left to the replica bootstrapping the demo orgs"),
    );
    expect(unbindForeignWidgetConnections).not.toHaveBeenCalled();

    saveDemoConfigs();
    await vi.waitFor(() =>
      expect(order).toEqual(['pack', 'roles', 'setup', 'demo:locked', 'pack', 'roles', 'setup', 'demo:busy', 'demo:configs-saved', 'unbind']),
    );
    expect(unbindForeignWidgetConnections).toHaveBeenCalledTimes(1);
  });

  it('starts the one-time pin of unset saved SQL without waiting on the pack, and a failure stops nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pinFails = true;
    await register();
    expect(pinUnsetSavedSqlOffSnowflakeDefaults).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^\[saved-sql\] One-time pin of unset saved SQL failed/), expect.any(Error)));
    releasePack();
    await vi.waitFor(() => expect(order).toEqual(['pack', 'roles', 'setup', 'demo', 'unbind']));
  });
});
