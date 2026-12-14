import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import DEFAULT_PACKAGES from './packages.json';
import PLOT_PACKAGES from './plot-packages.json';

export interface PythonRunResult {
  stdout: string;
  result: unknown;
  error: string | null;
  duration_ms: number;
  /** With capturePlots: the script's open matplotlib figures, as base64 PNG. */
  images?: string[];
}

export interface PythonRunnerOptions {
  /** Pyodide packages loaded once per worker. Default: src/lib/python/packages.json. */
  packages?: string[];
  /** Wall-clock cap per script; the worker is terminated and rebuilt on breach. */
  timeoutMs?: number;
  /** Cap on the interpreter's memory (its wasm heap), in MB; a script past it fails with a memory error. */
  memoryLimitMb?: number;
  /**
   * Return the figures a script leaves open in matplotlib (rendered with Agg,
   * which draws in memory: nothing reaches the host). Only the paper runner
   * sets it, with matplotlib among its packages.
   */
  capturePlots?: boolean;
}

/** At most this many figures per run, each at most MAX_IMAGE_BASE64_CHARS. */
const MAX_IMAGES = 6;
const MAX_IMAGE_BASE64_CHARS = 6 * 1024 * 1024;

// After a run with capturePlots: every open figure as a base64 PNG, then closed.
const PY_CAPTURE_PLOTS = `
import sys, json
_query_imgs = []
if 'matplotlib.pyplot' in sys.modules:
    import io, base64
    _query_plt = sys.modules['matplotlib.pyplot']
    for _query_n in _query_plt.get_fignums()[:${MAX_IMAGES}]:
        _query_buf = io.BytesIO()
        _query_plt.figure(_query_n).savefig(_query_buf, format='png', dpi=144, bbox_inches='tight')
        _query_imgs.append(base64.b64encode(_query_buf.getvalue()).decode('ascii'))
    _query_plt.close('all')
json.dumps(_query_imgs)
`;

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MEMORY_LIMIT_MB = 1024;
// wasm32 addresses at most 4 GiB, the most Pyodide would grow to on its own.
const MAX_MEMORY_LIMIT_MB = 4096;
// The wasm cap does not cover what Python makes JavaScript allocate outside the
// heap (pyodide.ffi.to_js of a bytes object is a new ArrayBuffer each time).
// A run is stopped once the process grows past the cap plus this much: the
// worker's JavaScript heap, code compiled for imported packages, and another
// runner's worker booting meanwhile. Worker resourceLimits are no substitute:
// a large allocation past them aborts the whole process, not the worker.
const RSS_HEADROOM_MB = 1024;
const MEMORY_CHECK_MS = 100;
const MAX_TENANT_JOBS = 2;
const MAX_PENDING_JOBS = 32;
// Cap on one worker boot (core + wheels), paid once per worker. A dispatched
// job's wait deadline (timeoutMs) still runs through boot, so a call that waits
// on a slow boot fails with a queue-wait error before this cap applies.
const BOOT_TIMEOUT_MS = 120_000;
const MAX_STDOUT_CHARS = 20_000;
// Cap the result before it crosses the thread boundary; the tool layer would
// truncate it at 200k chars anyway, after two more copies.
const MAX_RESULT_CHARS = 200_000;

/** PYODIDE_PACKAGE_CACHE_DIR, or $TMPDIR/pyodide-packages when unset. */
export function resolvePackageCacheDir(raw: string | undefined): string {
  return raw ?? path.join(os.tmpdir(), 'pyodide-packages');
}

/** PYTHON_TIMEOUT_MS is read as a positive integer; anything else is the default. */
export function resolveTimeoutMs(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_TIMEOUT_MS;
}

/** PYTHON_MEMORY_LIMIT_MB is read as a positive integer up to 4096; anything else is the default. */
export function resolveMemoryLimitMb(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n >= 1 && n <= MAX_MEMORY_LIMIT_MB ? Math.floor(n) : DEFAULT_MEMORY_LIMIT_MB;
}

