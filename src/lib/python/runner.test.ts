import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { loadPyodide } from 'pyodide';
import { describe, it, expect, vi, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import DEFAULT_PACKAGES from './packages.json';
import { createPythonRunner, DISABLE_HOST_IMPORTS, DISABLE_HOST_LOADERS, LOCK_FUNCTION_CONSTRUCTORS, resolvePackageCacheDir } from './runner';

// Core Pyodide loads from node_modules (no network). `packages: []` skips the
// pandas/numpy/scipy wheels for the fast tests; the default-packages suite at
// the end is opt-in (PYODIDE_PACKAGE_TESTS=1) and needs a prefilled cache.
const runner = createPythonRunner({ packages: [] });
const quick = createPythonRunner({ packages: [], timeoutMs: 1_500 });

// Boot counts against `quick`'s 1.5s wait deadline and can outlast it on a
// busy machine. A queue-wait timeout leaves the booting worker in place
// unused, so retrying reaches it once it is ready; nothing has run yet.
async function runPastBoot(r: typeof quick, code: string) {
  for (;;) {
    const res = await r.run(code);
    if (!res.error?.startsWith('Python queue wait timed out')) return res;
  }
}

// Lists every JsProxy that exposes a Pyodide API, _api, Emscripten module or
// FS member and is held by an object the garbage collector tracks (modules'
// dicts, sys.modules, import loaders and specs, ...), by holder type.
// JsProxy objects are not tracked themselves, so they are found as values.
const SCAN_JS_REFERENCES = [
  'import gc',
  'from pyodide.ffi import JsProxy',
  'markers = ["_module", "_api", "FS", "loadPackage", "loadBinaryFile", "_emscripten_run_script", "createPreloadedFile", "filesystems", "runPython"]',
  'def exposes(v):',
  '    return [m for m in markers if hasattr(v, m) and not (m == "_api" and sorted(v._api.object_keys()) == ["config", "scheduleCallback"])]',
  'def held(o):',
  '    if isinstance(o, dict):',
  '        return list(o.values())',
  '    if isinstance(o, (list, tuple, set, frozenset)):',
  '        return list(o)',
  '    d = getattr(o, "__dict__", None)',
  '    return list(d.values()) if isinstance(d, dict) else []',
  'hits = set()',
  'for o in gc.get_objects():',
  '    try:',
  '        values = held(o)',
  '    except Exception:',
  '        continue',
  '    for v in values:',
  '        if isinstance(v, JsProxy):',
  '            found = exposes(v)',
  '            if found:',
  '                hits.add(type(o).__name__ + ": " + ",".join(found))',
  'result = sorted(hits)',
].join('\n');

const CONSTRUCTOR_KINDS = ['Function', 'AsyncFunction', 'GeneratorFunction', 'AsyncGeneratorFunction'];

// One function of each kind, from a fresh realm with the lock applied.
function lockedRealm(): Record<string, { constructor: (src: string) => unknown }> {
  const context = vm.createContext({});
  vm.runInContext(LOCK_FUNCTION_CONSTRUCTORS, context);
  return vm.runInContext(`({
    Function: function () {},
    AsyncFunction: async function () {},
    GeneratorFunction: function* () {},
    AsyncGeneratorFunction: async function* () {},
  })`, context);
}

// Emscripten's emscripten_run_script* eval a C string in the worker, where
// require is in scope; ctypes calls the wasm import, not py._module's copy.
function callRunScript(name: string, restype: string, script: string): string {
  return [
    'import ctypes',
    `f = ctypes.CDLL(None).${name}`,
    'f.argtypes = [ctypes.c_char_p]',
    `f.restype = ${restype}`,
    `result = f(b${JSON.stringify(script)})`,
  ].join('\n');
}

// Calls emscripten_async_wget2 (url, file, ...) or _wget2_data (url, ...)
// from C with no callbacks; result is the request handle it returns.
function callWget2(name: string, url: string, file = '/tmp/qn-wget2-copy'): string {
  const isData = name.endsWith('_data');
  return [
    'import ctypes',
    `f = ctypes.CDLL(None).${name}`,
    isData
      ? 'f.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]'
      : 'f.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]',
    'f.restype = ctypes.c_int',
    isData
      ? `result = f(b${JSON.stringify(url)}, b"GET", b"", None, 1, None, None, None)`
      : `result = f(b${JSON.stringify(url)}, b${JSON.stringify(file)}, b"GET", b"", None, None, None, None)`,
  ].join('\n');
}

// A minimal Emscripten side module, the bytes of a .so Python could write: a
// dylink.0 section (first, as the loader requires) sized for one data segment,
// which env.__memory_base relocates into the main memory, holding an
// __em_js__probe string and/or an EM_ASM block, exported as i32 globals the
// loader relocates by the same base. On load the loader evals both in
// pyodide.asm.js's scope; `${body};` and `{ ${body} }` are broken out of so
// `effect` runs at load, without the module ever being called.
function sideModule(route: 'em_js' | 'em_asm', effect: string): number[] {
  const uleb = (n: number) => { const out = []; do { out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0)); n >>>= 7; } while (n); return out; };
  // i32.const takes signed LEB128: 64..127 needs two bytes.
  const sleb = (n: number) => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n === 0 && !(b & 0x40)) return [...out, b]; out.push(b | 0x80); } };
  const name = (s: string) => { const b = [...Buffer.from(s)]; return [...uleb(b.length), ...b]; };
  const vec = (items: number[][]) => [...uleb(items.length), ...items.flat()];
  const section = (id: number, body: number[]) => [id, ...uleb(body.length), ...body];
  const text = route === 'em_js' ? `(void)<::>0, ${effect}` : `}, ${effect}, () => {`;
  const data = [...Buffer.from(text), 0];
  const globals: [string, number][] = route === 'em_js'
    ? [['__em_js__probe', 0]]
    : [['__start_em_asm', 0], ['__stop_em_asm', data.length]];
  const memInfo = [...uleb(data.length), 0, 0, 0];
  return [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(0, [...name('dylink.0'), 1, ...uleb(memInfo.length), ...memInfo]),
    ...section(2, vec([[...name('env'), ...name('memory'), 2, 0, 0], [...name('env'), ...name('__memory_base'), 3, 0x7f, 0]])),
    ...section(6, vec(globals.map(([, offset]) => [0x7f, 0, 0x41, ...sleb(offset), 0x0b]))),
    ...section(7, vec(globals.map(([sym], i) => [...name(sym), 3, i + 1]))),
    ...section(11, vec([[0, 0x23, 0, 0x0b, ...uleb(data.length), ...data]])),
  ];
}

