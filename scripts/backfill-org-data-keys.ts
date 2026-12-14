/**
 * Moves org secrets onto per-org data keys, and the key rotations.
 * See docs/SECURITY.md ("Secrets") before running any of it.
 *
 *   ORG_DATA_KEYS=on npx tsx scripts/backfill-org-data-keys.ts [--org=<id>]
 *       Re-encrypts every v1 secret (or one org's) under its org's data key.
 *       Idempotent: only v1 rows are touched, so re-running picks up what an
 *       older build wrote since. Refuses while ORG_DATA_KEYS is off: builds
 *       from before v2 can't read what it writes.
 *   ORG_DATA_KEYS=on npx tsx scripts/backfill-org-data-keys.ts --rotate-org=<id>
 *       Replaces one org's data key and re-encrypts its secrets.
 *   npx tsx scripts/backfill-org-data-keys.ts --rewrap
 *       Rewraps every data key under the current ENCRYPTION_SECRET, after a
 *       master key rotation (with the old one as ENCRYPTION_SECRET_SECONDARY).
 *
 * Needs ENCRYPTION_SECRET and the DATABASE_* vars (.env.local is read). Prints
 * counts and org ids, never a key or a value.
 */
import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

// Lowercase, as Postgres returns it, so printed ids and cache entries match.
const OrgId = z.uuid().transform((id) => id.toLowerCase());
const Args = z.union([
  z.strictObject({ mode: z.literal('backfill'), org: OrgId.optional() }),
  z.strictObject({ mode: z.literal('rotate'), org: OrgId }),
  z.strictObject({ mode: z.literal('rewrap') }),
]);

function parseArgs(argv: string[]): z.infer<typeof Args> {
  const flag = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const unknown = argv.filter((a) => !/^--(org|rotate-org)=/.test(a) && a !== '--rewrap');
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}`);
  const modes = [argv.includes('--rewrap'), flag('rotate-org') !== undefined, flag('org') !== undefined].filter(Boolean).length;
  if (modes > 1) throw new Error('Give one of --org, --rotate-org or --rewrap');
  if (argv.includes('--rewrap')) return Args.parse({ mode: 'rewrap' });
  const rotate = flag('rotate-org');
  if (rotate !== undefined) return Args.parse({ mode: 'rotate', org: rotate });
  return Args.parse({ mode: 'backfill', org: flag('org') });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // Imported after env is loaded so the db pool picks up DATABASE_* vars.
  const keys = await import('@/lib/org-config/org-data-keys');

  if (args.mode === 'rewrap') {
    const { rewrapped, remaining, failed } = await keys.rewrapOrgDataKeys();
    for (const f of failed) console.error(`Org ${f.orgId}: data key ${f.dataKeyId} not rewrapped: ${f.error}`);
    console.log(`Rewrapped ${rewrapped} data key(s); ${failed.length} failed; ${remaining} changed meanwhile and need a rerun.`);
    return remaining === 0 && failed.length === 0;
  }
  if (args.mode === 'rotate') {
    const { dataKeyId, reencrypted } = await keys.rotateOrgDataKey(args.org);
    console.log(`Org ${args.org}: new data key ${dataKeyId}, ${reencrypted} secret(s) re-encrypted.`);
    return true;
  }

  if (!keys.orgDataKeysEnabled()) {
    throw new Error('ORG_DATA_KEYS is off. Turn it on only once every build reading this database reads v2 secrets (docs/SECURITY.md).');
  }
  const orgs = args.org ? [args.org] : await keys.orgsWithV1Secrets();
  console.log(`Backfilling ${orgs.length} org(s)…`);
  let moved = 0;
  let failed = 0;
  for (const orgId of orgs) {
    try {
      const n = await keys.backfillOrgSecrets(orgId);
      moved += n;
      console.log(`Org ${orgId}: ${n} secret(s) moved to its data key.`);
    } catch (err) {
      // One org's undecryptable secret (written under another ENCRYPTION_SECRET,
      // say) rolls back that org only. The messages name secrets, never values.
      failed++;
      console.error(`Org ${orgId}: failed, nothing changed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`Backfill complete: ${moved} secret(s) moved, ${failed} org(s) failed.`);
  return failed === 0;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error('Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