// Boot-time Python: a JSON normalizer for script results. Normalizing on the
// Python side is what lets numpy scalars, pandas objects, datetimes and
// Decimals come out as plain JSON instead of proxies or 0-d arrays.
const PY_PRELUDE = `
import sys, json, math, datetime, decimal, fractions

def _query_normalize(o, depth=0):
    if depth > 50:
        return repr(o)
    if o is None or isinstance(o, (bool, str)):
        return o
    if isinstance(o, int):
        return o if abs(o) <= 2**53 else str(o)
    if isinstance(o, float):
        return o if math.isfinite(o) else ("NaN" if math.isnan(o) else ("Infinity" if o > 0 else "-Infinity"))
    if isinstance(o, dict):
        return {str(k): _query_normalize(v, depth + 1) for k, v in o.items()}
    if isinstance(o, (list, tuple, set, frozenset)):
        return [_query_normalize(v, depth + 1) for v in o]
    if isinstance(o, (datetime.date, datetime.datetime, datetime.time)):
        return o.isoformat()
    if isinstance(o, (decimal.Decimal, fractions.Fraction)):
        return str(o)
    if isinstance(o, (bytes, bytearray)):
        return bytes(o).decode("utf-8", "replace")
    if hasattr(o, "to_dict") and hasattr(o, "columns"):  # DataFrame
        try:
            return _query_normalize(o.to_dict("records"), depth + 1)
        except Exception:
            pass
    if hasattr(o, "tolist") and callable(o.tolist):  # numpy array, Series, Index
        try:
            return _query_normalize(o.tolist(), depth + 1)
        except Exception:
            pass
    if hasattr(o, "item") and callable(o.item):  # numpy / pandas scalars
        try:
            return _query_normalize(o.item(), depth + 1)
        except Exception:
            pass
    return repr(o)

def _query_dumps(o):
    return json.dumps(_query_normalize(o))
`;

// Drops the imported copies of the real pyodide_js. The import system's
// loader for it outlives the module and still holds the API as .jsproxy,
// where gc.get_objects() finds it; loaders are made per import, so clearing
// every one that exists now leaves the shim's future imports alone.
const PY_FORGET_PYODIDE_JS = `
import gc, sys
from _pyodide._importhook import JsLoader
for _m in [m for m in sys.modules if m == 'pyodide_js' or m.startswith('pyodide_js.')]:
    del sys.modules[_m]
for _o in gc.get_objects():
    if isinstance(_o, JsLoader):
        _o.jsproxy = None
`;

// Replaces .constructor on the Function, AsyncFunction, GeneratorFunction and
// AsyncGeneratorFunction prototypes of the realm it runs in. Exported so tests
// can check every kind: Python inside the worker cannot reach all four.
export const LOCK_FUNCTION_CONSTRUCTORS = String.raw`
  for (const fn of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    const proto = Object.getPrototypeOf(fn);
    const name = proto.constructor.name;
    const blocked = { [name]() { throw new Error(name + ' is disabled in the Python sandbox'); } }[name];
    Object.defineProperty(proto, 'constructor', { value: blocked, writable: false, configurable: false });
  }
`;

// Stubs Pyodide's host-path loaders and Emscripten's run_script eval on the
// `py` API object in scope. Exported so tests can run it on a real Pyodide:
// the worker is sloppy-mode code, so a property an upgrade makes read-only
// would keep its original silently.
export const DISABLE_HOST_LOADERS = String.raw`
  const refuse = (name) => () => { throw new Error(name + ' is disabled in the Python sandbox'); };
  py._api.loadBinaryFile = refuse('loadBinaryFile');
  py.loadPackage = refuse('loadPackage');
  py.FS.createPreloadedFile = refuse('createPreloadedFile');
  if (py._module) {
    for (const name of ['asyncLoad', 'FS_createPreloadedFile', '_emscripten_run_script', '_emscripten_run_script_int', '_emscripten_run_script_string']) {
      py._module[name] = refuse(name);
    }
  }
`;