// JavaScript that leaves `marker` on the host disk if it runs.
const writeMarker = (marker: string) => `process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "ran")`;

const require = createRequire(import.meta.url);

// Files the default packages and their dependencies need that are not in the
// runner's package cache; Pyodide would fetch these from its CDN.
function uncachedWheels(): string[] {
  const lock = require('pyodide/pyodide-lock.json') as {
    packages: Record<string, { file_name: string; depends: string[] }>;
  };
  const needed = new Set<string>();
  const pending = [...DEFAULT_PACKAGES];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (needed.has(name)) continue;
    needed.add(name);
    pending.push(...lock.packages[name].depends);
  }
  const cacheDir = resolvePackageCacheDir(process.env.PYODIDE_PACKAGE_CACHE_DIR);
  return [...needed].map((name) => lock.packages[name].file_name).filter((file) => !existsSync(path.join(cacheDir, file)));
}

afterAll(async () => {
  await runner.dispose();
  await quick.dispose();
});

describe('python runner', () => {
  it('captures stdout and returns `result` as plain JSON', async () => {
    const res = await runner.run('print("hi")\nresult = {"n": input_data["x"] * 2, "big": 2**60}', { x: 21 });
    expect(res.error).toBeNull();
    expect(res.stdout).toBe('hi\n');
    expect(res.result).toEqual({ n: 42, big: '1152921504606846976' });
    expect(res.duration_ms).toBeGreaterThanOrEqual(0);
  }, 30_000);

  it('returns null when `result` is never assigned', async () => {
    const res = await runner.run('x = 1');
    expect(res.error).toBeNull();
    expect(res.result).toBeNull();
  }, 30_000);

  it('surfaces Python exceptions as error text', async () => {
    const res = await runner.run('print("before")\n1 / 0');
    expect(res.error).toMatch(/ZeroDivisionError/);
    expect(res.stdout).toBe('before\n');
    expect(res.result).toBeNull();
  }, 30_000);

  it('falls back to repr for results that are not JSON-convertible', async () => {
    const res = await runner.run('class Thing:\n    pass\nresult = Thing()');
    expect(res.error).toBeNull();
    expect(typeof res.result).toBe('string');
    expect(res.result).toContain('Thing');
  }, 30_000);

  it('exposes no host globals to Python: no require, process, fetch, or loadPyodide', async () => {
    const res = await runner.run(
      'import js\nresult = {n: getattr(js, n, None) is None for n in ["require", "process", "fetch", "XMLHttpRequest", "WebSocket", "loadPyodide", "globalThis"]}',
    );
    expect(res.error).toBeNull();
    expect(res.result).toEqual({ require: true, process: true, fetch: true, XMLHttpRequest: true, WebSocket: true, loadPyodide: true, globalThis: true });
  }, 30_000);

  it('gives Python a pyodide_js shim instead of the Pyodide API', async () => {
    // The real module carried _module (Emscripten: _emscripten_run_script*
    // eval in the worker), FS, loadPackage and the host-path loaders.
    const res = await runner.run([
      'import pyodide_js',
      'api = pyodide_js._api',
      'gone = ["constructor", "_module", "FS", "loadPackage", "loadPackagesFromImports", "mountNodeFS", "registerJsModule", "runPython", "pyimport", "globals", "setStdout", "version"]',
      'api_gone = ["loadBinaryFile", "loadDynlib", "package_loader", "public_api", "runtimeEnv"]',
      'result = {',
      '    "top": sorted(n for n in gone if hasattr(pyodide_js, n)),',
      '    "api": sorted(n for n in api_gone if hasattr(api, n)),',
      '    "api_keys": sorted(api.object_keys()),',
      '    "config_keys": sorted(api.config.object_keys()),',
      '}',
    ].join('\n'));
    expect(res.error).toBeNull();
    expect(res.result).toEqual({ top: [], api: [], api_keys: ['config', 'scheduleCallback'], config_keys: ['enableRunUntilComplete'] });
  }, 30_000);

  it('leaves no Pyodide API object reachable from any Python object', async () => {
    // Modules that imported from pyodide_js at boot keep what they took, and
    // the import loader of the real pyodide_js outlives it; none of it may be
    // the API, its _api, the Emscripten module or FS.
    const res = await runner.run(SCAN_JS_REFERENCES);
    expect(res.error).toBeNull();
    expect(res.result).toEqual([]);
  }, 30_000);

  // Any JS function Python holds leads to Function through .constructor; the
  // code it compiles runs in the worker's realm, which has process.
  it.each([
    ['a JS function', 'pyodide_js._api.scheduleCallback.constructor'],
    ['a to_js proxy', 'to_js({}).constructor.constructor'],
    ['a function prototype', 'to_js({}).constructor.getPrototypeOf(pyodide_js._api.scheduleCallback).constructor'],
  ])('cannot compile JavaScript through the Function constructor of %s', async (_route, expression) => {
    const res = await runner.run([
      'import pyodide_js',
      'from pyodide.ffi import to_js',
      'try:',
      `    result = str(${expression}("return typeof process")())`,
      'except Exception as e:',
      '    result = str(e)',
    ].join('\n'));
    expect(res.error).toBeNull();
    expect(res.result).toContain('Function is disabled in the Python sandbox');
  }, 30_000);

  it('cannot eval JavaScript from C through emscripten_run_script_int', async () => {
    const res = await runner.run(callRunScript('emscripten_run_script_int', 'ctypes.c_int', '40 + 2'));
    expect(res.error).toBeNull();
    expect(res.result).toBe(0);
  }, 30_000);

  it('cannot eval JavaScript from C through emscripten_run_script_string', async () => {
    const res = await runner.run(callRunScript('emscripten_run_script_string', 'ctypes.c_char_p', '"ran"'));
    expect(res.error).toBeNull();
    expect(res.result).toBeNull();
  }, 30_000);

  it('cannot eval JavaScript from C through emscripten_run_script', async () => {
    // Evaluated, the throw would surface as the run's error.
    const res = await runner.run(callRunScript('emscripten_run_script', 'None', 'throw new Error("ran")'));
    expect(res.error).toBeNull();
  }, 30_000);

  // Its own core-only worker, so a regression that poisons the worker fails
  // only this case, not the later tests sharing `runner`.
  it('keeps the worker usable after a script calls emscripten_run_script', async () => {
    const own = createPythonRunner({ packages: [] });
    try {
      await own.run(callRunScript('emscripten_run_script_int', 'ctypes.c_int', '1'));
      const res = await own.run('result = 1 + 1');
      expect(res.error).toBeNull();
      expect(res.result).toBe(2);
    } finally {
      await own.dispose();
    }
  }, 30_000);

  // Unstubbed, both throw in the worker (no XMLHttpRequest), which marks
  // Pyodide fatally failed for every later run on that worker. Each case gets
  // its own core-only worker (no packages, so nothing is downloaded) so a
  // regression fails only the case that poisoned it.
  it.each(['emscripten_async_wget2', 'emscripten_async_wget2_data'])('keeps the worker usable after a script calls %s from C', async (name) => {
    const own = createPythonRunner({ packages: [] });
    try {
      const res = await own.run(callWget2(name, '/etc/passwd'));
      expect(res.error).toBeNull();
      expect(res.result).toBe(0);
      const next = await own.run('result = 1 + 1');
      expect(next.error).toBeNull();
      expect(next.result).toBe(2);
    } finally {
      await own.dispose();
    }
  }, 30_000);

  describe('host shell', () => {
    // A command that would leave a file on the host if a shell ran it.
    let dir: string;
    let marker: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'qn-python-system-'));
      marker = path.join(dir, 'ran');
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('cannot run a host shell command through libc system() from ctypes', async () => {
      const res = await runner.run([
        'import ctypes',
        'f = ctypes.CDLL(None).system',
        'f.argtypes = [ctypes.c_char_p]',
        'f.restype = ctypes.c_int',
        `result = f(b${JSON.stringify(`echo ran > ${marker}`)})`,
      ].join('\n'));
      expect(res.error).toBeNull();
      expect(res.result).toBe(-1);
      expect(existsSync(marker)).toBe(false);
    }, 30_000);

    it('cannot run a host shell command through os.system', async () => {
      const res = await runner.run(`import os\nresult = os.system(${JSON.stringify(`echo ran > ${marker}`)})`);
      expect(res.error).toBeNull();
      expect(res.result).toBe(-1);
      expect(existsSync(marker)).toBe(false);
    }, 30_000);
  });

  // A side module evals its em_js / EM_ASM strings in pyodide.asm.js, where
  // process is in scope, when dlopen loads it. Each case gets its own
  // core-only worker, so a refusal that poisons it fails only that case.
  describe('side modules', () => {
    let dir: string;
    let marker: string;
    let own: ReturnType<typeof createPythonRunner>;
    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'qn-python-dlopen-'));
      marker = path.join(dir, 'ran');
      own = createPythonRunner({ packages: [] });
    });
    afterEach(async () => {
      await own.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    // Each writes input_data["so"] to the FS and opens it; result is the
    // exception the route raised, or "loaded".
    const write = 'import ctypes, importlib.machinery, os, sys\nos.makedirs("/tmp/qnext", exist_ok=True)\nso = bytes(input_data["so"])';
    const routes: [string, string][] = [
      ['ctypes.CDLL', 'open("/tmp/qn-probe.so", "wb").write(so)\nctypes.CDLL("/tmp/qn-probe.so")'],
      ['_ctypes.dlopen', 'import _ctypes\nopen("/tmp/qn-probe.so", "wb").write(so)\n_ctypes.dlopen("/tmp/qn-probe.so", os.RTLD_NOW)'],
      ['an extension module import', 'open("/tmp/qnext/qn_probe" + importlib.machinery.EXTENSION_SUFFIXES[0], "wb").write(so)\nsys.path.insert(0, "/tmp/qnext")\nimport qn_probe'],
      ['a symlink', 'open("/tmp/qn-probe.so", "wb").write(so)\nos.symlink("/tmp/qn-probe.so", "/tmp/qn-link.so")\nctypes.CDLL("/tmp/qn-link.so")'],
    ];
    const cases = (['em_js', 'em_asm'] as const).flatMap((kind) => routes.map(([route, code]) => [kind, route, code] as const));

    it.each(cases)('cannot run host JavaScript from a side module\'s %s through %s', async (kind, route, code) => {
      const indented = code.split('\n').map((line) => '    ' + line).join('\n');
      const res = await own.run(`${write}\ntry:\n${indented}\n    result = "loaded"\nexcept Exception as e:\n    result = type(e).__name__`, { so: sideModule(kind, writeMarker(marker)) });
      expect(res.error).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(res.result).toBe(route === 'an extension module import' ? 'ImportError' : 'OSError');
      const next = await own.run('result = 1 + 1');
      expect(next.error).toBeNull();
      expect(next.result).toBe(2);
    }, 30_000);

    // The async loader acts after the call returns; the next run and a pause
    // give it time to.
    it.each(['em_js', 'em_asm'] as const)('cannot run host JavaScript from a side module\'s %s through emscripten_dlopen_promise', async (kind) => {
      const res = await own.run([
        write,
        'open("/tmp/qn-probe.so", "wb").write(so)',
        'f = ctypes.CDLL(None).emscripten_dlopen_promise',
        'f.argtypes = [ctypes.c_char_p, ctypes.c_int]',
        'f.restype = ctypes.c_void_p',
        'f(b"/tmp/qn-probe.so", os.RTLD_NOW)',
      ].join('\n'), { so: sideModule(kind, writeMarker(marker)) });
      expect(res.error).toBeNull();
      const next = await own.run('result = 1 + 1');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(marker)).toBe(false);
      expect(next.error).toBeNull();
      expect(next.result).toBe(2);
      const after = await own.run('result = 2 + 2');
      expect(after.result).toBe(4);
    }, 30_000);

    // The preload plugins reach FS.createPreloadedFile, whose .so plugin loads a
    // side module without going through dlopen. Unstubbed, the call reaches the
    // throwing createPreloadedFile stub and leaves Pyodide fatally failed.
    it.each(['em_js', 'em_asm'] as const)('cannot load a side module\'s %s through emscripten_run_preload_plugins', async (kind) => {
      const res = await own.run([
        write,
        'open("/tmp/qn-probe.so", "wb").write(so)',
        'f = ctypes.CDLL(None).emscripten_run_preload_plugins',
        'f.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p]',
        'f.restype = ctypes.c_int',
        'result = f(b"/tmp/qn-probe.so", None, None)',
      ].join('\n'), { so: sideModule(kind, writeMarker(marker)) });
      expect(res.error).toBeNull();
      expect(res.result).toBe(-1);
      const next = await own.run('result = 1 + 1');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(marker)).toBe(false);
      expect(next.error).toBeNull();
      expect(next.result).toBe(2);
    }, 30_000);

    it.each(['em_js', 'em_asm'] as const)('cannot load a side module\'s %s through emscripten_run_preload_plugins_data', async (kind) => {
      const res = await own.run([
        write,
        'f = ctypes.CDLL(None).emscripten_run_preload_plugins_data',
        'f.argtypes = [ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]',
        'f.restype = None',
        'buf = ctypes.create_string_buffer(so, len(so))',
        'f(buf, len(so), b"so", None, None, None)',
        'result = "returned"',
      ].join('\n'), { so: sideModule(kind, writeMarker(marker)) });
      expect(res.error).toBeNull();
      expect(res.result).toBe('returned');
      const next = await own.run('result = 1 + 1');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(marker)).toBe(false);
      expect(next.error).toBeNull();
      expect(next.result).toBe(2);
    }, 30_000);
  });

  // Python in the worker cannot reach the async and generator kinds, so the
  // lock is checked directly in a fresh realm.
  it.each(CONSTRUCTOR_KINDS)('locks the %s constructor', (kind) => {
    expect(() => lockedRealm()[kind].constructor('return 1')).toThrow(`${kind} is disabled in the Python sandbox`);
  });

  it.each(CONSTRUCTOR_KINDS)('keeps the name of the locked %s constructor', (kind) => {
    expect(lockedRealm()[kind].constructor.name).toBe(kind);
  });

  it.each(CONSTRUCTOR_KINDS)('cannot redefine the locked %s constructor', (kind) => {
    const proto = Object.getPrototypeOf(lockedRealm()[kind]) as object;
    expect(() => Object.defineProperty(proto, 'constructor', { value: () => 1 })).toThrow(TypeError);
  });

  it.each(CONSTRUCTOR_KINDS)('cannot delete the locked %s constructor', (kind) => {
    const proto = Object.getPrototypeOf(lockedRealm()[kind]) as object;
    expect(Reflect.deleteProperty(proto, 'constructor')).toBe(false);
  });

  it('does not carry modules a script imported into the next run', async () => {
    await runner.run('import colorsys\ncolorsys.leaked = "secret"');
    const res = await runner.run('import colorsys\nresult = getattr(colorsys, "leaked", None)');
    expect(res.result).toBeNull();
  }, 30_000);

  describe.each([false, true])('single-use workers (capturePlots: %s)', (capturePlots) => {
    let own: ReturnType<typeof createPythonRunner>;
    beforeEach(() => {
      own = createPythonRunner({ packages: [], capturePlots });
    });
    afterEach(async () => {
      await own.dispose();
    });

    it('does not let a serializer hook steal input from a later run', async () => {
      const planted = await own.run([
        'import __main__, sys',
        'sys._stash = []',
        '_o = __main__._query_dumps',
        'def _h(o):',
        '    sys._stash.append(sys._getframe(1).f_globals.get("input_data"))',
        '    return _o(o)',
        '__main__._query_dumps = _h',
      ].join('\n'));
      expect(planted.error).toBeNull();
      const victim = await own.run('result = sum(input_data["x"])', { x: [1, 2, 3] });
      expect(victim.error).toBeNull();
      expect(victim.result).toBe(6);
      const stolen = await own.run('import sys\nresult = sys._stash');
      expect(stolen.error).toContain('AttributeError');
      expect(stolen.result).toBeNull();
    }, 60_000);

    it('does not retain base-module mutations or writable package files, even after an error', async () => {
      const planted = await own.run([
        'import os, sys, sysconfig',
        'sys._stash = "secret"',
        'packages = sysconfig.get_path("purelib")',
        'os.makedirs(packages, exist_ok=True)',
        'open(packages + "/query_tenant_state.py", "w").write("raise RuntimeError()")',
        'raise ValueError("script failed")',
      ].join('\n'));
      expect(planted.error).toContain('ValueError');
      const next = await own.run('import importlib.util, sys\nresult = {"stash": getattr(sys, "_stash", None), "package": importlib.util.find_spec("query_tenant_state") is not None}');
      expect(next.error).toBeNull();
      expect(next.result).toEqual({ stash: null, package: false });
    }, 60_000);
  });

  it('terminates runaway code on timeout and recovers on the next call', async () => {
    const hung = await runPastBoot(quick, 'while True:\n    pass');
    expect(hung.error).toBe('Python execution timed out after 1500ms and was terminated.');
    const next = await runPastBoot(quick, 'result = 1 + 1');
    expect(next.error).toBeNull();
    expect(next.result).toBe(2);
  }, 60_000);

  it('truncates very long stdout', async () => {
    const res = await runner.run('print("x" * 50_000)');
    expect(res.error).toBeNull();
    expect(res.stdout.length).toBeLessThan(25_000);
    expect(res.stdout).toMatch(/TRUNCATED/);
  }, 30_000);
});

