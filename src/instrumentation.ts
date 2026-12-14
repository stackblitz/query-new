export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Throws on a declared pack that is missing or invalid, which fails the
    // start: the prompts render from it whenever nothing is saved.
    const { getDeclaredPackConfig } = await import('./lib/org-config/pack');
    getDeclaredPackConfig();
    // Throws on an unknown QN_MODE, which fails the start: a server must not
    // run with half of one mode's capabilities and half of another's.
    const { getCapabilities } = await import('./lib/mode/capabilities');
    getCapabilities();
    // Throws with no DATABASE_URL or DATABASE_HOST, which fails the start: pg
    // would otherwise try a localhost database nobody configured.
    const { assertAppDatabaseConfigured } = await import('./lib/db/connection-config');
    assertAppDatabaseConfigured();
    // Throws in production on an AUTH_SECRET published in the example files,
    // which fails the start: anyone could forge sessions with it.
    const { assertAuthSecret } = await import('./lib/auth/secret');
    assertAuthSecret();
    // Not awaited and never throws: one line on what to fix when the database
    // is unreachable or has no tables. Desktop's shell checks both itself.
    if (getCapabilities().mode === 'server') {
      const { checkAppDatabaseAtStartup } = await import('./lib/db/startup-check');
      void checkAppDatabaseAtStartup().catch(() => {});
    }

    // Throws in desktop mode on a database at another schema than this
    // build's, which fails the start; in server mode it returns at once.
    const { checkSchemaVersionAtStartup } = await import('./lib/db/schema-version');
    await checkSchemaVersionAtStartup();

    // Not awaited: an unreachable database must not hold up server start, and
    // nothing reads the org config at startup. Roles go second, whether the pack
    // seeded or not: role seeds are judged against the sign-in domains the pack
    // may be about to store. With no owner seed roles are a no-op until the
    // first sign-in. The setup link goes last: only an install that is still
    // unowned after both gets one. All of it is the deployment org's (the pack
    // seeds its config, audited there), so it runs in that org (DB_RLS); the
    // scheduler, started outside it, scopes its own work.
    // The demo orgs of DEMO_ORG_PACKS go after all of it, outside the
    // deployment org (each runs in its own): their owners must be admitted by
    // the sign-in policy the pack may be about to store.
    const { bootstrapOrgConfigPack } = await import('./lib/org-config/bootstrap');
    const { bootstrapRoles } = await import('./lib/roles/bootstrap');
    const { announceSetupLink } = await import('./lib/auth/setup');
    const { bootstrapDemoOrgs } = await import('./lib/orgs/demo-orgs');
    const { unbindForeignWidgetConnections } = await import('./lib/dashboards/unbind-foreign-connections');
    const { runWithOrg } = await import('./lib/db/org-context');
    const { SINGLE_ORG_ID } = await import('./lib/db/schema');
    void runWithOrg(SINGLE_ORG_ID, () =>
      bootstrapOrgConfigPack()
        .catch((err) => console.error('[org-config] Pack bootstrap failed:', err))
        .then(() => bootstrapRoles())
        .catch((err) => console.error('[roles] Bootstrap failed:', err))
        .then(() => announceSetupLink())
        .catch((err) => console.error('[setup] Could not issue a setup link:', err)),
    )
      .then(() => bootstrapDemoOrgs())
      .catch((err) => console.error('[demo-orgs] Bootstrap failed:', err))
      // Once per database, across orgs, after the pack and the demo
      // orgs whatever they did: either may add a connection widgets already
      // name, and the step never runs again (beyond the orgs it skipped, each
      // revisited once its connections read). A failure unbinds nothing, and the
      // next start tries again. Busy: another replica holds the demo lock and
      // may not have saved a demo org's connections yet, so it runs the step
      // once they are (a replica that predates the step leaves it to a later start).
      .then((demo) => {
        if (demo === 'busy') {
          console.log("[dashboards] One-time unbind of widgets off their org's connections left to the replica bootstrapping the demo orgs");
          return;
        }
        return unbindForeignWidgetConnections();
      })
      .catch((err) => {
        // Only the Postgres code: drizzle's message quotes the UPDATE's params, the widget's SQL among them.
        const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
        const code = typeof cause?.code === 'string' ? cause.code : err instanceof Error ? err.name : 'unknown';
        console.error(`[dashboards] One-time unbind of widgets off their org's connections failed (${code}); they stay as stored until a start runs it`);
      });

    // Once per database, across orgs, beside the rest. Until it has
    // committed, saved SQL with no connection is refused on a default of another
    // engine (unsetSavedSqlFollowsDefault), so a failure leaves it refused, as
    // before this build, and the next start tries again.
    const { pinUnsetSavedSqlOffSnowflakeDefaults } = await import('./lib/warehouse/pin-off-snowflake-defaults');
    void pinUnsetSavedSqlOffSnowflakeDefaults().catch((err) =>
      console.error('[saved-sql] One-time pin of unset saved SQL failed; such SQL stays refused on a default that isn\'t Snowflake until a start runs it:', err),
    );

    const { startScheduler } = await import('./lib/scheduler/scheduler');
    startScheduler();
  }
}
