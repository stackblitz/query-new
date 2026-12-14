/**
 * Re-applies org/account deletions and access revocations after a backup restore or a
 * point-in-time recovery undid them. See docs/DATA_DELETION.md
 * ("Backups and point-in-time recovery") before running it.
 *
 *   npx tsx scripts/reapply-deletions.ts <export>... [--apply]
 *
 * <export>: audit logs from every org, exported before the restore
 * (Settings → Admin → Audit log → Export, CSV), or JSON lines with the same
 * keys (include org_id). For CSVs, use <org-id>=<file> to bind their org;
 * unprefixed CSVs default to the deployment org for org events; access actions need a bound org. Files are read as one history.
 * Without --apply nothing is written. Rerunning replays the same access state
 * and skips completed deletions. Keep traffic blocked until replay finishes. Needs the DATABASE_* vars (.env.local is read) and, for a
 * purge, ENCRYPTION_SECRET. Prints org and profile ids, never an email.
 */
import dotenv from 'dotenv';
import { readFileSync } from 'fs';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

function parseArgs(argv: string[]): { files: string[]; apply: boolean } {
  const unknown = argv.filter((a) => a.startsWith('--') && a !== '--apply');
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}`);
  const files = argv.filter((a) => !a.startsWith('--'));
  if (files.length === 0) throw new Error('Usage: npx tsx scripts/reapply-deletions.ts <export.csv|export.jsonl>... [--apply]');
  return { files, apply: argv.includes('--apply') };
}

async function main() {
  const { files, apply } = parseArgs(process.argv.slice(2));
  // Imported after env is loaded so the db pool picks up DATABASE_* vars.
  const { parseAuditExport, planReapply, purgesAfterExport, reapplyDeletions, REAPPLIED_ACTIONS } = await import('@/lib/orgs/reapply-deletions');
  const { isOrgDeletionPurgePaused } = await import('@/lib/orgs/deletion');
  if (!isOrgDeletionPurgePaused()) {
    console.warn(
      'Reminder: ORG_DELETION_PURGE=paused is not set here. This shell is not the app: every app and worker process on this database must run with it set until this tool has run, or their hourly purge can destroy orgs the export has restored.',
    );
  }

  const events = files.flatMap((arg) => {
    const match = /^([0-9a-f-]{36})=(.+)$/i.exec(arg);
    const file = match ? match[2] : arg;
    return parseAuditExport(readFileSync(file, 'utf8'), match?.[1]);
  });
  const counts = REAPPLIED_ACTIONS.map((action) => `${events.filter((e) => e.action === action).length} ${action}`);
  console.log(`Read ${counts.join(', ')} from ${files.length} file(s).`);
  if (!events.some((e) => e.action === 'org.restore') && events.some((e) => e.action === 'org.delete')) {
    console.warn('No org.restore events: if any org was restored, include them, or its deletion is re-applied.');
  }

  const plan = planReapply(events);
  for (const reason of plan.skipped) console.log(`Skipped ${reason}`);
  for (const p of await purgesAfterExport(events, plan)) {
    console.warn(
      p.expected
        ? `Org ${p.orgId} was purged at ${p.at.toISOString()}, after the export's last event, as the export calls for.`
        : `Org ${p.orgId} was purged at ${p.at.toISOString()}, after the export's last event, though the export has it restored or within its window: its data is gone (purged since the recovery?).`,
    );
  }
  const outcomes = await reapplyDeletions(plan, { apply });
  for (const { step, result } of outcomes) {
    const what = step.kind === 'access' ? `Access ${step.event.action} (${step.event.createdAt.toISOString()})` :
      step.kind === 'account.delete' ? `Account ${step.profileId}` : `Org ${step.orgId} (${step.kind})`;
    console.log(`${what}: ${result}`);
  }
  const failed = outcomes.filter((o) => o.failed).length;
  console.log(`${apply ? 'Applied' : 'Dry run, nothing written (--apply to write)'}: ${outcomes.length} step(s), ${failed} failed.`);
  return failed === 0;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error('Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