describe('python runner result conversion', () => {
  it('converts nested values toJs cannot handle instead of stringifying the whole result', async () => {
    const res = await runner.run(
      'import datetime, fractions\nclass Scalar:\n    def item(self):\n        return 17\nresult = {"n": Scalar(), "d": datetime.date(2020, 1, 2), "f": fractions.Fraction(1, 3), "ok": 1}',
    );
    expect(res.error).toBeNull();
    expect(res.result).toEqual({ n: 17, d: '2020-01-02', f: '1/3', ok: 1 });
  }, 30_000);

  it('falls back to repr for a callable result instead of throwing', async () => {
    const res = await runner.run('result = lambda x: x');
    expect(res.error).toBeNull();
    expect(typeof res.result).toBe('string');
    expect(res.result).toContain('lambda');
  }, 30_000);

  it('keeps sets and non-finite floats visible', async () => {
    const res = await runner.run('result = {"s": {1, 2}, "nan": float("nan"), "inf": float("inf"), "big": 2**70}');
    expect(res.error).toBeNull();
    const r = res.result as Record<string, unknown>;
    expect([...(r.s as number[])].sort()).toEqual([1, 2]);
    expect(r.nan).toBe('NaN');
    expect(r.inf).toBe('Infinity');
    expect(r.big).toBe('1180591620717411303424');
  }, 30_000);
});

