import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

  it("refuses a bundle that carries more than one thing npm's verifier could have used: the name must come from the one it checked", () => {
    const mallory = certificate('https://github.com/mallory/query-new/.github/workflows/release.yml@refs/heads/main');
    const release = { rawBytes: releaseCertificate };
    // Signed with mallory's certificate (npm's verifier reads the chain first), with the release's own copied in beside it.
    const both = provenance({ signedWith: { x509CertificateChain: { certificates: [{ rawBytes: mallory }] }, certificate: release } });
    expect(() => verify(audit([both]))).toThrow('was signed by an unknown signer');
    // And the other way round, and with a key beside a certificate.
    for (const signedWith of [{ certificate: { rawBytes: mallory }, x509CertificateChain: { certificates: [release] } }, { publicKey: { hint: 'a key' }, certificate: release }, { publicKey: { hint: 'a key' }, x509CertificateChain: { certificates: [release] } }]) {
      expect(() => verify(audit([provenance({ signedWith })]))).toThrow('was signed by an unknown signer');
    }
    // A plain signature beside the statement: which of the two was verified is open, so neither counts.
    const signed = provenance();
    const twoContents = { ...signed, bundle: { ...signed.bundle, messageSignature: { signature: 'AAAA' } } };
    expect(() => verify(audit([twoContents]))).toThrow('has no build provenance');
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
    const job = { parentPid: 4242, npm: { node: '/n/bin/node', cli: '/n/npm-cli.js' }, packageName, from: '0.1.0', version, bin: '/g/app/bin/query-desktop.js', logFile: path.join(dir, 'update.log'), resultFile: path.join(dir, 'update-result.json'), workDir: path.join(dir, 'temp') };
    /** @type {string[][]} */
    const npmCalls = [];
    /** @type {string[]} */
    const cwds = [];
    let failures = 0;
    const spawnSyncFn = vi.fn((command, args, options) => {
      const [cli, ...rest] = /** @type {string[]} */ (args);
      expect([command, cli]).toEqual(['/n/bin/node', '/n/npm-cli.js']);
      expect(options.shell).toBeUndefined();
      npmCalls.push(rest);
      cwds.push(options.cwd);
      const sub = rest[0] === 'audit' ? 'audit' : rest.includes('--global') ? 'install-global' : rest[0];
      // 'ci-once': the first try only.
      if (sub === fail || (fail === 'ci-once' && sub === 'ci' && failures++ === 0)) return { status: 1, stdout: '', stderr: 'npm error' };
      if (sub === 'install') writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(lock));
      if (sub === 'audit') return { status: 0, stdout: JSON.stringify(report), stderr: '' };
      if (sub === 'pack') writeFileSync(path.join(rest[rest.indexOf('--pack-destination') + 1], 'stackblitz-query-desktop-0.2.0.tgz'), packed);
      return { status: 0, stdout: '', stderr: '' };
    });
    const spawnFn = vi.fn(() => ({ unref: vi.fn() }));
    const deps = { spawnSyncFn: /** @type {any} */ (spawnSyncFn), spawnFn: /** @type {any} */ (spawnFn), alive: () => false, wait: async () => {}, now: () => new Date('2027-01-05T10:00:00Z'), env: { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' } };
    const result = () => JSON.parse(readFileSync(job.resultFile, 'utf8'));
    return { dir, job, npmCalls, cwds, spawnFn, deps, result };
  }

  it('stages, verifies, then installs the very file it verified, and starts the app again', async () => {
    const { job, npmCalls, cwds, spawnFn, deps, result } = setup();
    expect(await runUpdate(job, deps)).toBe(true);
    expect(npmCalls.map((call) => call.slice(0, 2).join(' '))).toEqual(['install --ignore-scripts', 'audit signatures', `pack ${packageName}@${version}`, 'install --global', 'ci --ignore-scripts']);
    expect(npmCalls[0]).toEqual(['install', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', `${packageName}@${version}`]);
    expect(npmCalls[1]).toEqual(['audit', 'signatures', '--json', '--include-attestations']);
    // The global install is of the packed file, not of a name the registry could answer differently.
    expect(npmCalls[3].at(-1)).toMatch(/packed[\\/]stackblitz-query-desktop-0\.2\.0\.tgz$/);
    // No install scripts, in the staging folder or in the install itself.
    expect(npmCalls[3]).toContain('--ignore-scripts');
    // A file install takes the newest dependencies in range; `npm ci` in the installed package makes them the pinned ones.
    expect(npmCalls[4]).toEqual(['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund']);
    expect(cwds[4]).toBe(path.dirname(path.dirname(job.bin)));
    // npm runs in folders of the user's own: its staging folder for the registry, the installed package for its dependencies.
    expect(cwds.slice(0, 3).every((cwd) => cwd.startsWith(job.workDir) && path.basename(cwd) === 'stage'), cwds.join()).toBe(true);
    expect(result()).toEqual({ from: '0.1.0', version, ok: true, message: null, at: '2027-01-05T10:00:00.000Z' });
    expect(spawnFn).toHaveBeenCalledWith('/n/bin/node', ['/g/app/bin/query-desktop.js'], expect.objectContaining({ detached: true, env: { PATH: '/bin' } }));
    expect(readFileSync(job.logFile, 'utf8')).toContain('Verified: built by https://github.com/stackblitz/query-new (.github/workflows/release.yml) from commit c0ffee.');
    // The staging folder is gone.
    expect(readdirSync(job.workDir)).toEqual([]);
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

  it('says so, and how to finish, when the pinned dependencies could not be installed; one failure is tried again', async () => {
    const { job, npmCalls, deps, result } = setup({ fail: 'ci' });
    expect(await runUpdate(job, deps)).toBe(false);
    expect(npmCalls.filter((call) => call[0] === 'ci')).toHaveLength(2);
    expect(result()).toMatchObject({ ok: false, message: '0.2.0 was installed, but not with the exact dependencies it was tested with. To finish, quit Query and run: npm i -g @stackblitz/query-desktop@0.2.0' });
    const flaky = setup({ fail: 'ci-once' });
    expect(await runUpdate(flaky.job, flaky.deps)).toBe(true);
    expect(flaky.npmCalls.filter((call) => call[0] === 'ci')).toHaveLength(2);
  });

  it('starts the app again, and says why, whatever stops the update', async () => {
    const { dir, job, npmCalls, spawnFn, deps, result } = setup();
    // Its folder can't be made: a file is in the way.
    writeFileSync(path.join(dir, 'in-the-way'), '');
    expect(await runUpdate({ ...job, workDir: path.join(dir, 'in-the-way', 'temp') }, deps)).toBe(false);
    expect(npmCalls).toEqual([]);
    expect(result()).toMatchObject({ ok: false, message: expect.stringContaining('The update to 0.2.0 stopped:') });
    expect(spawnFn).toHaveBeenCalledWith('/n/bin/node', ['/g/app/bin/query-desktop.js'], expect.objectContaining({ detached: true }));
    expect(readFileSync(job.logFile, 'utf8')).toContain('The update stopped:');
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
    expect(existsSync(job.resultFile) && result().ok && npmCalls.length === 5).toBe(true);
  });
});

describe('runUpdate, when npm itself fails', () => {
  /** @type {string[]} */
  const dirs = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it("installs nothing when npm can't be started, and logs why", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-update-'));
    dirs.push(dir);
    const job = { parentPid: 4242, npm: { node: '/n/bin/node', cli: '/n/npm-cli.js' }, packageName, from: '0.1.0', version, bin: '/g/app/bin/query-desktop.js', logFile: path.join(dir, 'update.log'), resultFile: path.join(dir, 'update-result.json'), workDir: path.join(dir, 'temp') };
    const spawnSyncFn = /** @type {any} */ (vi.fn(() => ({ error: new Error('spawn /n/bin/node ENOENT'), status: null, stdout: null, stderr: null })));
    const spawnFn = /** @type {any} */ (vi.fn(() => ({ unref: vi.fn() })));
    expect(await runUpdate(job, { spawnSyncFn, spawnFn, alive: () => false, wait: async () => {} })).toBe(false);
    expect(readFileSync(job.logFile, 'utf8')).toContain('spawn /n/bin/node ENOENT');
    expect(JSON.parse(readFileSync(job.resultFile, 'utf8'))).toMatchObject({ ok: false, message: expect.stringContaining("npm couldn't download 0.2.0") });
    // The version it had is started again.
    expect(spawnFn).toHaveBeenCalledWith('/n/bin/node', ['/g/app/bin/query-desktop.js'], expect.objectContaining({ detached: true }));
  });

  it("reads a report it can't parse as no verification, whatever npm's exit code says", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-update-'));
    dirs.push(dir);
    const job = { parentPid: 4242, npm: { node: '/n/bin/node', cli: '/n/npm-cli.js' }, packageName, from: '0.1.0', version, bin: '/g/app/bin/query-desktop.js', logFile: path.join(dir, 'update.log'), resultFile: path.join(dir, 'update-result.json'), workDir: path.join(dir, 'temp') };
    /** @type {string[][]} */
    const calls = [];
    const spawnSyncFn = /** @type {any} */ (
      vi.fn((_command, args, options) => {
        const rest = args.slice(1);
        calls.push(rest);
        if (rest[0] === 'install') writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(lock));
        // npm exits 0 but prints a warning, not a report.
        return { status: 0, stdout: rest[0] === 'audit' ? 'npm warn something\n' : '', stderr: '' };
      })
    );
    expect(await runUpdate(job, { spawnSyncFn, spawnFn: /** @type {any} */ (vi.fn(() => ({ unref: vi.fn() }))), alive: () => false, wait: async () => {} })).toBe(false);
    expect(calls.some((call) => call.includes('--global') || call[0] === 'pack')).toBe(false);
    expect(JSON.parse(readFileSync(job.resultFile, 'utf8')).message).toContain('npm printed no verification report.');
  });
});

// The helper as the app starts it: a copy of the file, run by Node as a process of its own, with a job
// file. npm is a script that plays npm's part; everything else (waiting for the app to quit, the files,
// starting the app again, clearing up after itself) is real.
describe('the update helper, as a process', () => {
  /** @type {string[]} */
  const dirs = [];
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  afterEach(() => {
    children.splice(0).forEach((child) => child.kill('SIGKILL'));
    dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  });

  const FAKE_NPM = `
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_NPM_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'npm-calls.log'), JSON.stringify({ args, cwd: process.cwd(), runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }) + '\\n');
if (args[0] === 'install' && !args.includes('--global')) fs.copyFileSync(path.join(dir, 'lock.json'), path.join(process.cwd(), 'package-lock.json'));
if (args[0] === 'audit') process.stdout.write(fs.readFileSync(path.join(dir, 'audit.json')));
if (args[0] === 'pack') fs.copyFileSync(path.join(dir, 'release.tgz'), path.join(args[args.indexOf('--pack-destination') + 1], 'stackblitz-query-desktop-0.2.0.tgz'));
if (args[0] === 'install' && args.includes('--global')) fs.copyFileSync(args.at(-1), path.join(dir, 'installed.tgz'));
if (args[0] === 'ci') fs.writeFileSync(path.join(dir, 'pinned-in.txt'), process.cwd());
`;
  const FAKE_APP = `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(path.join(process.env.FAKE_NPM_DIR, 'relaunched.json'), JSON.stringify({ args: process.argv.slice(2), runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }));
`;

  /** @param {unknown} report */
  async function runHelper(report) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-helper-'));
    dirs.push(dir);
    const temp = path.join(dir, 'temp');
    const work = path.join(dir, 'work');
    for (const folder of [temp, work, path.join(dir, 'app', 'bin')]) mkdirSync(folder, { recursive: true });
    const cli = path.join(dir, 'npm-cli.js');
    writeFileSync(cli, FAKE_NPM);
    writeFileSync(path.join(dir, 'lock.json'), JSON.stringify(lock));
    writeFileSync(path.join(dir, 'audit.json'), JSON.stringify(report));
    writeFileSync(path.join(dir, 'release.tgz'), TARBALL);
    const bin = path.join(dir, 'app', 'bin', 'query-desktop.js');
    writeFileSync(bin, FAKE_APP);
    writeFileSync(path.join(dir, 'app', 'package.json'), '{}');
    // The app that is quitting: the helper waits for this process to be gone.
    const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(app);
    const job = { parentPid: app.pid, npm: { node: process.execPath, cli }, packageName, from: '0.1.0', version, bin, logFile: path.join(dir, 'update.log'), resultFile: path.join(dir, 'update-result.json'), workDir: temp };
    const helper = path.join(work, 'update-helper.mjs');
    copyFileSync(fileURLToPath(new URL('./update-helper.mjs', import.meta.url)), helper);
    const jobFile = path.join(work, 'job.json');
    writeFileSync(jobFile, JSON.stringify(job));
    const env = { ...process.env, FAKE_NPM_DIR: dir, ELECTRON_RUN_AS_NODE: '1', TMPDIR: temp, TMP: temp, TEMP: temp };
    const child = spawn(process.execPath, [helper, jobFile], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    // It waits while the app is still there, and has asked npm for nothing.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(existsSync(path.join(dir, 'npm-calls.log')), output).toBe(false);
    expect(existsSync(job.resultFile)).toBe(false);
    app.kill('SIGKILL');
    expect(await exited, output).toBe(0);
    const read = (/** @type {string} */ name) => readFileSync(path.join(dir, name), 'utf8');
    const calls = existsSync(path.join(dir, 'npm-calls.log')) ? read('npm-calls.log').trim().split('\n').map((line) => JSON.parse(line)) : [];
    // The app it starts again is detached: wait for it to have run.
    await vi.waitFor(() => expect(existsSync(path.join(dir, 'relaunched.json'))).toBe(true), { timeout: 10_000 });
    return { dir, temp, work, job, calls, result: JSON.parse(read('update-result.json')), log: read('update.log'), relaunched: JSON.parse(read('relaunched.json')) };
  }

  it('waits for the app to quit, verifies, installs the file it verified, starts the app again and clears up', async () => {
    const { dir, temp, work, calls, result, log, relaunched } = await runHelper(audit());
    expect(result).toMatchObject({ from: '0.1.0', version, ok: true, message: null });
    expect(calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual(['install --ignore-scripts', 'audit signatures', `pack ${packageName}@${version}`, 'install --global', 'ci --ignore-scripts']);
    // The pinned dependencies go into the installed package itself.
    expect(realpathSync(readFileSync(path.join(dir, 'pinned-in.txt'), 'utf8'))).toBe(realpathSync(path.join(dir, 'app')));
    // npm runs as plain Node, in the staging folder for the first two, and never through a shell.
    expect(calls.every((call) => call.runAsNode === null)).toBe(true);
    expect(path.basename(calls[0].cwd)).toBe('stage');
    expect(calls[0].cwd).toBe(calls[1].cwd);
    expect(readFileSync(path.join(dir, 'installed.tgz')).equals(TARBALL)).toBe(true);
    expect(log).toContain('Verified: built by https://github.com/stackblitz/query-new (.github/workflows/release.yml) from commit c0ffee.');
    expect(log).toContain('Installed 0.2.0; started it.');
    expect(relaunched).toEqual({ args: [], runAsNode: null });
    // Nothing left behind: its staging folder, and the folder the app made for it and its job.
    expect(readdirSync(temp)).toEqual([]);
    await vi.waitFor(() => expect(existsSync(work)).toBe(false), { timeout: 5_000 });
  }, 30_000);

  it('installs nothing it could not tie to this project, says why, and starts the version it had', async () => {
    const mallory = 'https://github.com/mallory/query-new/.github/workflows/release.yml@refs/heads/main';
    const { dir, calls, result, log, relaunched } = await runHelper(audit([publish, provenance({ signedWith: { certificate: { rawBytes: certificate(mallory) } } })]));
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining(`was signed by ${mallory}`) });
    expect(calls.map((call) => call.args[0])).toEqual(['install', 'audit']);
    expect(existsSync(path.join(dir, 'installed.tgz'))).toBe(false);
    expect(log).toContain('Not verified:');
    expect(log).toContain('Started the installed version again.');
    expect(relaunched.args).toEqual([]);
  }, 30_000);
});
