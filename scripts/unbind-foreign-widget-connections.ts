/**
 * The startup step that unbinds dashboard widgets off their org's connections
 * (src/lib/dashboards/unbind-foreign-connections.ts), by hand: by
 * default a dry run, which logs the count per org and writes nothing, also on a
 * database without app.data_steps yet. With --apply it runs the step as a start
 * would (once it has run, it only revisits the orgs it skipped whose stored
 * connections read now). With --restore it undoes the step instead,
 * putting each widget it unbound back on the connection it had
 * (app.widget_connection_unbinds), and dropping the orgs it skipped from the
 * revisit list, so no later start unbinds them: again a dry run unless
 * --apply. Any other argument exits 2, writing nothing.
 *
 *   npx tsx scripts/unbind-foreign-widget-connections.ts [--restore] [--apply]
 *
 * Requires the DATABASE_* vars in .env.local.
 */
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

async function main() {
  const { parseUnbindArgs, restoreUnboundWidgetConnections, unbindForeignWidgetConnections } = await import('@/lib/dashboards/unbind-foreign-connections');
  let args: { restore: boolean; dryRun: boolean };
  try {
    args = parseUnbindArgs(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
  if (args.restore) {
    await restoreUnboundWidgetConnections({ dryRun: args.dryRun });
    process.exit(0);
  }
  const result = await unbindForeignWidgetConnections({ dryRun: args.dryRun });
  if (result.status === 'already-done') console.log('Already run on this database: nothing to do.');
  process.exit(0);
}

main().catch((err) => {
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
  console.error(`Unbind failed (${typeof cause?.code === 'string' ? cause.code : err instanceof Error ? err.name : 'unknown'})`);
  process.exit(1);
});