// Replaces, in the wasm import object `imports` in scope, the Emscripten
// imports that reach the host: run_script* and async_run_script eval in
// pyodide.asm.js's scope, which holds require and process; async_load_script
// reads a host file and evals it; async_wget and _wget_data read host files
// (asyncLoad is fs.readFileSync on Node), async_wget2 and _wget2_data request
// a URL through XMLHttpRequest (absent in the worker, so the throw would mark
// Pyodide fatally failed); run_preload_plugins and _data hand a file or bytes to
// FS.createPreloadedFile, whose .so plugin loads a side module without dlopen
// (so past GATE_DLOPEN), and whose refusal stub throws; _emscripten_system,
// behind libc system() and os.system, runs a host shell. C code calls these through the import, which
// no property on py._module reaches, so they must be replaced before the wasm
// is instantiated. Emscripten links side modules (extension .so files)
// against the same object. Exported so tests can run it on a real Pyodide.
export const DISABLE_HOST_IMPORTS = String.raw`
  // Each returns what the call does where the feature is missing (0, or
  // -ENOSYS for system, as Emscripten's own system does outside Node) instead
  // of throwing: a JS exception unwinding through the wasm marks Pyodide
  // fatally failed, and every later run on the worker would fail with it.
  const stubs = {
    emscripten_run_script: () => 0,
    emscripten_run_script_int: () => 0,
    emscripten_run_script_string: () => 0,
    emscripten_async_run_script: () => 0,
    emscripten_async_load_script: () => 0,
    emscripten_async_wget: () => 0,
    emscripten_async_wget_data: () => 0,
    emscripten_async_wget2: () => 0,
    emscripten_async_wget2_data: () => 0,
    // -1 is what it returns for a file that doesn't exist; _data returns void
    // and, like a refused async dlopen, never calls back.
    emscripten_run_preload_plugins: () => -1,
    emscripten_run_preload_plugins_data: () => {},
    _emscripten_system: (command) => (command ? -52 : 0),
  };
  for (const [name, stub] of Object.entries(stubs)) {
    if (imports && imports.env && Object.hasOwn(imports.env, name)) {
      // .sig is what dlsym wraps the import with for a C caller.
      imports.env[name] = Object.assign(stub, { sig: imports.env[name].sig });
    }
  }
`;

// Gates, in the wasm import object `imports` in scope, the two imports behind
// dlopen (sync, and async for emscripten_dlopen*): loading a side module
// evals its __em_js__* and EM_ASM strings in pyodide.asm.js's scope, so a
// crafted .so written to the FS and opened with ctypes.CDLL runs host code.
// A call goes through only if `dlopenAllowed(name)` in scope says so. Refused,
// the sync one fails like a missing file (0: dlopen returns NULL, Python an
// OSError) and the async one never completes: its onerror would reject
// emscripten_dlopen_promise's promise with nothing to handle it, which kills
// the worker, and a throw from either marks Pyodide fatally failed.
const GATE_DLOPEN = String.raw`
  const env = imports && imports.env;
  const allowed = (handle) => {
    // dlopen passes its struct dso, whose name (char[]) starts 36 bytes in.
    if (!env.memory) return false;
    const heap = new Uint8Array(env.memory.buffer);
    const start = (handle >>> 0) + 36;
    const end = heap.indexOf(0, start);
    return end >= 0 && dlopenAllowed(new TextDecoder().decode(heap.subarray(start, end)));
  };
  if (env && Object.hasOwn(env, '_dlopen_js')) {
    const dlopenJs = env._dlopen_js;
    env._dlopen_js = Object.assign((handle) => (allowed(handle) ? dlopenJs(handle) : 0), { sig: dlopenJs.sig });
  }
  if (env && Object.hasOwn(env, '_emscripten_dlopen_js')) {
    const dlopenAsyncJs = env._emscripten_dlopen_js;
    env._emscripten_dlopen_js = Object.assign((handle, onsuccess, onerror, userData) => {
      if (allowed(handle)) dlopenAsyncJs(handle, onsuccess, onerror, userData);
    }, { sig: dlopenAsyncJs.sig });
  }
`;