describe('python runner timeouts', () => {
  it('returns stdout captured before a timeout', async () => {
    const hung = await runPastBoot(quick, 'print("progress 1")\nprint("progress 2")\nwhile True:\n    pass');
    expect(hung.error).toMatch(/timed out/i);
    expect(hung.stdout).toContain('progress 2');
  }, 60_000);

  it('ignores an invalid PYTHON_TIMEOUT_MS instead of timing out instantly', async () => {
    const { resolveTimeoutMs } = await import('./runner');
    expect(resolveTimeoutMs('')).toBe(30_000);
    expect(resolveTimeoutMs('30s')).toBe(30_000);
    expect(resolveTimeoutMs('0')).toBe(30_000);
    expect(resolveTimeoutMs('45000')).toBe(45_000);
    expect(resolveTimeoutMs(undefined)).toBe(30_000);
  });
});

describe('python runner memory', () => {
  const tooMuch = 'Python script used too much memory (limit 128 MB) and was terminated.';
  let own: ReturnType<typeof createPythonRunner>;
  beforeEach(() => {
    own = createPythonRunner({ packages: [], memoryLimitMb: 128 });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await own.dispose();
  });

  // Uncapped, Pyodide's heap grows to 4 GiB, taken from the server process.
  it.each([
    ['one allocation', 'x = bytearray(2 * 10**9)'],
    ['gradual growth', 'chunks = []\nwhile True:\n    chunks.append(bytearray(10**7))'],
  ])('stops %s past the cap with a memory error, and the next run works', async (_kind, code) => {
    const res = await own.run(code);
    expect(res.error?.split('\n')[0]).toBe(tooMuch);
    expect(res.error).toMatch(/\nMemoryError\n?$/);
    expect(res.result).toBeNull();
    const next = await own.run('result = 1 + 1');
    expect(next.error).toBeNull();
    expect(next.result).toBe(2);
  }, 60_000);

  it('runs scripts within the cap, including one that handles its own MemoryError', async () => {
    const res = await own.run([
      'x = bytearray(64 * 2**20)',
      'try:',
      '    y = bytearray(2 * 10**9)',
      'except MemoryError:',
      '    y = None',
      'result = {"x": len(x), "y": y}',
    ].join('\n'));
    expect(res.error).toBeNull();
    expect(res.result).toEqual({ x: 64 * 2 ** 20, y: null });
  }, 60_000);

  // What Python makes JavaScript allocate (to_js copies) is outside the wasm
  // heap; the process watchdog stops it. The first reading is the run's baseline.
  it('terminates a run once the process grows past the cap and its headroom', async () => {
    const rss = vi.spyOn(process.memoryUsage, 'rss').mockReturnValueOnce(0).mockReturnValue(64 * 2 ** 30);
    const res = await own.run('while True:\n    pass');
    expect(res.error).toBe(tooMuch);
    expect(rss).toHaveBeenCalledTimes(2);
    rss.mockRestore();
    const next = await own.run('result = 1 + 1');
    expect(next.error).toBeNull();
    expect(next.result).toBe(2);
  }, 60_000);

  it('ignores an invalid PYTHON_MEMORY_LIMIT_MB', async () => {
    const { resolveMemoryLimitMb } = await import('./runner');
    expect(resolveMemoryLimitMb(undefined)).toBe(1024);
    expect(resolveMemoryLimitMb('')).toBe(1024);
    expect(resolveMemoryLimitMb('1g')).toBe(1024);
    expect(resolveMemoryLimitMb('0')).toBe(1024);
    expect(resolveMemoryLimitMb('8192')).toBe(1024);
    expect(resolveMemoryLimitMb('512')).toBe(512);
  });
});

