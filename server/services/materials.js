// Procedural materials (the "material" node): a small Python worker cooks tiling
// PBR textures from recipes in materials/recipes/. No ComfyUI, GPU or AI credits.
//
// The worker (materials/worker.py) starts on first use, stays up so slider changes
// only redo what they affect, and stops after a while idle. One JSON line per
// request/reply. materials/manifest.json describes every recipe's sliders, so the
// catalog and validation work even before Python is set up; it's rewritten when a
// recipe is added or changed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const IDLE_MS = 15 * 60 * 1000;
const SIZES = ['512', '1024', '2048', '4096'];
const SOCKETS = ['basecolor', 'normal', 'height', 'orm', 'opacity', 'preview'];
const VIEWS = ['lit', 'color', 'normal', 'height', 'roughness'];
const SETUP_HELP = 'Python for materials is not set up yet. In the Nodus folder run: npm run setup:materials';

class MaterialError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n'); // same hash whatever Git does to line endings
const pyFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.py')).sort() : []);

// Each request gets a time limit, so a stuck worker can't hang a run forever.
// Cooks scale with size; the first request in a fresh worker also compiles numba kernels.
const COOK_MINUTES = { 512: 5, 1024: 10, 2048: 20, 4096: 45 };
const TIMEOUT_MS = { describe: 10 * 60e3, preview: 3 * 60e3, maps: 5 * 60e3 };