// Runs inside a worker_threads Worker (eval'd CommonJS), so a hung script can
// be terminated without taking the Next.js event loop with it. One Pyodide
// interpreter per worker, booted on creation; each run gets a fresh globals
// namespace. Protocol: the worker posts {type:'ready'} or {type:'boot-failed'}
// once, then per run streams {type:'stdout', id, line} and finishes with
// {type:'done', id, ...}.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');

async function boot() {
  let loadPyodide;
  try {
    // Resolved here, inside the eval'd string, on purpose: a require.resolve
    // in the host module gets rewritten by the bundler into a module id (the
    // compiled chunk carried 'pyodideEntry: 52185'), which the worker cannot
    // load. Node resolves this against process.cwd(), which has node_modules
    // in dev and in the Docker image (the Dockerfile copies pyodide there).
    ({ loadPyodide } = require('pyodide'));
  } catch (err) {
    throw new Error('Cannot load the pyodide package from ' + process.cwd() +
      ' (the server must start from the app root, where node_modules lives): ' + (err && err.message || err));
  }
  // From Python, ctypes.CDLL(None).system and os.system reach the host shell
  // and ctypes.CDLL(None).emscripten_run_script_int a host-side eval.
  const { instantiate, instantiateStreaming, Memory } = WebAssembly;
  // Boot and loadPackage open the trusted libraries; after that, see below.
  let dlopenAllowed = () => true;
  const disableHostImports = (imports) => { ${DISABLE_HOST_IMPORTS} ${GATE_DLOPEN} };
  WebAssembly.instantiate = (source, imports) => { disableHostImports(imports); return instantiate(source, imports); };
  WebAssembly.instantiateStreaming = (source, imports) => { disableHostImports(imports); return instantiateStreaming(source, imports); };
  // Pyodide makes its heap growable to 4 GiB, all of it taken from the server
  // process, faster than the timeout: bytearray(2 * 10**9) is one call.
  // Capped, growth past the limit fails and Python raises MemoryError.
  const maxPages = workerData.memoryLimitMb * 16;
  WebAssembly.Memory = class extends Memory {
    constructor(descriptor) {
      super({ ...descriptor, maximum: Math.min(descriptor.maximum ?? maxPages, maxPages) });
    }
  };
  let py;
  try {
    py = await loadPyodide({
      packageCacheDir: workerData.packageCacheDir,
      // Python reaches JavaScript through its js module, which is whatever this
      // is. globalThis would hand it require(), process, fetch and loadPyodide,
      // i.e. the whole host: an empty object hands it nothing.
      jsglobals: Object.create(null),
      // Boot-time output (package loading) would otherwise go to the worker's
      // fd-less process.stdout and throw; runs install their own capture.
      stdout: () => {},
      stderr: () => {},
      stdin: () => null,
    });
  } finally {
    WebAssembly.instantiate = instantiate;
    WebAssembly.instantiateStreaming = instantiateStreaming;
    WebAssembly.Memory = Memory;
  }
  if (workerData.packages.length > 0) await py.loadPackage(workerData.packages);
  // From here dlopen only reaches libraries already loaded, which Emscripten
  // hands back from LDSO without reading or evaluating anything: CPython's
  // extension imports pass, a new .so (or a symlink or copy of a loaded one,
  // which Emscripten would load afresh) is refused. Names are normalized the
  // way dlopen keys LDSO; the snapshot is a copy, so nothing a later load
  // adds to LDSO is trusted.
  {
    const { LDSO, PATH } = py._module;
    const trusted = new Set(Object.keys(LDSO.loadedLibsByName));
    dlopenAllowed = (name) => trusted.has(PATH.normalize(name));
  }
  // loadPackage was the last legitimate network use; without fetch micropip
  // cannot download anything (Python loses loadPackage with the shim below).
  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket']) {
    try { delete globalThis[name]; } catch {}
    globalThis[name] = undefined;
  }
  // pyodide_js.FS is the Emscripten FS; NODEFS would mount the host disk.
  for (const name of ['NODEFS', 'PROXYFS', 'WORKERFS', 'IDBFS']) {
    delete py.FS.filesystems[name];
    if (py._module) delete py._module[name];
  }
  py.FS.mount = undefined;
  py.mountNodeFS = undefined;
  // An empty jsglobals is not a sandbox on its own. Every JS function Python
  // can reach (_api.scheduleCallback, anything pyodide.ffi.to_js makes) leads
  // through .constructor to Function / AsyncFunction / ..., which compile
  // source in this worker's realm, where process.getBuiltinModule hands out fs
  // and child_process. Booting was their last legitimate use.
  ${LOCK_FUNCTION_CONSTRUCTORS}
  // Python's pyodide_js module is this whole API: _module (Emscripten, whose
  // _emscripten_run_script* eval in this realm), FS, loadPackage, and the
  // internal loaders that read host paths no matter which properties are
  // stubbed. Swap it for a shim holding only what Pyodide's own Python reads
  // after boot (webloop / asyncio.run read _api.config.enableRunUntilComplete
  // and import _api.scheduleCallback), and drop the imported copies.
  // pyodide._package_loader keeps loadedPackages, a plain name map.
  const plain = (o) => Object.freeze(Object.assign(Object.create(null), o));
  py.unregisterJsModule('pyodide_js');
  py.registerJsModule('pyodide_js', plain({
    _api: plain({
      config: plain({ enableRunUntilComplete: py._api.config.enableRunUntilComplete }),
      scheduleCallback: py._api.scheduleCallback,
    }),
  }));
  py.runPython(${JSON.stringify(PY_FORGET_PYODIDE_JS)});
  // Belt and braces, should another path to the API turn up. These only stop
  // callers that look the property up, not Pyodide's internal references.
  ${DISABLE_HOST_LOADERS}
  py.runPython(${JSON.stringify(PY_PRELUDE)});
  const queryDumps = py.globals.get('_query_dumps');
  // Agg draws into memory; Pyodide's default backend would reach for a browser DOM.
  if (workerData.capturePlots) py.runPython("import os\nos.environ['MPLBACKEND'] = 'agg'");
  return { py, queryDumps };
}