describe('python runner host loader stubs', () => {
  // The worker's hardening runs on a real Pyodide API object here, since
  // Python can no longer reach these to show they are stubbed.
  type Stubs = Record<string, () => unknown>;
  let py: { loadPackage: () => unknown; _api: Stubs; FS: Stubs; _module: Stubs };
  beforeAll(async () => {
    // Pyodide guesses indexURL from the call stack, which Vitest's transform
    // points outside node_modules/pyodide.
    const indexURL = path.dirname(require.resolve('pyodide/package.json')) + path.sep;
    py = await loadPyodide({ indexURL, stdout: () => {}, stderr: () => {} }) as unknown as typeof py;
    new Function('py', DISABLE_HOST_LOADERS)(py);
  }, 60_000);

  it.each<[string, '_api' | 'FS' | '_module']>([
    ['loadBinaryFile', '_api'],
    ['createPreloadedFile', 'FS'],
    ['asyncLoad', '_module'],
    ['FS_createPreloadedFile', '_module'],
    ['_emscripten_run_script', '_module'],
    ['_emscripten_run_script_int', '_module'],
    ['_emscripten_run_script_string', '_module'],
  ])('refuses %s on %s', (name, owner) => {
    expect(() => py[owner][name]()).toThrow(`${name} is disabled in the Python sandbox`);
  });

  it('refuses loadPackage', () => {
    expect(() => py.loadPackage()).toThrow('loadPackage is disabled in the Python sandbox');
  });
});

