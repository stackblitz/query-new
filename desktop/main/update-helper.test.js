import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RELEASE_SOURCE, UnverifiedReleaseError, runUpdate, verifyRelease } from './update-helper.mjs';

const packageName = '@stackblitz/query-desktop';
const version = '0.2.0';
const TARBALL = Buffer.from('the release tarball');
const sha512 = (/** @type {Buffer} */ data) => createHash('sha512').update(data);
const integrity = `sha512-${sha512(TARBALL).digest('base64')}`;
const lock = { packages: { [`node_modules/${packageName}`]: { version, integrity } } };

/** One DER element. @param {number} tag @param {Buffer[]} parts */
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const hex = (/** @type {string} */ bytes) => Buffer.from(bytes, 'hex');

/**
 * A certificate as Sigstore issues one for a build: no subject, the signer as
 * URI subject alternative names. Its signature is filler: npm has checked the
 * real one before verifyRelease reads who it names.
 * @param {string[]} uris
 */
function certificate(...uris) {
  const ecdsaWithSha256 = der(0x30, hex('06082a8648ce3d040302'));
  const time = (/** @type {string} */ utc) => der(0x17, Buffer.from(utc));
  const names = der(0x30, ...uris.map((uri) => der(0x86, Buffer.from(uri))));
  const subjectAltName = der(0x30, hex('0603551d11'), der(0x01, hex('ff')), der(0x04, names));
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, hex('02'))),
    der(0x02, hex('01')),
    ecdsaWithSha256,
    der(0x30),
    der(0x30, time('270105095500Z'), time('270105100500Z')),
    der(0x30),
    generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(0x30, subjectAltName)),
  );
  return der(0x30, tbs, ecdsaWithSha256, der(0x03, hex('00'), der(0x30, der(0x02, hex('01')), der(0x02, hex('01'))))).toString('base64');
}

const RELEASE_SIGNER = `${RELEASE_SOURCE.repository}/${RELEASE_SOURCE.workflow}@${RELEASE_SOURCE.ref}`;
const releaseCertificate = certificate(RELEASE_SIGNER);

/**
 * A DSSE bundle around an in-toto statement, as npm prints a verified one.
 * @param {object} statement
 * @param {object} [verificationMaterial] what it was signed with
 */
const bundle = (statement, verificationMaterial) => ({
  predicateType: 'ignored: only the signed statement counts',
  bundle: { verificationMaterial, dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } },
});

/** @param {{ workflow?: object; digest?: string; predicateType?: string; signedWith?: object }} [over] */
const provenance = ({
  workflow = {},
  digest = sha512(TARBALL).digest('hex'),
  predicateType = 'https://slsa.dev/provenance/v1',
  signedWith = { certificate: { rawBytes: releaseCertificate } },
} = {}) =>
  bundle(
    {
      predicateType,
      subject: [{ name: `pkg:npm/%40stackblitz/query-desktop@${version}`, digest: { sha512: digest } }],
      predicate: {
        buildDefinition: {
          externalParameters: { workflow: { repository: RELEASE_SOURCE.repository, path: RELEASE_SOURCE.workflow, ref: RELEASE_SOURCE.ref, ...workflow } },
          resolvedDependencies: [{ digest: { gitCommit: 'c0ffee' } }],
        },
      },
    },
    signedWith,
  );
