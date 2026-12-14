/**
 * Finds profiles whose email sign-in can never match: written before sign-in
 * lowercased emails, like `Bob@Acme.com`. With --apply, normalizes
 * each one's email in place, or, when the normalized email already has a
 * profile, moves everything onto that profile and deletes the legacy row.
 * See docs/SECURITY.md ("Legacy mixed-case profiles") first.
 *
 *   npx tsx scripts/merge-mixed-case-profiles.ts
 *       Dry run: lists every such profile, whether its normalized twin exists,
 *       the rows it owns per referencing column, the rows that would collide
 *       on a unique key, the twin's role after a merge, and what --apply
 *       would do. Changes nothing.
 *   npx tsx scripts/merge-mixed-case-profiles.ts --apply
 *       Does it, one transaction per profile, audited in each affected org.
 *       Idempotent: a rerun finds only what was skipped or failed.
 *
 * Refuses when the database's foreign keys to profiles differ from the
 * schema's (migrations not run, or a table this build doesn't know).
 * Requires the DATABASE_* vars in .env.local (or the environment).
 */
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

async function main() {
  const argv = process.argv.slice(2);
  const unknown = argv.filter((a) => a !== '--apply');
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}`);
  const apply = argv.includes('--apply');
  // Imported after env is loaded so the db pool picks up DATABASE_* vars.
  const { applyLegacyProfile, catalogDrift, findLegacyProfiles } = await import('@/lib/roles/legacy-profiles');

  const drift = await catalogDrift();
  if (drift.missing.length || drift.extra.length) {
    if (drift.missing.length) console.error(`Foreign keys to profiles the schema doesn't list: ${drift.missing.join(', ')}`);
    if (drift.extra.length) console.error(`Foreign keys in the schema missing from the database: ${drift.extra.join(', ')}`);
    throw new Error('The database and this build disagree on what references a profile; run the matching build and its migrations.');
  }

  const reports = await findLegacyProfiles();
  if (reports.length === 0) {
    console.log('No legacy profiles: every email is normalized.');
    return true;
  }
  console.log(`${reports.length} legacy profile(s), oldest first:`);
  for (const { profile, decision, merge, owns, conflicts } of reports) {
    const role = merge && (merge.role.from === merge.role.to ? `, its role stays ${merge.role.to}` : `, raising its role ${merge.role.from} -> ${merge.role.to}`);
    const what =
      decision.action === 'lowercase'
        ? `normalize to ${decision.target} (no twin)`
        : decision.action === 'merge'
          ? `merge into ${decision.survivorId} (${decision.target})${role ?? ''}`
          : `skip: ${decision.reason}`;
    console.log(`\n  ${profile.id} ${JSON.stringify(profile.email)} role=${profile.role}: ${what}`);
    const owned = Object.entries(owns);
    console.log(`    owns: ${owned.length ? owned.map(([k, n]) => `${k} ${n}`).join(', ') : 'nothing'}`);
    const collided = Object.entries(conflicts);
    if (collided.length) console.log(`    collides with the twin: ${collided.map(([k, n]) => `${k} ${n}`).join(', ')}`);
  }

  if (!apply) {
    console.log('\nDry run: nothing changed. Re-run with --apply to do the above.');
    return true;
  }

  let failed = 0;
  let skipped = 0;
  for (const { profile } of reports) {
    try {
      const outcome = await applyLegacyProfile(profile.id);
      if (outcome.action === 'skipped') {
        skipped++;
        console.log(`${profile.id}: skipped, ${outcome.reason}.`);
      } else if (outcome.action === 'lowercased') {
        console.log(`${profile.id}: email normalized to ${outcome.email}; audited in ${outcome.orgs.length} org(s).`);
      } else {
        const moved = Object.entries(outcome.moved).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing';
        const dropped = Object.entries(outcome.dropped).map(([k, n]) => `${k} ${n}`).join(', ');
        console.log(`${profile.id}: merged into ${outcome.survivorId} (${outcome.email}); moved ${moved}${dropped ? `; dropped duplicates ${dropped}` : ''}; audited in ${outcome.orgs.length} org(s).`);
      }
    } catch (err) {
      // That profile's transaction rolled back; the others stand.
      failed++;
      console.error(`${profile.id}: failed, nothing changed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`\nDone: ${reports.length - skipped - failed} applied, ${skipped} skipped (left for an operator), ${failed} failed.`);
  return failed === 0;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error('Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