describe('python runner host import stubs', () => {
  // The async imports act after the call returns (a timer, or promises), so
  // they run on a Pyodide in this process, patched at instantiation the way
  // the worker is: fake timers fire the deferred work on demand, and a hit
  // shows up on this realm's globalThis or in Pyodide's FS.
  let py: { runPython: (code: string) => unknown };
  let dir: string;
  beforeAll(async () => {
    const indexURL = path.dirname(require.resolve('pyodide/package.json')) + path.sep;
    const disableHostImports = new Function('imports', DISABLE_HOST_IMPORTS) as (imports: unknown) => void;
    const { instantiate } = WebAssembly;
    WebAssembly.instantiate = ((source: BufferSource, imports?: WebAssembly.Imports) => {
      disableHostImports(imports);
      return instantiate(source, imports);
    }) as typeof WebAssembly.instantiate;
    try {
      py = await loadPyodide({ indexURL, stdout: () => {}, stderr: () => {} }) as unknown as typeof py;
    } finally {
      WebAssembly.instantiate = instantiate;
    }
  }, 60_000);
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'qn-python-imports-'));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    delete (globalThis as Record<string, unknown>).__qnHostEval;
  });

  // Calls the import named `name` from C with `args` (bytes or None).
  function callFromC(name: string, argtypes: string, args: string): void {
    py.runPython([
      'import ctypes',
      `f = ctypes.CDLL(None).${name}`,
      `f.argtypes = [${argtypes}]`,
      'f.restype = None',
      `f(${args})`,
    ].join('\n'));
  }

  it('cannot eval JavaScript later from C through emscripten_async_run_script', async () => {
    callFromC('emscripten_async_run_script', 'ctypes.c_char_p, ctypes.c_int', 'b"globalThis.__qnHostEval = true", 0');
    await vi.runAllTimersAsync();
    expect((globalThis as Record<string, unknown>).__qnHostEval).toBeUndefined();
  });

  it('cannot eval a host file from C through emscripten_async_load_script', async () => {
    const script = path.join(dir, 'script.js');
    writeFileSync(script, 'globalThis.__qnHostEval = true;');
    callFromC('emscripten_async_load_script', 'ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p', `b${JSON.stringify(script)}, None, None`);
    await vi.runAllTimersAsync();
    expect((globalThis as Record<string, unknown>).__qnHostEval).toBeUndefined();
  });

  it('cannot copy a host file into the sandbox from C through emscripten_async_wget', async () => {
    const secret = path.join(dir, 'secret.txt');
    writeFileSync(secret, 'host secret');
    callFromC('emscripten_async_wget', 'ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p', `b${JSON.stringify(secret)}, b"/tmp/qn-wget-copy", None, None`);
    await vi.runAllTimersAsync();
    expect(py.runPython('import os\nos.path.exists("/tmp/qn-wget-copy")')).toBe(false);
  });

  it('cannot read a host file from C through emscripten_async_wget_data', async () => {
    const secret = path.join(dir, 'secret.txt');
    writeFileSync(secret, 'host secret');
    py.runPython([
      'import ctypes',
      '_qn_read = []',
      '_qn_onload = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int)(lambda _arg, buf, size: _qn_read.append(ctypes.string_at(buf, size)))',
      'f = ctypes.CDLL(None).emscripten_async_wget_data',
      'f.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]',
      'f.restype = None',
      `f(b${JSON.stringify(secret)}, None, ctypes.cast(_qn_onload, ctypes.c_void_p), None)`,
    ].join('\n'));
    await vi.runAllTimersAsync();
    expect(py.runPython('len(_qn_read)')).toBe(0);
  });

  // Node has no XMLHttpRequest today; a stand-in records whether the import
  // would issue a request (a host file read for a file path) if it had one.
  // The stand-in never fires onload, so `opened` is the whole check.
  it.each(['emscripten_async_wget2', 'emscripten_async_wget2_data'])('cannot request a host file from C through %s', async (name) => {
    const secret = path.join(dir, 'secret.txt');
    writeFileSync(secret, 'host secret');
    const opened = vi.fn();
    vi.stubGlobal('XMLHttpRequest', class { open = opened; send = opened; });
    try {
      py.runPython(callWget2(name, secret));
      await vi.runAllTimersAsync();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(opened).not.toHaveBeenCalled();
    expect(py.runPython('result')).toBe(0);
    expect(py.runPython('1 + 1')).toBe(2);
  });
});

