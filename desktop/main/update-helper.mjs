// Installs a new version of the app once the app has quit (updates-ui.js).
// Started detached with the Node that launched the app, from a copy in the
// temp folder: the package being replaced holds the app's Electron, which
// Windows can't overwrite while it runs, and this file.
//
// It installs only a release it can tie to this project's release workflow:
// 1. npm installs the version into a staging folder (no scripts, no binaries).
// 2. `npm audit signatures` checks the registry's signatures and the
//    provenance attestations there, with npm's own Sigstore verification.
// 3. verifyRelease reads the verified attestation: it must be for the tarball
//    with exactly this hash, and signed by RELEASE_SOURCE (the identity in its
//    Sigstore certificate, which a build can't choose).
// 4. `npm pack` fetches that tarball; its hash must be the attested one.
// 5. `npm install --global <that file>`: what was checked is what is installed.
// 6. `npm ci` in the installed package: npm reads a package's npm-shrinkwrap.json
//    only when it installs from the registry, so step 5 took the newest
//    dependencies in range. This makes them the pinned ones, each by hash.
// No install scripts run in any step.
// Anything short of that installs nothing, says why, and starts the app
// again as it was.
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where a release must have been built: the repository, its release workflow, on main. */
export const RELEASE_SOURCE = Object.freeze({
  repository: 'https://github.com/stackblitz/query-new',
  workflow: '.github/workflows/release.yml',
  ref: 'refs/heads/main',
});
const SLSA_PROVENANCE = 'https://slsa.dev/provenance/v1';
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const WAIT_FOR_EXIT_MS = 60 * 1000;

/**
 * @typedef {object} UpdateJob
 * @property {number} parentPid the app's main process
 * @property {{ node: string; cli: string }} npm the launcher's Node and the npm CLI next to it
 * @property {string} packageName
 * @property {string} from
 * @property {string} version
 * @property {string} bin bin/query-desktop.js of the global install, the same path after it
 * @property {string} logFile
 * @property {string} resultFile
 * @property {string} workDir a folder of the user's own to work in (the app's data folder): npm reads the
 *   settings of every folder above the one it runs in, and the system's temp folder is shared on Linux
 */

/** A release that can't be tied to RELEASE_SOURCE; its message is shown to the user. */
export class UnverifiedReleaseError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'UnverifiedReleaseError';
  }
}

/** @param {unknown} value */
const isObject = (value) => typeof value === 'object' && value !== null;

/** The in-toto statement a verified attestation bundle signs, or null. @param {unknown} bundle */
function statementOf(bundle) {
  try {
    const content = /** @type {any} */ (bundle)?.bundle;
    // One thing signed, the statement: a bundle that also carries a plain signature leaves open which of the two npm verified.
    if (content?.messageSignature != null) return null;
    const payload = content?.dsseEnvelope?.payload;
    return typeof payload === 'string' ? JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) : null;
  } catch {
    return null;
  }
}

/**
 * Who signed a bundle: the name in its Sigstore certificate, or null without
 * one. The statement is what a build says about itself; this name is what
 * Sigstore's certificate authority read from the build's identity token. For
 * GitHub Actions it is the workflow file and the ref it ran from,
 * "URI:https://github.com/<owner>/<repo>/<path>@<ref>", and no other build
 * gets a certificate with it.
 * @param {unknown} bundle
 * @returns {string | null}
 */