function toPlain(json) {
  if (json === undefined || json === null) return null;
  if (json.length > ${MAX_RESULT_CHARS}) {
    return json.slice(0, ${MAX_RESULT_CHARS}) +
      ' [TRUNCATED: result was ' + json.length.toLocaleString() + ' chars; return less data or aggregate first]';
  }
  return JSON.parse(json);
}

const booting = boot();
booting.then(
  () => parentPort.postMessage({ type: 'ready' }),
  (err) => parentPort.postMessage({ type: 'boot-failed', error: String(err && err.message || err) }),
);

parentPort.on('message', async (msg) => {
  const started = Date.now();
  const done = (result, error, images, outOfMemory) =>
    parentPort.postMessage({ type: 'done', id: msg.id, result, error, images, outOfMemory, duration_ms: Date.now() - started });
  let namespace = null;
  let py = null;
  try {
    const runtime = await booting;
    py = runtime.py;
    const emit = (line) => parentPort.postMessage({ type: 'stdout', id: msg.id, line });
    py.setStdout({ batched: emit });
    py.setStderr({ batched: emit });
    namespace = py.toPy({ input_data: msg.inputData ?? {} });
    py.runPython('result = None', { globals: namespace });
    py.runPython(msg.code, { globals: namespace });
    namespace.set('_query_dumps', runtime.queryDumps);
    const value = toPlain(py.runPython('_query_dumps(result)', { globals: namespace }));
    let images;
    if (workerData.capturePlots) {
      images = JSON.parse(py.runPython(${JSON.stringify(PY_CAPTURE_PLOTS)}, { globals: namespace }))
        .filter((img) => img.length <= ${MAX_IMAGE_BASE64_CHARS});
    }
    done(value, null, images);
  } catch (err) {
    const text = err && err.message ? String(err.message) : String(err);
    done(null, text.length > 4000 ? text.slice(-4000) : text, undefined, !!err && err.type === 'MemoryError');
  } finally {
    if (namespace) namespace.destroy();
  }
});
`;

type WorkerMessage =
  | { type: 'ready' }
  | { type: 'boot-failed'; error: string }
  | { type: 'stdout'; id: string; line: string }
  | { type: 'done'; id: string; result: unknown; error: string | null; duration_ms: number; images?: string[]; outOfMemory?: boolean };

interface PythonWorker {
  worker: Worker;
  ready: Promise<void>;
}

export function createPythonRunner(options: PythonRunnerOptions = {}) {
  const packages = options.packages ?? DEFAULT_PACKAGES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const memoryLimitMb = options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const capturePlots = options.capturePlots === true;
  const outOfMemory = `Python script used too much memory (limit ${memoryLimitMb} MB) and was terminated.`;
  const rssBudget = (memoryLimitMb + RSS_HEADROOM_MB) * 1024 * 1024;
  const packageCacheDir = resolvePackageCacheDir(process.env.PYODIDE_PACKAGE_CACHE_DIR);

  let current: PythonWorker | null = null;
  let disposal = 0;
  // One script at a time, never reusing an interpreter that ran user code;
  // rotate tenants rather than letting one fill a FIFO.
  type Job = {
    code: string;
    inputData?: Record<string, unknown>;
    started: number;
    timer: ReturnType<typeof setTimeout>;
    expired: boolean;
    settled: boolean;
    resolve: (result: PythonRunResult) => void;
  };
  const queues = new Map<string | undefined, Job[]>();
  const tenantJobs = new Map<string | undefined, number>();
  let pending = 0;
  let running = false;

  function release(tenantId: string | undefined): void {
    pending--;
    const left = tenantJobs.get(tenantId)! - 1;
    if (left) tenantJobs.set(tenantId, left);
    else tenantJobs.delete(tenantId);
  }

  function failure(error: string, started = Date.now()): PythonRunResult {
    return { stdout: '', result: null, error, duration_ms: Date.now() - started };
  }

  async function drain(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (queues.size) {
        const [tenantId, jobs] = queues.entries().next().value!;
        const job = jobs.shift()!;
        queues.delete(tenantId);
        // Keep the wait deadline live through worker boot; boot is not execution.
        if (job.expired || Date.now() - job.started >= timeoutMs) {
          clearTimeout(job.timer);
          if (jobs.length) queues.set(tenantId, jobs);
          release(tenantId);
          if (!job.settled) job.resolve(failure(`Python queue wait timed out after ${timeoutMs}ms.`, job.started));
          continue;
        }
        if (jobs.length) queues.set(tenantId, jobs);
        try {
          const result = await runOnce(job.code, job.inputData, () => {
            if (job.expired || Date.now() - job.started >= timeoutMs) return false;
            clearTimeout(job.timer);
            return true;
          });
          if (!job.settled) job.resolve(result);
        } catch (err) {
          if (!job.settled) job.resolve(failure(err instanceof Error ? err.message : String(err), job.started));
        } finally {
          clearTimeout(job.timer);
          release(tenantId);
          // Rotate behind tenants that arrived during this execution, too.
          const remaining = queues.get(tenantId);
          if (remaining) {
            queues.delete(tenantId);
            queues.set(tenantId, remaining);
          }
        }
      }
    } finally {
      running = false;
    }
  }

  function spawn(): PythonWorker {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      // Empty environment: a belt to jsglobals' braces. The app's env holds
      // database and API credentials.
      env: {},
      workerData: { packageCacheDir, packages, capturePlots, memoryLimitMb },
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Python runtime did not boot within ${BOOT_TIMEOUT_MS}ms.`)), BOOT_TIMEOUT_MS);
      const onMessage = (msg: WorkerMessage) => {
        if (msg.type === 'ready') { cleanup(); resolve(); }
        else if (msg.type === 'boot-failed') { cleanup(); reject(new Error(`Python runtime failed to boot: ${msg.error}`)); }
      };
      const onExit = (code: number) => { cleanup(); reject(new Error(`Python worker exited during boot (code ${code}).`)); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const cleanup = () => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('exit', onExit);
        worker.off('error', onError);
      };
      worker.on('message', onMessage);
      worker.on('exit', onExit);
      worker.on('error', onError);
    });
    const handle = { worker, ready };
    // A worker that dies or fails to boot is dropped so the next call rebuilds it.
    ready.catch(() => discard(handle));
    worker.on('exit', () => discard(handle));
    return handle;
  }

  function discard(handle: PythonWorker): void {
    if (current === handle) current = null;
    void handle.worker.terminate();
  }

  function getWorker(): PythonWorker {
    current ??= spawn();
    return current;
  }

  function truncate(stdout: string): string {
    if (stdout.length <= MAX_STDOUT_CHARS) return stdout;
    return stdout.slice(0, MAX_STDOUT_CHARS) +
      `\n[TRUNCATED: stdout was ${stdout.length.toLocaleString()} chars, showing first ${MAX_STDOUT_CHARS.toLocaleString()}]`;
  }

  async function runOnce(code: string, inputData: Record<string, unknown> | undefined, admit: () => boolean): Promise<PythonRunResult> {
    const started = Date.now();
    const handle = getWorker();
    const generation = disposal;
    try {
      await handle.ready;
    } catch (err) {
      discard(handle);
      if (generation === disposal) getWorker();
      return { stdout: '', result: null, error: err instanceof Error ? err.message : String(err), duration_ms: Date.now() - started };
    }
    if (!admit()) return failure(`Python queue wait timed out after ${timeoutMs}ms.`, started);
    const { worker } = handle;
    try {
      return await new Promise((resolve) => {
        const id = randomUUID();
        let stdout = '';
        const finish = (res: Omit<PythonRunResult, 'stdout'>) => {
          clearTimeout(timer);
          clearInterval(watchdog);
          worker.off('message', onMessage);
          worker.off('error', onError);
          worker.off('exit', onExit);
          resolve({ ...res, stdout: truncate(stdout) });
        };
        const timer = setTimeout(() => {
          discard(handle);
          finish({
            result: null,
            error: `Python execution timed out after ${timeoutMs}ms and was terminated.`,
            duration_ms: Date.now() - started,
          });
        }, timeoutMs);
        // The process's RSS, not the worker's: Node has no per-worker reading.
        const baseline = process.memoryUsage.rss();
        const watchdog = setInterval(() => {
          if (process.memoryUsage.rss() - baseline <= rssBudget) return;
          discard(handle);
          finish({ result: null, error: outOfMemory, duration_ms: Date.now() - started });
        }, MEMORY_CHECK_MS);
        const onMessage = (msg: WorkerMessage) => {
          if (!('id' in msg) || msg.id !== id) return;
          if (msg.type === 'stdout') { stdout += msg.line + '\n'; return; }
          const error = msg.outOfMemory ? `${outOfMemory}\n${msg.error}` : msg.error;
          finish({ result: msg.result, error, duration_ms: msg.duration_ms, ...(msg.images?.length && { images: msg.images }) });
        };
        const onError = (err: Error) => {
          discard(handle);
          finish({ result: null, error: `Python worker failed: ${err.message}`, duration_ms: Date.now() - started });
        };
        const onExit = (code: number) => {
          finish({ result: null, error: `Python worker exited with code ${code}.`, duration_ms: Date.now() - started });
        };
        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);
        worker.postMessage({ id, code, inputData });
      });
    } finally {
      // Module attributes and MEMFS package writes cannot be safely reset.
      if (current === handle) current = null;
      await worker.terminate();
      // Preboot a pristine, single-use replacement without delaying this result.
      if (generation === disposal && !current) getWorker();
    }
  }

  return {
    run(code: string, inputData?: Record<string, unknown>, tenantId?: string): Promise<PythonRunResult> {
      if ((tenantJobs.get(tenantId) ?? 0) >= MAX_TENANT_JOBS) {
        return Promise.resolve(failure(`Python tenant limit reached (${MAX_TENANT_JOBS} queued or running jobs).`));
      }
      if (pending >= MAX_PENDING_JOBS) {
        return Promise.resolve(failure(`Python runner capacity reached (${MAX_PENDING_JOBS} queued or running jobs).`));
      }
      pending++;
      tenantJobs.set(tenantId, (tenantJobs.get(tenantId) ?? 0) + 1);
      return new Promise((resolve) => {
        const started = Date.now();
        const job: Job = {
          code, inputData, started, resolve, expired: false, settled: false,
          timer: setTimeout(() => {
            job.expired = true;
            if (!job.settled) {
              job.settled = true;
              resolve(failure(`Python queue wait timed out after ${timeoutMs}ms.`, started));
            }
            const jobs = queues.get(tenantId);
            if (!jobs) return;
            const index = jobs.indexOf(job);
            if (index < 0) return;
            jobs.splice(index, 1);
            if (!jobs.length) queues.delete(tenantId);
            release(tenantId);
          }, timeoutMs),
        };
        const jobs = queues.get(tenantId) ?? [];
        jobs.push(job);
        queues.set(tenantId, jobs);
        void drain();
      });
    },
    async dispose(): Promise<void> {
      disposal++;
      const handle = current;
      current = null;
      if (handle) await handle.worker.terminate();
    },
  };
}