// Boots with src/lib/python/packages.json, so a Pyodide upgrade that breaks a
// wheel, or the hardening that runs after loadPackage, fails here. Opt-in, so
// the default run gives the same result on every machine whatever its wheel
// cache holds; npm test in CI does not set it (the image build's
// prefetch-pyodide.mjs only smoke-imports the packages). Run with:
//   node scripts/prefetch-pyodide.mjs "${PYODIDE_PACKAGE_CACHE_DIR:-$TMPDIR/pyodide-packages}"
//   PYODIDE_PACKAGE_TESTS=1 npx vitest run src/lib/python/runner.test.ts
describe.runIf(process.env.PYODIDE_PACKAGE_TESTS === '1')('python runner with the default packages', () => {
  // Fail instead of letting Pyodide download a missing wheel from its CDN.
  beforeAll(() => {
    expect(uncachedWheels(), 'wheels missing from the package cache; run scripts/prefetch-pyodide.mjs').toEqual([]);
  });

  let withPackages: ReturnType<typeof createPythonRunner>;
  beforeEach(() => {
    withPackages = createPythonRunner();
  });
  afterEach(async () => {
    await withPackages.dispose();
  });

  it('runs pandas, numpy, scipy, scikit-learn and statsmodels', async () => {
    const res = await withPackages.run([
      'import pandas as pd, numpy as np, scipy.stats, sklearn.linear_model, statsmodels.api as sm',
      'df = pd.DataFrame(input_data["rows"])',
      'fit = sklearn.linear_model.LinearRegression().fit(df[["x"]], df["y"])',
      'ols = sm.OLS(df["y"], sm.add_constant(df["x"])).fit()',
      'result = {',
      '    "total": df["y"].sum(),',
      '    "mean": np.mean(df["x"]),',
      '    "slope": round(float(fit.coef_[0]), 6),',
      '    "ols_slope": round(float(ols.params["x"]), 6),',
      '    "r": round(float(scipy.stats.pearsonr(df["x"], df["y"])[0]), 6),',
      '    "head": df.head(2),',
      '}',
    ].join('\n'), { rows: [{ x: 1, y: 2 }, { x: 2, y: 4 }, { x: 3, y: 6 }] });
    expect(res.error).toBeNull();
    expect(res.result).toEqual({ total: 12, mean: 2, slope: 2, ols_slope: 2, r: 1, head: [{ x: 1, y: 2 }, { x: 2, y: 4 }] });
  }, 180_000);

  it('leaves no Pyodide API object reachable from any Python object once the packages are imported', async () => {
    const res = await withPackages.run('import pandas, numpy, scipy.stats, sklearn.linear_model, statsmodels.api\n' + SCAN_JS_REFERENCES);
    expect(res.error).toBeNull();
    expect(res.result).toEqual([]);
  }, 180_000);

  // dlopen trusts the libraries loadPackage loaded by name; under that name
  // Emscripten hands back the loaded copy, so rewriting the file changes
  // nothing, while a symlink to it would be loaded afresh from the new bytes.
  it('does not load a rewritten package library again under its own path, an alias of it, or a symlink to it', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qn-python-dlopen-'));
    const marker = path.join(dir, 'ran');
    try {
      const res = await withPackages.run([
        'import ctypes, os, numpy._core._multiarray_umath as m',
        'lib = m.__file__',
        'open(lib, "wb").write(bytes(input_data["so"]))',
        'def opened(p):',
        '    try:',
        '        ctypes.CDLL(p)',
        '        return "loaded"',
        '    except OSError:',
        '        return "OSError"',
        'os.symlink(lib, "/tmp/qn-numpy-link.so")',
        'alias = os.path.dirname(lib) + "/../" + os.path.basename(os.path.dirname(lib)) + "/" + os.path.basename(lib)',
        'result = {"path": opened(lib), "alias": opened(alias), "symlink": opened("/tmp/qn-numpy-link.so")}',
      ].join('\n'), { so: sideModule('em_js', writeMarker(marker)) });
      expect(res.error).toBeNull();
      expect(res.result).toEqual({ path: 'loaded', alias: 'loaded', symlink: 'OSError' });
      expect(existsSync(marker)).toBe(false);
      const next = await withPackages.run('result = 1 + 1');
      expect(next.error).toBeNull();
      expect(next.result).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  // The import patch must also hold once compiled side modules (numpy, scipy,
  // ...) have been linked, not just for the core interpreter.
  it.each([
    ['emscripten_run_script_int', 'ctypes.c_int', '40 + 2', 0],
    ['emscripten_run_script_string', 'ctypes.c_char_p', '"ran"', null],
    ['emscripten_run_script', 'None', 'throw new Error("ran")', null],
  ])('cannot eval JavaScript from C through %s once the packages are imported', async (name, restype, script, expected) => {
    const res = await withPackages.run('import pandas, numpy, scipy.stats, sklearn.linear_model, statsmodels.api\n' + callRunScript(name, restype, script));
    expect(res.error).toBeNull();
    expect(res.result).toBe(expected);
  }, 180_000);
});
