import { SINGLE_ORG_ID } from '@/lib/db/schema';
import type { OrgConfigFiles } from './loader';
import { readOrgConfigPack, resolvePackLocation } from './pack';
import { ORG_CONFIG_SCHEMA_VERSION } from './schema';
import { evalsYamlPin, getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } from './store';

// Server-only: opt-in seeding of an install's org config from a pack on disk
// (packs/<name>/{org.yaml,semantic.yaml,knowledge.md,evals.yaml}). Deliberately not a
// migration: migrations run on every install, and a pack is one company's
// config. Runs at server start (src/instrumentation.ts) when ORG_CONFIG_PACK is
// set. It writes into an empty store, or over a version it wrote itself when
// the pack has changed since (a deploy that ships a new pack); it never
// replaces a version an admin saved, or one saved under a newer schema. The
// pack is the deployment's own config, so it seeds the deployment's own org.
// A demo org declared by DEMO_ORG_PACKS (src/lib/orgs/demo-orgs.ts) is synced
// from its pack by the same rules (syncOrgConfigFromPack).

export const PACK_ACTOR = 'bootstrap:pack';

export type PackBootstrapResult = 'disabled' | 'configured' | 'seeded' | 'updated';

function sameFiles(a: OrgConfigFiles, b: OrgConfigFiles): boolean {
  return a.orgYaml === b.orgYaml && a.semanticYaml === b.semanticYaml && a.knowledgeMd === b.knowledgeMd && (a.evalsYaml ?? '') === (b.evalsYaml ?? '');
}

/** A pack's config files, read only once they are needed. */
export interface PackSource {
  /** How the version note names the pack, e.g. "packs/acme". */
  label: string;
  read: () => OrgConfigFiles;
}

/**
 * Seeds the org config from the pack named by ORG_CONFIG_PACK when the store
 * is empty, and saves the pack as a new version when the latest one is an
 * earlier pack nobody has edited since (its files differ from the pack's).
 * Safe to run on every replica at once: each write is conditional on the
 * version read, checked again under the save lock, so exactly one wins.
 * Throws when the pack is missing or invalid.
 */
export async function bootstrapOrgConfigPack(spec = process.env.ORG_CONFIG_PACK): Promise<PackBootstrapResult> {
  const trimmed = spec?.trim();
  if (!trimmed) return 'disabled';
  const { dir, label } = resolvePackLocation(trimmed);
  return syncOrgConfigFromPack(SINGLE_ORG_ID, { label, read: () => readOrgConfigPack(dir) });
}

/**
 * `orgId`'s side of bootstrapOrgConfigPack: seeds `pack` into an empty store,
 * or saves it over a version the pack wrote itself once the files differ. The
 * pack is only read when that decision needs it, so an org whose admin has
 * saved never reads it.
 */
export async function syncOrgConfigFromPack(orgId: string, pack: PackSource): Promise<Exclude<PackBootstrapResult, 'disabled'>> {
  // Raw files, not the parsed config: a pack version that no longer validates
  // (a schema change) is exactly what a newer pack replaces.
  const latest = await getLatestOrgConfigVersion(orgId);
  // An admin's save, valid or not, is theirs to change.
  if (latest && latest.createdBy !== PACK_ACTOR) return 'configured';
  // A newer build's pack: older builds read it tolerantly, while replacing it
  // would hand every newer replica sharing the database an older shape.
  if (latest && latest.schemaVersion > ORG_CONFIG_SCHEMA_VERSION) {
    console.log(
      `[org-config] Not updating org config version ${latest.version} from the pack: it was saved under schema ${latest.schemaVersion}, newer than this build's ${ORG_CONFIG_SCHEMA_VERSION}`,
    );
    return 'configured';
  }

  const { label } = pack;
  let files = pack.read();
  if (!latest) {
    const saved = await seedOrgConfigIfEmpty(orgId, { ...files, actor: PACK_ACTOR, note: `seeded from ${label}`, warnOnEvalCaseConnections: true });
    if (!saved) return 'configured';
    console.log(`[org-config] Seeded org config version ${saved.version} from ${label}`);
    return 'seeded';
  }

  // A save that moved the default pinned the pack's eval KPIs with no connection, and recorded it:
  // while the pack ships the file it pinned, the pin is kept, not taken for a change to
  // the pack. Once the pack ships another, that is stored as written, and saved even when it is the
  // stored file (the pack copied the pin): the new version records no pin, so the pack's next
  // file, the pinned-from one included, is a change too.
  const pin = files.evalsYaml ? await evalsYamlPin(orgId, latest) : null;
  const keepsPin = pin !== null && files.evalsYaml === pin.evalsYaml;
  if (keepsPin) files = { ...files, evalsYaml: latest.evalsYaml };
  if (sameFiles(latest, files) && (pin === null || keepsPin)) return 'configured';
  const saved = await saveOrgConfigIfLatest(
    orgId,
    { ...files, actor: PACK_ACTOR, note: `updated from ${label}`, warnOnEvalCaseConnections: true, ...(keepsPin ? { evalsPinnedFrom: pin.from } : {}) },
    latest.version,
  );
  if (!saved) return 'configured';
  console.log(`[org-config] Updated org config to version ${saved.version} from ${label}`);
  return 'updated';
}