function createMaterials(rootDir, configRef = () => ({})) {
  const dir = path.join(rootDir, 'materials');
  const manifestFile = path.join(dir, 'manifest.json');

  const libHash = () => {
    const h = crypto.createHash('sha1');
    for (const f of pyFiles(path.join(dir, 'matlib'))) h.update(read(path.join(dir, 'matlib', f)));
    h.update(read(path.join(dir, 'worker.py')));
    return h.digest('hex');
  };
  /** Changes whenever this recipe or the library does, so cached results never go stale. */
  const buildOf = (id, lib = libHash()) => crypto.createHash('sha1').update(lib).update(read(path.join(dir, 'recipes', `${id}.py`))).digest('hex').slice(0, 12);

  function python() {
    const set = process.env.MATERIALS_PYTHON || configRef().materialsPython;
    if (set) return set;
    const venv = path.join(dir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    return fs.existsSync(venv) ? venv : null;
  }

  /**
   * One Python worker process answering requests in order. There are two: an
   * interactive lane (lists, previews, 3D maps) and a batch lane (full-size
   * cooks), so a minutes-long cook never freezes the live previews.
   */
  function makeLane(name, cacheMb) {
    let child = null;
    let childLib = null; // library version the running worker loaded
    let buffer = '';
    let nextId = 1;
    let idle = null;
    let lastError = '';
    const waiting = new Map(); // id → { resolve, reject, timer }, in request order

    function settle(id, fn) {
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      clearTimeout(w.timer);
      fn(w);
    }

    function stop(reason, code = 'MATERIALS_WORKER') {
      const c = child;
      child = null;
      clearTimeout(idle);
      for (const id of [...waiting.keys()]) settle(id, (w) => w.reject(new MaterialError(code, reason, 500)));
      if (c) c.kill();
    }

    function start() {
      const exe = python();
      if (!exe) throw new MaterialError('MATERIALS_NOT_SET_UP', SETUP_HELP, 503);
      buffer = '';
      lastError = '';
      childLib = libHash();
      const c = spawn(exe, ['-u', path.join(dir, 'worker.py')], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', MATLIB_CACHE_MB: String(cacheMb) },
      });
      child = c;
      c.stdout.setEncoding('utf8');
      c.stdout.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let r;
          try {
            r = JSON.parse(line);
          } catch (e) {
            // The worker answers strictly in order, so an unreadable reply belongs to the
            // oldest request: fail that one clearly rather than leave it waiting forever.
            const oldest = waiting.keys().next().value;
            if (oldest !== undefined) settle(oldest, (w) => w.reject(new MaterialError('MATERIAL_FAILED', `The material worker sent a reply that could not be read (${e.message}).`, 500)));
            continue;
          }
          settle(r.id, (w) => (r.ok ? w.resolve(r) : w.reject(new MaterialError('MATERIAL_FAILED', r.error, 500))));
        }
      });
      c.stderr.setEncoding('utf8');
      c.stderr.on('data', (t) => (lastError = (lastError + t).slice(-3000)));
      c.stdin.on('error', () => {}); // reported by exit
      c.on('error', (e) => child === c && stop(`Could not start Python (${exe}): ${e.message}. ${SETUP_HELP}`));
      c.on('exit', (code) => child === c && stop(`The material worker stopped (exit ${code}). ${lastError.trim().split('\n').pop() || ''}`));
    }

    function request(msg, timeoutMs) {
      timeoutMs = Math.min(timeoutMs, Number(process.env.MATERIALS_TIMEOUT_MS) || Infinity); // tests shorten it
      if (child && childLib !== libHash() && !waiting.size) stop('library changed'); // pick up edited library code
      if (!child) start();
      clearTimeout(idle);
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          // A stuck worker can't be trusted with the next request either: restart it.
          settle(id, (w) => w.reject(new MaterialError('MATERIAL_TIMEOUT', `The material worker took longer than ${Math.round(timeoutMs / 60e3)} min on "${msg.op}" for "${msg.material || ''}". It was restarted; try again, or use a smaller size.`, 504)));
          stop('restarted after a timeout', 'MATERIAL_TIMEOUT');
        }, timeoutMs);
        timer.unref?.();
        waiting.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ ...msg, id })}\n`);
      }).finally(() => {
        clearTimeout(idle);
        idle = setTimeout(() => !waiting.size && stop('idle'), IDLE_MS);
        idle.unref();
      });
    }

    return { request, stop, name };
  }

  const interactive = makeLane('interactive', 1000);
  const batch = makeLane('batch', 600);
  const request = (msg, timeoutMs = TIMEOUT_MS[msg.op] ?? 5 * 60e3) => interactive.request(msg, timeoutMs);

  function manifest() {
    try {
      return JSON.parse(fs.readFileSync(manifestFile, 'utf8')).materials;
    } catch {
      return [];
    }
  }

  let refreshing = null;
  /** The manifest, rewritten first if recipes changed (needs Python; otherwise the last known one). */
  async function list() {
    const lib = libHash();
    const want = pyFiles(path.join(dir, 'recipes')).map((f) => `${f.slice(0, -3)}:${buildOf(f.slice(0, -3), lib)}`).join();
    const have = manifest().map((m) => `${m.id}:${m.build}`).join();
    if (want !== have && python()) {
      refreshing ??= request({ op: 'describe' })
        .then((r) => {
          const materials = r.materials.map((m) => ({ id: m.id, build: buildOf(m.id), ...m }));
          fs.writeFileSync(manifestFile, `${JSON.stringify({ materials }, null, 1)}\n`);
        })
        .finally(() => (refreshing = null));
      await refreshing;
    }
    return { ready: !!python(), help: python() ? null : SETUP_HELP, sizes: SIZES, views: VIEWS, materials: manifest() };
  }

  function find(id) {
    const m = manifest().find((x) => x.id === id);
    if (!m) throw new MaterialError('UNKNOWN_MATERIAL', `No material "${id}".`, 400, { materials: manifest().map((x) => x.id) });
    if (m.error) throw new MaterialError('BROKEN_MATERIAL', `Material "${id}" doesn't load: ${m.error}`, 500);
    return m;
  }

  /** Check slider values. Returns only known, in-range numbers; throws naming the valid ones. */
  function checkValues(id, values = {}) {
    const m = find(id);
    const fail = (why) => {
      throw new MaterialError('BAD_SETTING', `material.values: ${why}`, 400, { sliders: m.sliders.map((s) => `${s.name} (${s.label}) ${s.min}..${s.max} = ${s.default}`) });
    };
    if (!values || typeof values !== 'object' || Array.isArray(values)) fail('expected { slider: number }');
    const out = {};
    for (const [k, v] of Object.entries(values)) {
      const s = m.sliders.find((x) => x.name === k);
      if (!s) fail(`"${id}" has no slider "${k}"`);
      if (typeof v !== 'number' || !Number.isFinite(v) || v < s.min || v > s.max) fail(`${k} must be a number from ${s.min} to ${s.max}`);
      out[k] = v;
    }
    return out;
  }
  /** Every slider, defaults filled in; saved values a changed recipe no longer accepts are dropped. */
  function resolveValues(id, values = {}) {
    return Object.fromEntries(find(id).sliders.map((s) => {
      const v = values[s.name];
      return [s.name, typeof v === 'number' && Number.isFinite(v) ? Math.min(s.max, Math.max(s.min, v)) : s.default];
    }));
  }

  return {
    SIZES,
    SOCKETS,
    list,
    manifest,
    checkValues,
    resolveValues,
    build: (id) => (find(id), buildOf(id)),
    stop: () => {
      interactive.stop('server stopping');
      batch.stop('server stopping');
    },
    preview: ({ material, values, seed = 0, view = 'lit', quality = 2 }) =>
      request({ op: 'preview', material, values: resolveValues(material, values), seed, view, quality }).then((r) => Buffer.from(r.image, 'base64')),
    maps: ({ material, values, seed = 0, size = 1024 }) =>
      request({ op: 'maps', material, values: resolveValues(material, values), seed, size }).then(({ maps, displacement, shading }) => ({ maps, displacement, shading })),
    /** Full-size maps, on the batch lane. isCancelled() is polled; when it turns true the cook is stopped. */
    cook: ({ material, values, seed, size, dir: out }, { isCancelled } = {}) => {
      const job = batch.request({ op: 'cook', material, values, seed, size: Number(size), dir: out }, (COOK_MINUTES[Number(size)] ?? 20) * 60e3);
      if (!isCancelled) return job;
      const poll = setInterval(() => isCancelled() && batch.stop('cancelled', 'CANCELLED'), 500);
      return job.finally(() => clearInterval(poll));
    },
  };
}

/** One worker per server, shared by the routes, catalog and run engine. */
const instances = new Map();
function getMaterials(rootDir, configRef) {
  if (!instances.has(rootDir)) instances.set(rootDir, createMaterials(rootDir, configRef));
  return instances.get(rootDir);
}

module.exports = { getMaterials, MaterialError, SOCKETS, SIZES, VIEWS };