let defaultRunner: ReturnType<typeof createPythonRunner> | null = null;

/** Process-wide runner used by the execute_python tool. */
export function runPython(code: string, inputData?: Record<string, unknown>, tenantId?: string): Promise<PythonRunResult> {
  defaultRunner ??= createPythonRunner({
    timeoutMs: resolveTimeoutMs(process.env.PYTHON_TIMEOUT_MS),
    memoryLimitMb: resolveMemoryLimitMb(process.env.PYTHON_MEMORY_LIMIT_MB),
  });
  return defaultRunner.run(code, inputData, tenantId);
}

type PythonRunner = Pick<ReturnType<typeof createPythonRunner>, 'run' | 'dispose'>;

/**
 * A runner booted on first use and disposed once `idleMs` pass with nothing
 * running or queued; the next call boots a new one.
 */
export function idleDisposedRunner(create: () => PythonRunner, idleMs: number): PythonRunner['run'] {
  let runner: PythonRunner | null = null;
  let pending = 0;
  let idle: ReturnType<typeof setTimeout> | null = null;
  return (code, inputData, tenantId) => {
    if (idle) clearTimeout(idle);
    idle = null;
    const current = (runner ??= create());
    pending++;
    return current.run(code, inputData, tenantId).finally(() => {
      if (--pending > 0) return;
      idle = setTimeout(() => {
        idle = null;
        if (runner !== current) return;
        runner = null;
        void current.dispose();
      }, idleMs);
      idle.unref?.();
    });
  };
}

/** The warm plotting interpreter holds ~370 MB resident; release it after this long unused. */
const PLOT_IDLE_MS = 10 * 60_000;

/**
 * execute_python in a paper run: its own worker, booted on first use, with
 * matplotlib, returning the figures a script draws. Chat's worker is untouched.
 */
export const runPythonWithPlots = idleDisposedRunner(
  () =>
    createPythonRunner({
      packages: [...DEFAULT_PACKAGES, ...PLOT_PACKAGES],
      timeoutMs: resolveTimeoutMs(process.env.PYTHON_TIMEOUT_MS),
      memoryLimitMb: resolveMemoryLimitMb(process.env.PYTHON_MEMORY_LIMIT_MB),
      capturePlots: true,
    }),
  PLOT_IDLE_MS,
);