function signerOf(bundle) {
  try {
    const material = /** @type {any} */ (bundle)?.bundle?.verificationMaterial;
    // Exactly one certificate, and no key: a bundle may carry several of these, npm's verifier uses one of them, and
    // reading another here would take the name from a certificate nobody checked the signature against.
    const carried = ['publicKey', 'x509CertificateChain', 'certificate'].filter((key) => material?.[key] != null);
    if (carried.length !== 1 || carried[0] === 'publicKey') return null;
    const raw = carried[0] === 'certificate' ? material.certificate.rawBytes : material.x509CertificateChain.certificates?.[0]?.rawBytes;
    return typeof raw === 'string' ? (new X509Certificate(Buffer.from(raw, 'base64')).subjectAltName ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * What `npm audit signatures --json --include-attestations` verified, read
 * for one question: was this exact tarball built by RELEASE_SOURCE? npm has
 * checked the signatures already; a bundle is only in `verified` once its
 * Sigstore signature, certificate and transparency log entry held. npm asks
 * nothing of who the certificate names, though: any build anywhere can sign a
 * statement that claims this repository. So the certificate's name decides,
 * and the statement has to agree with it.
 * @param {{ audit: unknown; lock: unknown; packageName: string; version: string; source?: typeof RELEASE_SOURCE }} options
 *   audit: npm's report; lock: the staging folder's package-lock.json
 * @returns {{ integrity: string; commit: string | null }} the tarball's hash ("sha512-…") and the commit it was built from
 */
export function verifyRelease({ audit, lock, packageName, version, source = RELEASE_SOURCE }) {
  const name = `${packageName}@${version}`;
  if (!isObject(audit)) throw new UnverifiedReleaseError('npm printed no verification report.');
  const report = /** @type {{ invalid?: { name?: string }[]; missing?: { name?: string }[]; verified?: any[] }} */ (audit);
  const bad = [...(report.invalid ?? []), ...(report.missing ?? [])].map((entry) => entry?.name ?? 'a package');
  if (bad.length > 0) throw new UnverifiedReleaseError(`npm couldn't verify the registry's signatures for ${[...new Set(bad)].join(', ')}.`);
  if (!Array.isArray(report.verified)) {
    throw new UnverifiedReleaseError("This version of npm can't show where a release was built. Update npm (npm i -g npm@latest), then update Query again.");
  }
  const entry = report.verified.find((item) => item?.name === packageName && item?.version === version);
  if (!entry) throw new UnverifiedReleaseError(`${name} has no provenance attestation, so nothing says where it was built.`);

  const integrity = /** @type {any} */ (lock)?.packages?.[`node_modules/${packageName}`]?.integrity;
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) throw new UnverifiedReleaseError(`npm recorded no sha512 hash for ${name}.`);
  const digest = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');

  /** @type {unknown[]} */
  const bundles = Array.isArray(entry.attestationBundles) ? entry.attestationBundles : [];
  /** @type {{ statement: any; signer: string | null }[]} */
  const attested = bundles.map((bundle) => ({ statement: statementOf(bundle), signer: signerOf(bundle) }));
  const signed = attested.find(({ statement }) => statement?.predicateType === SLSA_PROVENANCE);
  if (!signed) throw new UnverifiedReleaseError(`${name} has no build provenance, so nothing says where it was built.`);
  const provenance = signed.statement;
  const subjects = Array.isArray(provenance.subject) ? provenance.subject : [];
  if (!subjects.some((/** @type {any} */ subject) => subject?.digest?.sha512 === digest)) {
    throw new UnverifiedReleaseError(`The provenance of ${name} is for another file than the one npm downloaded.`);
  }
  const releaseSigner = `${source.repository}/${source.workflow}@${source.ref}`;
  if (signed.signer !== `URI:${releaseSigner}`) {
    throw new UnverifiedReleaseError(`${name} was signed by ${signed.signer ? signed.signer.replace(/^URI:/, '') : 'an unknown signer'}, not by ${releaseSigner}.`);
  }
  const build = provenance.predicate?.buildDefinition;
  const workflow = build?.externalParameters?.workflow;
  if (workflow?.repository !== source.repository || workflow?.path !== source.workflow || workflow?.ref !== source.ref) {
    const built = workflow ? `${workflow.repository} (${workflow.path} on ${workflow.ref})` : 'an unknown source';
    throw new UnverifiedReleaseError(`${name} was built by ${built}, not by ${source.repository} (${source.workflow} on ${source.ref}).`);
  }
  const commit = build?.resolvedDependencies?.[0]?.digest?.gitCommit;
  return { integrity, commit: typeof commit === 'string' ? commit : null };
}

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {UpdateJob} job
 * @param {{ spawnSyncFn?: typeof spawnSync; spawnFn?: typeof spawn; alive?: (pid: number) => boolean; wait?: (ms: number) => Promise<unknown>;
 *   now?: () => Date; waitMs?: number; env?: NodeJS.ProcessEnv; tmpdir?: string; source?: typeof RELEASE_SOURCE }} [deps]
 * @returns {Promise<boolean>} whether the new version was installed
 */
export async function runUpdate(job, deps = {}) {
  const { spawnSyncFn = spawnSync, spawnFn = spawn, alive = isAlive, wait = sleep, now = () => new Date(), waitMs = WAIT_FOR_EXIT_MS, env = process.env, tmpdir = job.workDir, source = RELEASE_SOURCE } = deps;
  const log = (/** @type {string} */ line) => fs.appendFileSync(job.logFile, `[${now().toISOString()}] ${line}\n`);
  const name = `${job.packageName}@${job.version}`;

  const runEnv = { ...env };
  delete runEnv.ELECTRON_RUN_AS_NODE;

  /** @param {boolean} succeeded @param {string | null} message */
  const finish = (succeeded, message) => {
    fs.writeFileSync(job.resultFile, JSON.stringify({ from: job.from, version: job.version, ok: succeeded, message, at: now().toISOString() }) + '\n');
    const child = spawnFn(job.npm.node, [job.bin], { detached: true, stdio: 'ignore', cwd: os.homedir(), env: runEnv, windowsHide: false });
    child.unref();
    log(succeeded ? `Installed ${job.version}; started it.` : 'Started the installed version again.');
    return succeeded;
  };

  log(`Updating ${job.packageName} from ${job.from} to ${job.version}.`);
  for (let waited = 0; alive(job.parentPid); waited += 250) {
    if (waited >= waitMs) {
      log('Query did not quit; nothing was installed.');
      return finish(false, "Query didn't quit, so the update wasn't installed.");
    }
    await wait(250);
  }

  /**
   * npm, with the launcher's Node: no shell, so no path is ever re-read as a command.
   * @param {string[]} args @param {string} cwd
   */
  const npm = (args, cwd) => {
    const result = spawnSyncFn(job.npm.node, [job.npm.cli, ...args], { env: runEnv, cwd, encoding: 'utf8', timeout: INSTALL_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    const stderr = String(result.stderr ?? '').trim();
    log(`npm ${args.join(' ')}: ${result.error ? result.error.message : `exit ${result.status}`}${stderr ? `\n${stderr.slice(-4000)}` : ''}`);
    return { ok: result.status === 0 && !result.error, stdout: String(result.stdout ?? '') };
  };

  /** @type {string | undefined} */
  let work;
  try {
    fs.mkdirSync(tmpdir, { recursive: true, mode: 0o700 });
    work = fs.mkdtempSync(path.join(tmpdir, 'query-desktop-update-'));
    const stage = path.join(work, 'stage');
    fs.mkdirSync(stage);
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'query-desktop-update-check', private: true }) + '\n');
    if (!npm(['install', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', name], stage).ok) {
      return finish(false, `npm couldn't download ${job.version}. Its output is in ${job.logFile}.`);
    }
    // Exit 1 with a report is npm saying what it couldn't verify: the report decides.
    const audited = npm(['audit', 'signatures', '--json', '--include-attestations'], stage);
    let release;
    try {
      let audit = null;
      try {
        audit = JSON.parse(audited.stdout);
      } catch {
        if (!audited.ok) throw new UnverifiedReleaseError(`npm couldn't check the signatures of ${name}. Its output is in ${job.logFile}.`);
      }
      const lock = JSON.parse(fs.readFileSync(path.join(stage, 'package-lock.json'), 'utf8'));
      release = verifyRelease({ audit, lock, packageName: job.packageName, version: job.version, source });
    } catch (error) {
      const reason = error instanceof UnverifiedReleaseError ? error.message : `npm's verification report couldn't be read (${error instanceof Error ? error.message : String(error)}).`;
      log(`Not verified: ${reason}`);
      return finish(false, `${job.version} wasn't installed, because Query couldn't confirm it is this project's release: ${reason}`);
    }
    log(`Verified: built by ${source.repository} (${source.workflow})${release.commit ? ` from commit ${release.commit}` : ''}.`);

    const packed = path.join(work, 'packed');
    fs.mkdirSync(packed);
    const tarball = npm(['pack', name, '--pack-destination', packed, '--ignore-scripts'], stage).ok ? fs.readdirSync(packed).find((file) => file.endsWith('.tgz')) : undefined;
    if (!tarball) return finish(false, `npm couldn't download ${job.version}. Its output is in ${job.logFile}.`);
    const file = path.join(packed, tarball);
    const integrity = `sha512-${createHash('sha512').update(fs.readFileSync(file)).digest('base64')}`;
    if (integrity !== release.integrity) {
      log(`The packed file's hash (${integrity}) is not the verified one (${release.integrity}).`);
      return finish(false, `${job.version} wasn't installed: the file npm downloaded is not the one that was verified.`);
    }

    if (!npm(['install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', file], os.homedir()).ok) {
      return finish(false, `npm couldn't install ${job.version}. Its output is in ${job.logFile}.`);
    }
    // The installed package, where job.bin is: its own npm-shrinkwrap.json names every dependency, by hash.
    const packageDir = path.dirname(path.dirname(job.bin));
    const pinned = ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'];
    if (!npm(pinned, packageDir).ok && !npm(pinned, packageDir).ok) {
      log(`The dependencies of ${job.version} are not the pinned ones.`);
      return finish(false, `${job.version} was installed, but not with the exact dependencies it was tested with. To finish, quit Query and run: npm i -g ${name}`);
    }
    return finish(true, null);
  } catch (error) {
    // Whatever it was (a full disk, a folder that can't be made): the app is started again, and says so.
    log(`The update stopped: ${error instanceof Error && error.stack ? error.stack : error}`);
    return finish(false, `The update to ${job.version} stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

// realpath on both sides: Node runs the main module from its realpath, and macOS's temp folder is under /var, a symlink to /private/var.
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const job = JSON.parse(fs.readFileSync(/** @type {string} */ (process.argv[2]), 'utf8'));
  runUpdate(job)
    .catch((error) => fs.appendFileSync(job.logFile, `[${new Date().toISOString()}] The update failed: ${error && error.stack ? error.stack : error}\n`))
    .finally(() => {
      // The folder updates-ui.js made for this file and its job.
      try {
        fs.rmSync(path.dirname(/** @type {string} */ (process.argv[2])), { recursive: true, force: true });
      } catch {
        // The OS clears its temp folder.
      }
    });
}