// The registry signs this one with its own key: no certificate.
const publish = bundle({ predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1', subject: [] }, { publicKey: { hint: 'SHA256:registry' } });

/** @param {object[]} bundles */
const audit = (bundles = [publish, provenance()]) => ({ invalid: [], missing: [], verified: [{ name: packageName, version, attestationBundles: bundles }] });
const verify = (/** @type {unknown} */ report, /** @type {unknown} */ lockFile = lock) => verifyRelease({ audit: report, lock: lockFile, packageName, version });

describe('verifyRelease', () => {
  it("passes a release this project's workflow built on main, for the file npm downloaded", () => {
    expect(verify(audit())).toEqual({ integrity, commit: 'c0ffee' });
  });

  it('reads the signer from either place a bundle keeps its certificate', () => {
    const older = provenance({ signedWith: { x509CertificateChain: { certificates: [{ rawBytes: releaseCertificate }] } } });
    expect(verify(audit([publish, older]))).toEqual({ integrity, commit: 'c0ffee' });
  });

  it("refuses a statement that claims this project's workflow but was signed by another build", () => {
    const mallory = 'https://github.com/mallory/query-new/.github/workflows/release.yml@refs/heads/main';
    // Everything the statement says is right: only the certificate tells them apart.
    expect(() => verify(audit([provenance({ signedWith: { certificate: { rawBytes: certificate(mallory) } } })]))).toThrow(`was signed by ${mallory}, not by ${RELEASE_SIGNER}.`);
    // This workflow on another branch, where anyone who can push could run it.
    const branch = RELEASE_SIGNER.replace('refs/heads/main', 'refs/heads/try-something');
    expect(() => verify(audit([provenance({ signedWith: { certificate: { rawBytes: certificate(branch) } } })]))).toThrow('refs/heads/try-something, not by');
    // A second name beside the right one, and the right one smuggled into another.
    for (const names of [[mallory, RELEASE_SIGNER], [`${mallory}, URI:${RELEASE_SIGNER}`]]) {
      expect(() => verify(audit([provenance({ signedWith: { certificate: { rawBytes: certificate(...names) } } })]))).toThrow('was signed by');
    }
  });

  it('refuses provenance with no certificate to say who signed it', () => {
    for (const signedWith of [{}, { publicKey: { hint: 'a key' } }, { certificate: {} }, { certificate: { rawBytes: 'bm90IGEgY2VydGlmaWNhdGU=' } }]) {
      expect(() => verify(audit([provenance({ signedWith })]))).toThrow('was signed by an unknown signer');
    }
  });

  it("refuses a release built anywhere else: another repository, another workflow, or another branch's copy of it", () => {
    expect(() => verify(audit([provenance({ workflow: { repository: 'https://github.com/mallory/query-new' } })]))).toThrow(
      /was built by https:\/\/github\.com\/mallory\/query-new .* not by https:\/\/github\.com\/stackblitz\/query-new/,
    );
    expect(() => verify(audit([provenance({ workflow: { path: '.github/workflows/other.yml' } })]))).toThrow('not by');
    expect(() => verify(audit([provenance({ workflow: { ref: 'refs/heads/try-something' } })]))).toThrow('refs/heads/try-something');
  });

  it('refuses provenance for another file than the one npm downloaded', () => {
    expect(() => verify(audit([provenance({ digest: sha512(Buffer.from('another tarball')).digest('hex') })]))).toThrow('is for another file');
  });

  it('refuses a release with no provenance at all, or only the publish attestation', () => {
    expect(() => verify({ invalid: [], missing: [], verified: [] })).toThrow('has no provenance attestation');
    expect(() => verify(audit([publish]))).toThrow('has no build provenance');
    expect(() => verify(audit([{ bundle: { dsseEnvelope: { payload: 'not base64 json' } } }]))).toThrow('has no build provenance');
    // Another package's provenance says nothing about this one.
    expect(() => verify({ invalid: [], missing: [], verified: [{ name: 'left-pad', version, attestationBundles: [provenance()] }] })).toThrow('has no provenance attestation');
  });

  it("refuses when npm found a bad or missing signature anywhere in the tree", () => {
    expect(() => verify({ ...audit(), invalid: [{ name: 'electron' }] })).toThrow("couldn't verify the registry's signatures for electron");
    expect(() => verify({ ...audit(), missing: [{ name: 'pg' }, { name: 'pg' }] })).toThrow('for pg.');
  });

  it("refuses when npm can't say what it verified (an older npm), naming the fix", () => {
    expect(() => verify({ invalid: [], missing: [] })).toThrow('npm i -g npm@latest');
    expect(() => verify(null)).toThrow('no verification report');
    expect(() => verify(audit(), { packages: {} })).toThrow('recorded no sha512 hash');
  });

  it('throws the error whose message is shown to the user', () => {
    expect(() => verify(null)).toThrow(UnverifiedReleaseError);
  });
});

describe('runUpdate', () => {
  /** @type {string[]} */
  const dirs = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  /** @param {{ report?: unknown; packed?: Buffer; fail?: string }} [options] fail: the npm subcommand that exits 1 */
  function setup({ report = audit(), packed = TARBALL, fail } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-update-'));
    dirs.push(dir);
    const job = { parentPid: 4242, npm: { node: '/n/bin/node', cli: '/n/npm-cli.js' }, packageName, from: '0.1.0', version, bin: '/g/app/bin/query-desktop.js', logFile: path.join(dir, 'update.log'), resultFile: path.join(dir, 'update-result.json') };
    /** @type {string[][]} */
    const npmCalls = [];
    const spawnSyncFn = vi.fn((command, args, options) => {
      const [cli, ...rest] = /** @type {string[]} */ (args);
      expect([command, cli]).toEqual(['/n/bin/node', '/n/npm-cli.js']);
      expect(options.shell).toBeUndefined();
      npmCalls.push(rest);
      const sub = rest[0] === 'audit' ? 'audit' : rest.includes('--global') ? 'install-global' : rest[0];
      if (sub === fail) return { status: 1, stdout: '', stderr: 'npm error' };
      if (sub === 'install') writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(lock));
      if (sub === 'audit') return { status: 0, stdout: JSON.stringify(report), stderr: '' };
      if (sub === 'pack') writeFileSync(path.join(rest[rest.indexOf('--pack-destination') + 1], 'stackblitz-query-desktop-0.2.0.tgz'), packed);
      return { status: 0, stdout: '', stderr: '' };
    });
    const spawnFn = vi.fn(() => ({ unref: vi.fn() }));
    const deps = { spawnSyncFn: /** @type {any} */ (spawnSyncFn), spawnFn: /** @type {any} */ (spawnFn), alive: () => false, wait: async () => {}, now: () => new Date('2027-01-05T10:00:00Z'), env: { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' }, tmpdir: dir };
    const result = () => JSON.parse(readFileSync(job.resultFile, 'utf8'));
    return { dir, job, npmCalls, spawnFn, deps, result };
  }

  it('stages, verifies, then installs the very file it verified, and starts the app again', async () => {
    const { dir, job, npmCalls, spawnFn, deps, result } = setup();
    expect(await runUpdate(job, deps)).toBe(true);
    expect(npmCalls.map((call) => call.slice(0, 2).join(' '))).toEqual(['install --ignore-scripts', 'audit signatures', `pack ${packageName}@${version}`, 'install --global']);
    expect(npmCalls[0]).toEqual(['install', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', `${packageName}@${version}`]);
    expect(npmCalls[1]).toEqual(['audit', 'signatures', '--json', '--include-attestations']);
    // The global install is of the packed file, not of a name the registry could answer differently.
    expect(npmCalls[3].at(-1)).toMatch(/packed[\\/]stackblitz-query-desktop-0\.2\.0\.tgz$/);
    // No install scripts, in the staging folder or in the install itself.
    expect(npmCalls[3]).toContain('--ignore-scripts');
    expect(result()).toEqual({ from: '0.1.0', version, ok: true, message: null, at: '2027-01-05T10:00:00.000Z' });
    expect(spawnFn).toHaveBeenCalledWith('/n/bin/node', ['/g/app/bin/query-desktop.js'], expect.objectContaining({ detached: true, env: { PATH: '/bin' } }));
    expect(readFileSync(job.logFile, 'utf8')).toContain('Verified: built by https://github.com/stackblitz/query-new (.github/workflows/release.yml) from commit c0ffee.');
    // The staging folder is gone.
    expect(readdirSync(dir).filter((entry) => entry.startsWith('query-desktop-update-'))).toEqual([]);
  });

  it('installs nothing it could not verify, says why, and starts the old version again', async () => {
    const { job, npmCalls, spawnFn, deps, result } = setup({ report: audit([provenance({ workflow: { repository: 'https://github.com/mallory/query-new' } })]) });
    expect(await runUpdate(job, deps)).toBe(false);
    expect(npmCalls.some((call) => call.includes('--global') || call[0] === 'pack')).toBe(false);
    expect(result()).toMatchObject({ ok: false, message: expect.stringContaining("0.2.0 wasn't installed, because Query couldn't confirm it is this project's release") });
    expect(result().message).toContain('mallory/query-new');
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('installs nothing when the file npm then downloads is not the verified one', async () => {
    const { job, npmCalls, deps, result } = setup({ packed: Buffer.from('swapped after the check') });
    expect(await runUpdate(job, deps)).toBe(false);
    expect(npmCalls.some((call) => call.includes('--global'))).toBe(false);
    expect(result().message).toContain('not the one that was verified');
  });

  it("installs nothing when npm can't check signatures at all, or can't download", async () => {
    const audited = setup({ fail: 'audit', report: undefined });
    expect(await runUpdate(audited.job, audited.deps)).toBe(false);
    expect(audited.npmCalls.some((call) => call.includes('--global'))).toBe(false);
    const offline = setup({ fail: 'install' });
    expect(await runUpdate(offline.job, offline.deps)).toBe(false);
    expect(offline.result().message).toContain("npm couldn't download 0.2.0");
    expect(offline.npmCalls).toHaveLength(1);
  });

  it('reports a failed global install, with where npm said why', async () => {
    const { job, deps, result } = setup({ fail: 'install-global' });
    expect(await runUpdate(job, deps)).toBe(false);
    expect(result()).toMatchObject({ ok: false, message: `npm couldn't install 0.2.0. Its output is in ${job.logFile}.` });
  });

  it("waits for the app to quit, and installs nothing if it doesn't", async () => {
    const { job, npmCalls, deps, result } = setup();
    let checks = 0;
    expect(await runUpdate(job, { ...deps, alive: () => ++checks < 3 })).toBe(true);
    expect(checks).toBe(3);
    const stuck = setup();
    expect(await runUpdate(stuck.job, { ...stuck.deps, alive: () => true, waitMs: 500 })).toBe(false);
    expect(stuck.npmCalls).toEqual([]);
    expect(stuck.result().message).toBe("Query didn't quit, so the update wasn't installed.");
    expect(existsSync(job.resultFile) && result().ok && npmCalls.length === 4).toBe(true);
  });
});
