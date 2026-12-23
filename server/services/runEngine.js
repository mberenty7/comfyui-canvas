// Headless graph runs. Executes an asset graph on the server (ComfyUI and BFL
// calls included), so agents and scripts can run what they build and look at
// the results without a browser.
//
//   startRun(pid, aid, gid, { nodes?, force?, dryRun? })
//     nodes   — targets to produce (default: every Generate node). Their upstream
//               nodes run first; anything not needed is skipped.
//     force   — true, or a list of node ids, to ignore cached results.
//     dryRun  — build the exact ComfyUI workflows but don't submit them.
//
// Each run is a record on disk (projects/<pid>/assets/<aid>/runs/<runId>.json)
// with per-node status, timings, errors, warnings and outputs. Files produced
// go to the asset's files/ folder and are registered in asset.outputs with full
// provenance (graph, version, node, run, template, params, prompt, seed, inputs).
//
// Caching: a Generate node's result is keyed by everything that affects it —
// template files, resolved params, seeds, prompt text and the *content* of its
// input images. Same key → reuse the earlier outputs instead of calling ComfyUI.
// Random seeds never repeat, so they never hit the cache.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { newId, StoreError } = require('./assetStore');
const { getTemplate } = require('./templateService');
const { resolveParams, buildComfyWorkflow, missingInputs } = require('./graphWorkflow');
const { proxyRequest, uploadImageToComfy, fetchComfyBuffer } = require('./comfyClient');
const { runBfl } = require('./bflClient');
const { spawn } = require('child_process');
const sharp = require('sharp');
/** True for a PNG with 16 bits per channel (IHDR bit depth at byte 24). */
const isPng16 = (b) => Buffer.isBuffer(b) && b.length > 25 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(12) === 0x49484452 && b[24] === 16;
const generic = require('./genericNodes');
const tripoApi = require('./providers/tripo');
const { getMaterials } = require('./materials');
const OUTPUT_KINDS = new Set(['generate', 'comfy', 'agent', 'tripo', 'material']); // nodes that produce outputs

const TAG_RE = /<([a-zA-Z_][a-zA-Z0-9_]*)>/g;
const IGNORED = new Set(['note', 'netbox', 'group']); // layout only
const BROWSER_ONLY = new Set(['viewer', 'gridsplit']); // nothing to produce headlessly
const PIXEL_NODES = new Set(['grade', 'overlay', 'colorpick', 'gridjoin', 'paint']);
const sha1 = (x) => crypto.createHash('sha1').update(x).digest('hex');
const now = () => new Date().toISOString();
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const MESH_RE = /\.(glb|gltf|obj|fbx)$/i;

class RunError extends Error {
  constructor(code, message, details, status = 400) {
    super(message);
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

function createRunEngine({ rootDir, store, catalog, configRef }) {
  const active = new Map(); // runId → { cancelled, promise }

  const dirs = (pid, aid) => {
    const base = store.assetDir(pid, aid);
    return { base, runs: path.join(base, 'runs'), files: path.join(base, 'files'), cache: path.join(base, 'cache.json') };
  };
  const fileUrl = (pid, aid, name) => `/api/projects/${pid}/assets/${aid}/files/${encodeURIComponent(name)}`;

  // ── Image items: where an image's bytes live ──────────────
  // { file } local path · { comfyInput } already in ComfyUI input/ ·
  // { comfyOutput, subfolder } in ComfyUI output/ · { buffer } in memory.

  function localFromUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const clean = decodeURIComponent(url.split('?')[0]);
    for (const dir of ['uploads', 'references', 'models']) {
      if (clean.startsWith(`/${dir}/`)) {
        const p = path.join(rootDir, dir, path.basename(clean));
        return fs.existsSync(p) ? p : null;
      }
    }
    const m = clean.match(/^\/api\/projects\/([^/]+)\/assets\/([^/]+)\/files\/([^/]+)$/);
    if (m) {
      try {
        const p = path.join(dirs(m[1], m[2]).files, path.basename(m[3]));
        return fs.existsSync(p) ? p : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function itemFromData(d, urlField = 'imageUrl') {
    const url = d[urlField];
    const file = localFromUrl(url);
    if (file) return { file };
    if (typeof url === 'string' && url.startsWith('data:')) {
      return { buffer: Buffer.from(url.replace(/^data:[^,]+,/, ''), 'base64'), ext: url.includes('jpeg') ? '.jpg' : '.png' };
    }
    if (typeof url === 'string' && url.startsWith('/api/comfy/view?')) {
      const q = new URLSearchParams(url.split('?')[1]);
      // /api/comfy/view keeps a copy in uploads/ — prefer it.
      const cached = path.join(rootDir, 'uploads', path.basename(q.get('filename') || ''));
      if (q.get('filename') && fs.existsSync(cached)) return { file: cached };
      return q.get('type') === 'input' ? { comfyInput: q.get('filename') } : { comfyOutput: q.get('filename'), subfolder: q.get('subfolder') || '' };
    }
    if (d.comfyName) return { comfyInput: d.comfyName };
    return null;
  }

  function fingerprint(item) {
    if (!item) return null;
    if (item.file) return `file:${sha1(fs.readFileSync(item.file))}`;
    if (item.buffer) return `buf:${sha1(item.buffer)}`;
    if (item.comfyInput) return `comfy-in:${item.comfyInput}`;
    return `comfy-out:${item.subfolder}/${item.comfyOutput}`;
  }

  /**
   * An image's bytes, ready to send to ComfyUI or an API (BFL, Tripo). 16-bit PNGs
   * (e.g. a Material node's height map) become 8-bit greyscale with the full range kept:
   * ComfyUI's LoadImage and most APIs expect 8-bit and would clip 16-bit values to white.
   * The stored output keeps its 16 bits; agent nodes get the original file.
   */
  async function itemBytes(item, comfyUrl) {
    let out;
    if (item.file) out = { buffer: fs.readFileSync(item.file), ext: path.extname(item.file).toLowerCase() || '.png' };
    else if (item.buffer) out = { buffer: item.buffer, ext: item.ext || '.png' };
    else {
      const q = item.comfyInput
        ? new URLSearchParams({ filename: item.comfyInput, subfolder: '', type: 'input' })
        : new URLSearchParams({ filename: item.comfyOutput, subfolder: item.subfolder || '', type: 'output' });
      const { buffer } = await fetchComfyBuffer(comfyUrl, `/view?${q}`);
      out = { buffer, ext: path.extname(item.comfyInput || item.comfyOutput).toLowerCase() || '.png' };
    }
    if (isPng16(out.buffer)) out = { buffer: await sharp(out.buffer).toColourspace('b-w').png().toBuffer(), ext: '.png' };
    return out;
  }

  // ── Run records ───────────────────────────────

  function saveRecord(rec) {
    store.writeJsonAtomic(path.join(dirs(rec.projectId, rec.assetId).runs, `${rec.id}.json`), rec);
    store.events.emit('change', { kind: 'run', projectId: rec.projectId, assetId: rec.assetId, graphId: rec.graphId, runId: rec.id, status: rec.status });
  }

  function getRun(pid, aid, rid) {
    if (!/^r_[a-f0-9]+$/.test(rid)) throw new StoreError('BAD_ID', `Invalid run id: ${rid}`, 400);
    const file = path.join(dirs(pid, aid).runs, `${rid}.json`);
    if (!fs.existsSync(file)) throw new StoreError('NOT_FOUND', `Run ${rid} not found`, 404);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    // A run still "running" that this process doesn't know about died with a restart.
    if ((rec.status === 'running' || rec.status === 'queued') && !active.has(rid)) rec.status = 'interrupted';
    return rec;
  }

  function listRuns(pid, aid, { graphId, limit = 20 } = {}) {
    const dir = dirs(pid, aid).runs;
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => getRun(pid, aid, f.slice(0, -5)))
      .filter((r) => !graphId || r.graphId === graphId)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .slice(0, limit)
      .map(({ nodes, ...summary }) => summary);
  }

  function cancelRun(pid, aid, rid) {
    const rec = getRun(pid, aid, rid);
    const a = active.get(rid);
    if (a) a.cancelled = true;
    return { id: rid, status: a ? 'cancelling' : rec.status };
  }

  // ── Planning (synchronous, so bad requests fail fast) ──

  function plan(graph, targets, cut = () => false) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    let goal = targets;
    if (!goal || goal.length === 0) {
      goal = graph.nodes.filter((n) => OUTPUT_KINDS.has(n.type)).map((n) => n.id);
      if (!goal.length) throw new RunError('NO_TARGETS', 'Nothing to run: this graph has no Generate, ComfyUI, Agent, Tripo or Material node. Add one, or name nodes to run in "nodes".');
    }
    for (const id of goal) {
      if (!byId.has(id)) throw new RunError('NODE_NOT_FOUND', `No node "${id}" in this graph.`, { nodes: graph.nodes.map((n) => `${n.id} (${n.type})`) });
    }
    // Upstream closure, then topological order.
    const need = new Set();
    const visit = (id) => {
      if (need.has(id)) return;
      need.add(id);
      for (const e of graph.edges) if (e.target === id && !cut(e)) visit(e.source);
    };
    goal.forEach(visit);
    const order = [];
    const state = new Map();
    const dfs = (id) => {
      if (state.get(id) === 2) return;
      if (state.get(id) === 1) throw new RunError('CYCLE', `The graph has a cycle through node ${id}.`);
      state.set(id, 1);
      for (const e of graph.edges) if (e.target === id && need.has(e.source) && !cut(e)) dfs(e.source);
      state.set(id, 2);
      order.push(id);
    };
    [...need].forEach(dfs);
    return { targets: goal, order: order.filter((id) => !IGNORED.has(byId.get(id).type)) };
  }

  // ── Start ─────────────────────────────────────

  function startRun(pid, aid, gid, { nodes: targetIds, force = false, dryRun = false, inputs: overrides } = {}) {
    const graph = JSON.parse(JSON.stringify(store.getGraph(pid, aid, gid))); // snapshot: later edits don't affect this run
    // Test inputs (test_node): feed sample values into one node instead of its upstream wires.
    let cut = () => false;
    if (overrides && Object.keys(overrides).length) {
      if (!Array.isArray(targetIds) || targetIds.length !== 1) throw new RunError('BAD_INPUTS', '"inputs" needs exactly one node in "nodes" (the node under test).');
      const tid = targetIds[0];
      cut = (e) => e.target === tid && e.targetHandle in overrides;
    }
    const { targets, order } = plan(graph, targetIds, cut);
    const rec = {
      id: newId('r'),
      projectId: pid,
      assetId: aid,
      graphId: gid,
      graphVersion: graph.version,
      status: 'running',
      dryRun: Boolean(dryRun),
      targets,
      startedAt: now(),
      finishedAt: null,
      nodes: Object.fromEntries(order.map((id) => [id, { type: graph.nodes.find((n) => n.id === id).type, status: 'pending' }])),
      outputs: [],
      warnings: [],
      cost: { credits: 0 },
      error: null,
    };
    saveRecord(rec);
    const handle = { cancelled: false };
    active.set(rec.id, handle);
    handle.promise = execute(rec, graph, order, { force, dryRun, handle, cut, overrides: overrides || {}, target: targetIds?.[0] })
      .catch((e) => {
        rec.status = 'failed';
        rec.error = { code: e.code || 'RUN_FAILED', message: e.message };
      })
      .finally(() => {
        rec.finishedAt = now();
        saveRecord(rec);
        active.delete(rec.id);
      });
    return { record: rec, done: handle.promise.then(() => rec) };
  }

  // ── Execute ───────────────────────────────────

  async function execute(rec, graph, order, { force, dryRun, handle, cut = () => false, overrides = {}, target }) {
    const config = configRef();
    const results = new Map(); // nodeId → { [handle]: value }
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const forced = (id) => force === true || (Array.isArray(force) && force.includes(id));
    const uploadMemo = new Map(); // fingerprint → comfyName (one upload per image per run)
    const ctx = { rec, config, dryRun, handle, forced, uploadMemo };

    for (const id of order) {
      const node = byId.get(id);
      const ns = rec.nodes[id];
      if (handle.cancelled) {
        ns.status = 'skipped';
        continue;
      }
      // Gather inputs from upstream results.
      const inputs = {};
      let blocked = null;
      for (const e of graph.edges.filter((x) => x.target === id && !cut(x))) {
        const up = results.get(e.source);
        if (!up) {
          if (rec.nodes[e.source]) blocked = e.source;
          continue;
        }
        const v = up[e.sourceHandle || 'out'];
        if (v) inputs[e.targetHandle] = v;
      }
      if (id === target) {
        for (const [socket, v] of Object.entries(overrides)) {
          try {
            inputs[socket] = resolveOverride(v, ctx);
          } catch (e) {
            blocked = null;
            ns.status = 'failed';
            ns.error = { code: 'BAD_INPUTS', message: `inputs.${socket}: ${e.message}` };
          }
        }
        if (ns.status === 'failed') continue;
      }
      if (blocked) {
        ns.status = 'skipped';
        ns.error = { code: 'UPSTREAM_FAILED', message: `Upstream node ${blocked} did not produce a result.` };
        continue;
      }
      ns.status = 'running';
      ns.startedAt = now();
      saveRecord(rec);
      const t0 = Date.now();
      try {
        const out = await runNode(node, inputs, ctx);
        if (out) results.set(id, out);
        if (ns.status === 'running') ns.status = 'done';
      } catch (e) {
        ns.status = 'failed';
        ns.error = { code: e.code || 'NODE_FAILED', message: e.message, ...(e.details ? { details: e.details } : {}) };
      }
      ns.ms = Date.now() - t0;
      ns.finishedAt = now();
      saveRecord(rec);
    }

    const states = Object.values(rec.nodes).map((n) => n.status);
    rec.status = handle.cancelled ? 'cancelled' : states.includes('failed') || states.includes('skipped') ? 'failed' : 'succeeded';
    if (rec.status === 'failed') {
      const first = Object.entries(rec.nodes).find(([, n]) => n.status === 'failed');
      if (first) rec.error = { code: first[1].error.code, message: `Node ${first[0]} (${first[1].type}): ${first[1].error.message}` };
    }
  }

  function warn(ctx, nodeId, message) {
    ctx.rec.warnings.push(`${nodeId}: ${message}`);
    (ctx.rec.nodes[nodeId].warnings ??= []).push(message);
  }

  function firstImage(v) {
    return v && v.kind === 'image' ? v.items[0] : null;
  }

  // Returns { [outputHandle]: value } for downstream nodes.
  async function runNode(node, inputs, ctx) {
    const d = node.data || {};
    switch (node.type) {
      case 'prompt':
        return { out: { kind: 'prompt', positive: d.positive || '', negative: d.negative || '' } };

      case 'template': {
        const defaults = d.tagDefaults || {};
        const positive = String(d.template || '').replace(TAG_RE, (_, tag) => inputs[`tag_${tag}`]?.positive ?? defaults[tag] ?? '');
        return { out: { kind: 'prompt', positive, negative: '' } };
      }

      case 'image':
      case 'reference': {
        const item = itemFromData(d);
        if (!item) throw new RunError('NO_IMAGE', `${node.type} node has no image. Upload one (POST /api/upload) and set imageUrl.`);
        if (item.file === undefined && d.imageUrl && !d.imageUrl.startsWith('data:')) warn(ctx, node.id, `local file for ${d.imageUrl} not found; using ComfyUI copy`);
        return { out: { kind: 'image', items: [item] } };
      }

      case 'model': {
        const out = {};
        const capture = itemFromData(d, 'captureUrl') || (d.comfyName ? { comfyInput: d.comfyName } : null);
        if (capture) out.out = { kind: 'image', items: [capture] };
        if (d.modelUrl) out.model = { kind: 'model', url: d.modelUrl };
        return out;
      }

      case 'inpaint': {
        const img = firstImage(inputs.image);
        if (!img) throw new RunError('MISSING_INPUT', 'Inpaint needs an image connected to its "image" input.');
        const mask = d.maskDataUrl ? itemFromData({ imageUrl: d.maskDataUrl }) : d.maskComfyName ? { comfyInput: d.maskComfyName } : null;
        if (!mask) warn(ctx, node.id, 'no mask painted; the whole image will be used');
        return { out: { kind: 'image', items: [img], mask } };
      }

      case 'workflow': {
        const template = getTemplate(rootDir, d.templateId);
        if (!template) throw new RunError('UNKNOWN_TEMPLATE', `Template "${d.templateId}" not found.`);
        return { out: { kind: 'workflow', nodeId: node.id, template, paramValues: d.paramValues || {}, inputs } };
      }

      case 'generate':
        return runGenerate(node, inputs, ctx);

      case 'comfy':
        return runComfyNode(node, inputs, ctx);

      case 'agent':
        return runAgentNode(node, inputs, ctx);

      case 'tripo':
        return runTripoNode(node, inputs, ctx);

      case 'material':
        return runMaterialNode(node, ctx);

      default:
        if (BROWSER_ONLY.has(node.type)) {
          ctx.rec.nodes[node.id].status = 'skipped_browser_only';
          return null;
        }
        if (PIXEL_NODES.has(node.type)) {
          // Not computed headlessly yet: pass through the last result made on the canvas.
          const item = itemFromData(d, 'resultUrl') || (d.comfyName ? { comfyInput: d.comfyName } : null);
          if (!item) {
            throw new RunError('NOT_HEADLESS', `${node.type} nodes are computed in the canvas and this one has no result yet. Open the asset in the canvas to compute it, or remove it from the path.`);
          }
          warn(ctx, node.id, `${node.type} is not recomputed headlessly; using its last canvas result`);
          return { out: { kind: 'image', items: [item] } };
        }
        throw new RunError('UNSUPPORTED_NODE', `Don't know how to run a ${node.type} node.`);
    }
  }

  async function toComfy(item, ctx, label) {
    if (!item) return null;
    if (item.comfyInput && !item.file && !item.buffer) return item.comfyInput; // already there
    const fp = fingerprint(item);
    if (ctx.uploadMemo.has(fp)) return ctx.uploadMemo.get(fp);
    if (ctx.dryRun) return `<upload:${label}>`;
    const { buffer, ext } = await itemBytes(item, ctx.config.comfyUrl);
    const name = `cc_${fp.split(':')[1].slice(0, 16)}${ext}`;
    const res = await uploadImageToComfy(ctx.config.comfyUrl, name, buffer, MIME[ext] || 'image/png');
    const comfyName = res.name || name;
    ctx.uploadMemo.set(fp, comfyName);
    return comfyName;
  }

  function seedsFor(d) {
    const count = Math.max(1, Math.min(64, parseInt(d.count, 10) || 1));
    const base = Number.isFinite(Number(d.baseSeed)) ? Number(d.baseSeed) : Math.floor(Math.random() * 999999);
    return Array.from({ length: count }, (_, i) =>
      d.seedMode === 'random' ? Math.floor(Math.random() * 999999) : d.seedMode === 'fixed' ? base : base + i,
    );
  }

  async function runGenerate(node, inputs, ctx) {
    const d = node.data || {};
    const wf = inputs.workflow;
    if (!wf || wf.kind !== 'workflow') throw new RunError('MISSING_INPUT', 'Generate needs a Workflow node connected to its "workflow" input.');
    const { template } = wf;
    const ns = ctx.rec.nodes[node.id];
    const seeds = seedsFor(d);
    const seedParam = (template.params || []).find((p) => p.type === 'seed');

    // Resolve the workflow's inputs to plain values.
    const inputValues = {};
    const provenanceInputs = {};
    for (const input of template.inputs || []) {
      const v = wf.inputs[input.name];
      if (!v) continue;
      if (input.type === 'prompt' && v.kind === 'prompt') {
        inputValues[input.name] = v;
        provenanceInputs[input.name] = { positive: v.positive, negative: v.negative };
      } else if (input.type === 'image' && v.kind === 'image') {
        inputValues[input.name] = { kind: 'image', item: v.items[0], mask: v.mask };
        provenanceInputs[input.name] = { image: fingerprint(v.items[0]), ...(v.mask ? { mask: fingerprint(v.mask) } : {}) };
      }
    }
    const missing = missingInputs(template, inputValues);
    if (missing.length) warn(ctx, node.id, `workflow input(s) not connected: ${missing.join(', ')} — the template's built-in values will be used`);

    // Cache key: everything that changes the result.
    const templateFiles = ['config.json', 'workflow.json'].map((f) => {
      const p = path.join(rootDir, 'templates', template.id, f);
      return fs.existsSync(p) ? sha1(fs.readFileSync(p)) : '';
    });
    const baseParams = resolveParams(template, wf.paramValues);
    const key = sha1(JSON.stringify({ t: template.id, templateFiles, baseParams, seeds, outputName: d.outputName, provenanceInputs }));
    ns.cacheKey = key;

    const { files: filesDir, cache: cacheFile } = dirs(ctx.rec.projectId, ctx.rec.assetId);
    const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
    const hit = cache[key];
    if (hit && !ctx.forced(node.id) && !ctx.dryRun && hit.files.every((f) => fs.existsSync(path.join(filesDir, f)))) {
      ns.status = 'cached';
      ns.cachedFrom = hit.runId;
      ns.outputs = hit.outputIds;
      ctx.rec.outputs.push(...hit.outputIds);
      return { out: { kind: 'image', items: hit.files.filter((f) => !MESH_RE.test(f)).map((f) => ({ file: path.join(filesDir, f) })) } };
    }

    // Upload input images once (not per seed).
    const comfyValues = {};
    for (const [name, v] of Object.entries(inputValues)) {
      if (v.kind === 'prompt') comfyValues[name] = v;
      else comfyValues[name] = { kind: 'image', comfyName: await toComfy(v.item, ctx, name), maskComfyName: await toComfy(v.mask, ctx, `${name}_mask`) };
    }

    const produced = []; // output records
    const items = [];
    const credits = Number(template.cost?.credits) || 0;
    const stamp = ctx.rec.id.slice(2, 8);
    let failedSeeds = 0;
    if (ctx.dryRun) ns.workflows = [];
    for (const [i, seed] of seeds.entries()) {
      if (ctx.handle.cancelled) break;
      ns.progress = `${i + 1}/${seeds.length}`;
      saveRecord(ctx.rec);
      const params = { ...baseParams, ...(seedParam ? { [seedParam.name]: seed } : {}) };
      const meta = {
        template: template.id,
        params,
        seed,
        prompt: provenanceInputs.prompt || Object.values(provenanceInputs).find((x) => x.positive !== undefined) || null,
        inputs: provenanceInputs,
      };
      try {
        let files;
        if (template.backend === 'bfl') {
          files = await generateBfl(template, params, inputValues, ctx);
        } else {
          const comfyWf = buildComfyWorkflow(template, params, comfyValues);
          for (const n of Object.values(comfyWf)) {
            if (n.class_type === 'SaveImage') n.inputs.filename_prefix = `${d.outputName || 'canvas_output'}_${stamp}`;
          }
          if (ctx.dryRun) {
            ns.workflows.push(comfyWf);
            continue;
          }
          files = await generateComfy(comfyWf, ctx);
        }
        ctx.rec.cost.credits += credits;
        for (const f of files) {
          const name = `${d.outputName || 'output'}_${stamp}_s${seed}_${produced.length + 1}${f.ext}`;
          fs.mkdirSync(filesDir, { recursive: true });
          fs.writeFileSync(path.join(filesDir, name), f.buffer);
          const rec = {
            id: newId('o'),
            kind: MESH_RE.test(f.ext) ? 'mesh' : 'image',
            file: name,
            url: fileUrl(ctx.rec.projectId, ctx.rec.assetId, name),
            path: path.join(filesDir, name),
            createdAt: now(),
            approved: false,
            provenance: { runId: ctx.rec.id, graphId: ctx.rec.graphId, graphVersion: ctx.rec.graphVersion, nodeId: node.id, workflowNodeId: wf.nodeId, ...meta },
          };
          produced.push(rec);
          if (rec.kind === 'image') items.push({ file: rec.path });
          copyToOutputDir(ctx.config, name, f.buffer, rec);
        }
      } catch (e) {
        failedSeeds++;
        warn(ctx, node.id, `seed ${seed} failed: ${e.message}`);
        if (e.details) ns.errorDetails = e.details;
      }
    }
    delete ns.progress;
    if (ctx.dryRun) return { out: { kind: 'image', items: [] } };
    if (!produced.length) throw new RunError('GENERATION_FAILED', ctx.rec.nodes[node.id].warnings?.slice(-1)[0] || 'No outputs were produced.');

    store.addOutputs(ctx.rec.projectId, ctx.rec.assetId, produced);
    ns.outputs = produced.map((o) => o.id);
    ctx.rec.outputs.push(...ns.outputs);
    if (!failedSeeds && !ctx.handle.cancelled) {
      cache[key] = { runId: ctx.rec.id, outputIds: ns.outputs, files: produced.map((o) => o.file), at: now() };
      store.writeJsonAtomic(cacheFile, cache);
    }
    return { out: { kind: 'image', items } };
  }

  async function generateComfy(comfyWf, ctx) {
    const { comfyUrl, comfyApiKey } = ctx.config;
    const payload = { prompt: comfyWf, ...(comfyApiKey ? { extra_data: { api_key_comfy_org: comfyApiKey } } : {}) };
    let sub;
    try {
      sub = await proxyRequest(comfyUrl, 'POST', '/prompt', payload);
    } catch (e) {
      throw new RunError('COMFY_UNREACHABLE', `Can't reach ComfyUI at ${comfyUrl} (${e.code || e.message}). Is it running? Set it with POST /api/config {"comfyUrl": …}.`);
    }
    const nodeErrors = sub.data?.node_errors && Object.keys(sub.data.node_errors).length ? sub.data.node_errors : null;
    if (sub.status !== 200 || !sub.data?.prompt_id || nodeErrors) {
      const msg = nodeErrors
        ? Object.entries(nodeErrors).map(([id, e]) => `${id} ${e.class_type || ''}: ${(e.errors || []).map((x) => x.message).join(', ')}`).join('; ')
        : JSON.stringify(sub.data?.error || sub.data);
      throw new RunError('COMFY_REJECTED', `ComfyUI rejected the workflow: ${msg}`, { nodeErrors });
    }
    const promptId = sub.data.prompt_id;
    const start = Date.now();
    let entry = null;
    while (Date.now() - start < 15 * 60 * 1000) {
      if (ctx.handle.cancelled) throw new RunError('CANCELLED', 'cancelled');
      await new Promise((r) => setTimeout(r, 1000));
      const h = await proxyRequest(comfyUrl, 'GET', `/history/${promptId}`);
      entry = h.data?.[promptId];
      if (entry) break;
    }
    if (!entry) throw new RunError('COMFY_TIMEOUT', `ComfyUI prompt ${promptId} did not finish in 15 minutes.`);
    if (entry.status?.status_str === 'error') {
      const m = (entry.status.messages || []).filter((x) => x[0] === 'execution_error').map((x) => x[1]?.exception_message).join('; ');
      throw new RunError('COMFY_EXECUTION_ERROR', m || 'ComfyUI execution error');
    }
    const files = [];
    for (const [outKey, out] of Object.entries(entry.outputs || {})) {
      for (const img of out.images || []) {
        if (img.type === 'temp') continue; // previews
        const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
        const { buffer } = await fetchComfyBuffer(comfyUrl, `/view?${q}`);
        files.push({ buffer, ext: path.extname(img.filename).toLowerCase() || '.png', node: outKey });
      }
      const meshes = [];
      for (const arr of [out.result, out.text]) if (Array.isArray(arr)) for (const x of arr) if (typeof x === 'string' && MESH_RE.test(x)) meshes.push(x);
      for (const x of [...(out.gltf || []), ...(out.glb || [])]) {
        const f = typeof x === 'string' ? x : x?.filename;
        if (f) meshes.push(f);
      }
      for (const m of meshes) {
        const base = path.basename(m);
        let got = null;
        for (const sub2 of ['mesh', '']) {
          try {
            got = await fetchComfyBuffer(comfyUrl, `/view?${new URLSearchParams({ filename: base, subfolder: sub2, type: 'output' })}`);
            break;
          } catch {
            /* try next */
          }
        }
        if (got) files.push({ buffer: got.buffer, ext: path.extname(base).toLowerCase(), node: outKey });
      }
    }
    return files;
  }

  async function generateBfl(template, params, inputValues, ctx) {
    if (ctx.dryRun) return [];
    const p = { ...params };
    let endpoint = template.bfl_endpoint || '/v1/flux-pro-1.1';
    if (p.model) endpoint = `/v1/${p.model}`;
    const prompt = Object.values(inputValues).find((v) => v.kind === 'prompt')?.positive || '';
    const img = Object.values(inputValues).find((v) => v.kind === 'image');
    const image = img ? (await itemBytes(img.item, ctx.config.comfyUrl)).buffer.toString('base64') : null;
    const { buffer } = await runBfl({ apiKey: ctx.config.bflApiKey, endpoint, prompt, params: p, image, isCancelled: () => ctx.handle.cancelled });
    return [{ buffer, ext: p.output_format === 'jpeg' ? '.jpg' : '.png' }];
  }

  // ── Shared helpers for generic nodes ──────────

  const kindOfExt = (ext) => (MESH_RE.test(ext) ? 'mesh' : 'image');

  /** A test input value → the same shape upstream nodes produce. */
  function resolveOverride(v, ctx) {
    if (v && typeof v === 'object' && typeof v.text === 'string') return { kind: 'prompt', positive: v.text, negative: '' };
    if (typeof v === 'string') return { kind: 'prompt', positive: v, negative: '' };
    if (v?.imageUrl) {
      const item = itemFromData({ imageUrl: v.imageUrl });
      if (!item) throw new Error(`can't find image ${v.imageUrl}`);
      return { kind: 'image', items: [item] };
    }
    if (v?.outputId) {
      const o = (store.getAsset(ctx.rec.projectId, ctx.rec.assetId).outputs || []).find((x) => x.id === v.outputId);
      if (!o) throw new Error(`no output ${v.outputId} on this asset`);
      return { kind: o.kind === 'mesh' ? 'mesh' : 'image', items: [{ file: o.path }] };
    }
    if (v?.path) {
      if (!fs.existsSync(v.path)) throw new Error(`no file at ${v.path}`);
      return { kind: kindOfExt(path.extname(v.path)), items: [{ file: v.path }] };
    }
    if (v?.json !== undefined) return { kind: 'json', value: v.json };
    throw new Error('expected { text } | { imageUrl } | { outputId } | { path } | { json }');
  }

  /** Save produced files on the asset as outputs. files: [{ buffer, ext, socket? }] */
  function persistFiles(ctx, node, files, provenance, nameBase) {
    const { files: filesDir } = dirs(ctx.rec.projectId, ctx.rec.assetId);
    fs.mkdirSync(filesDir, { recursive: true });
    const stamp = ctx.rec.id.slice(2, 8);
    return files.map((f, i) => {
      const name = `${(nameBase || 'output').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 40)}${f.suffix ? `_${f.suffix}` : ''}_${stamp}_${Date.now().toString(36).slice(-4)}${i}${f.ext}`;
      fs.writeFileSync(path.join(filesDir, name), f.buffer);
      const rec = {
        id: newId('o'),
        kind: kindOfExt(f.ext),
        file: name,
        url: fileUrl(ctx.rec.projectId, ctx.rec.assetId, name),
        path: path.join(filesDir, name),
        createdAt: now(),
        approved: false,
        provenance: { runId: ctx.rec.id, graphId: ctx.rec.graphId, graphVersion: ctx.rec.graphVersion, nodeId: node.id, ...provenance, ...(f.socket ? { socket: f.socket } : {}) },
      };
      copyToOutputDir(ctx.config, name, f.buffer, rec);
      return rec;
    });
  }

  function readCache(ctx) {
    const { cache } = dirs(ctx.rec.projectId, ctx.rec.assetId);
    return fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : {};
  }
  function writeCache(ctx, key, entry) {
    const { cache } = dirs(ctx.rec.projectId, ctx.rec.assetId);
    const all = fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : {};
    all[key] = { ...entry, runId: ctx.rec.id, at: now() };
    store.writeJsonAtomic(cache, all);
  }
  /** Socket values from a cache entry: { sockets: { name: { type, files?: [file], text? } } }. */
  function fromCache(ctx, node, key) {
    const hit = readCache(ctx)[key];
    if (!hit || ctx.forced(node.id) || ctx.dryRun) return null;
    const { files: filesDir } = dirs(ctx.rec.projectId, ctx.rec.assetId);
    const allFiles = Object.values(hit.sockets || {}).flatMap((s) => s.files || []);
    if (!allFiles.every((f) => fs.existsSync(path.join(filesDir, f)))) return null;
    const ns = ctx.rec.nodes[node.id];
    ns.status = 'cached';
    ns.cachedFrom = hit.runId;
    ns.outputs = hit.outputIds || [];
    ctx.rec.outputs.push(...ns.outputs);
    const out = {};
    for (const [name, s] of Object.entries(hit.sockets || {})) out[name] = socketValue(s.type, (s.files || []).map((f) => path.join(filesDir, f)), s.text);
    return out;
  }
  function socketValue(type, filePaths, text) {
    if (type === 'text') return { kind: 'prompt', positive: text ?? '', negative: '' };
    if (type === 'json') {
      try {
        return { kind: 'json', value: JSON.parse(text ?? 'null') };
      } catch {
        return { kind: 'json', value: text };
      }
    }
    if (!filePaths.length && text !== undefined) return { kind: 'prompt', positive: text, negative: '' };
    const kind = type === 'mesh' || (type === 'any' && filePaths.length && MESH_RE.test(filePaths[0])) ? 'mesh' : 'image';
    return { kind, items: filePaths.map((file) => ({ file })) };
  }
  const textOf = (v) => (v?.kind === 'prompt' ? v.positive : v?.kind === 'json' ? JSON.stringify(v.value) : typeof v?.text === 'string' ? v.text : null);

  // ── ComfyUI node: a workflow carried inside the node ──

  async function runComfyNode(node, inputs, ctx) {
    const d = generic.validateGeneric('comfy', JSON.parse(JSON.stringify(node.data || {})));
    const ns = ctx.rec.nodes[node.id];
    const given = {};
    const prov = {};
    for (const i of d.inputs) {
      const v = inputs[i.name];
      if (!v) {
        if (!i.optional) throw new RunError('MISSING_INPUT', `Input "${i.name}" (${i.type}) is not connected.`, { inputs: d.inputs.map((x) => `${x.name}:${x.type}${x.optional ? '?' : ''}`) });
        continue;
      }
      if (i.type === 'text') {
        const text = textOf(v);
        if (text === null) throw new RunError('TYPE_MISMATCH', `Input "${i.name}" wants text.`);
        given[i.name] = { text };
        prov[i.name] = { text };
      } else {
        const item = v.kind === 'image' ? v.items?.[0] : null;
        if (!item) throw new RunError('TYPE_MISMATCH', `Input "${i.name}" wants an image.`);
        given[i.name] = { item };
        prov[i.name] = { image: fingerprint(item) };
      }
    }
    const seedSetting = d.settings.find((s) => s.type === 'seed');
    const baseSeed = seedSetting ? Number(generic.settingValue(d, seedSetting)) : undefined;
    const seeds = seedSetting ? seedsFor({ count: d.count, seedMode: d.seedMode, baseSeed }) : Array(d.count).fill(null);
    const values = Object.fromEntries(d.settings.map((s) => [s.name, generic.settingValue(d, s)]));
    const key = sha1(JSON.stringify({ k: 'comfy', wf: d.workflow, inputs: d.inputs, settings: d.settings, outputs: d.outputs, values, seeds, prov }));
    ns.cacheKey = key;
    const cached = fromCache(ctx, node, key);
    if (cached) return cached;

    // Upload images once.
    for (const [name, g] of Object.entries(given)) if (g.item) g.comfyName = await toComfy(g.item, ctx, name);

    const sockets = Object.fromEntries(d.outputs.map((o) => [o.name, { type: o.type, files: [], recs: [] }]));
    const credits = 0;
    let failed = 0;
    if (ctx.dryRun) ns.workflows = [];
    const label = d.label || 'comfy';
    for (const [n, seed] of seeds.entries()) {
      if (ctx.handle.cancelled) break;
      ns.progress = `${n + 1}/${seeds.length}`;
      saveRecord(ctx.rec);
      const wf = JSON.parse(JSON.stringify(d.workflow));
      const set = (bind, value) => bind.forEach((b) => wf[b.node] && (wf[b.node].inputs[b.field] = value));
      for (const s of d.settings) {
        const v = s === seedSetting && seed !== null ? seed : values[s.name];
        if (v !== undefined) set(s.bind, v);
      }
      for (const i of d.inputs) {
        const g = given[i.name];
        if (g) set(i.bind, g.text !== undefined ? g.text : g.comfyName);
      }
      for (const x of Object.values(wf)) if (x.class_type === 'SaveImage' && x.inputs) x.inputs.filename_prefix = `${label.replace(/[^a-z0-9_-]+/gi, '_')}_${ctx.rec.id.slice(2, 8)}`;
      if (ctx.dryRun) {
        ns.workflows.push(wf);
        continue;
      }
      try {
        const files = await generateComfy(wf, ctx);
        for (const o of d.outputs) {
          const mine = files.filter((f) => kindOfExt(f.ext) === o.type && (!o.from || o.from.includes(f.node)));
          const recs = persistFiles(ctx, node, mine.map((f) => ({ ...f, socket: o.name })), { kind: 'comfy', label, seed, params: { ...values, ...(seedSetting && seed !== null ? { [seedSetting.name]: seed } : {}) }, inputs: prov, prompt: prov.prompt ? { positive: prov.prompt.text } : null }, label);
          sockets[o.name].recs.push(...recs);
        }
      } catch (e) {
        failed++;
        warn(ctx, node.id, `${seed !== null ? `seed ${seed}` : `run ${n + 1}`} failed: ${e.message}`);
        if (e.details) ns.errorDetails = e.details;
      }
    }
    delete ns.progress;
    if (ctx.dryRun) return {};
    const allRecs = Object.values(sockets).flatMap((s) => s.recs);
    if (!allRecs.length) throw new RunError('GENERATION_FAILED', ns.warnings?.slice(-1)[0] || 'The workflow produced no files for the declared outputs (check outputs[].from and that the workflow saves its results).');
    store.addOutputs(ctx.rec.projectId, ctx.rec.assetId, allRecs);
    ns.outputs = allRecs.map((o) => o.id);
    ctx.rec.outputs.push(...ns.outputs);
    ctx.rec.cost.credits += credits;
    if (!failed && !ctx.handle.cancelled) {
      writeCache(ctx, key, { outputIds: ns.outputs, sockets: Object.fromEntries(Object.entries(sockets).map(([k, s]) => [k, { type: s.type, files: s.recs.map((r) => r.file) }])) });
    }
    return Object.fromEntries(Object.entries(sockets).map(([k, s]) => [k, socketValue(s.type, s.recs.map((r) => r.path))]));
  }

  // ── Agent node: work done by Claude Code (headless) with MCP tools ──

  const jobs = new Map(); // jobId → job (live while its agent runs)
  const PORT = process.env.PORT || 3002;

  function agentConfig(config) {
    const a = config.agent || {};
    return {
      command: a.command || 'claude',
      args: Array.isArray(a.args) ? a.args : [],
      mcpServers: a.mcpServers && typeof a.mcpServers === 'object' ? a.mcpServers : {},
      model: a.model || '',
      permissionMode: a.permissionMode || 'dontAsk',
      maxTurns: Number(a.maxTurns) || 80,
      extraArgs: Array.isArray(a.extraArgs) ? a.extraArgs : [],
    };
  }

  function agentStatus() {
    const a = agentConfig(configRef());
    return { command: a.command, args: a.args, tools: Object.keys(a.mcpServers), model: a.model || null, permissionMode: a.permissionMode, maxTurns: a.maxTurns, running: [...jobs.values()].map((j) => ({ jobId: j.id, runId: j.rec.id, nodeId: j.nodeId, revisions: j.revisions.length })) };
  }

  /** Make an input available to the agent as a file path or text. */
  async function materialize(v, socket, jobDir, ctx) {
    const base = { name: socket.name, type: socket.type };
    const text = textOf(v);
    if (text !== null && v.kind !== 'image' && v.kind !== 'mesh') return { ...base, text };
    if (v.kind === 'model' && v.url) {
      const p = localFromUrl(v.url);
      if (!p) throw new RunError('MISSING_INPUT', `Input "${socket.name}": model file ${v.url} not found locally.`);
      return { ...base, path: p };
    }
    const item = v.items?.[0];
    if (!item) throw new RunError('MISSING_INPUT', `Input "${socket.name}" has no value.`);
    if (item.file) return { ...base, path: item.file };
    const { buffer, ext } = await itemBytes(item, ctx.config.comfyUrl);
    const p = path.join(jobDir, 'inputs', `${socket.name}${ext}`);
    fs.writeFileSync(p, buffer);
    return { ...base, path: p };
  }

  function agentPrompt(d, job) {
    const outs = d.outputs.map((o) => `${o.name} (${o.type})`).join(', ');
    return [
      'You are an agent node inside Nodus Operandi, a creative-asset pipeline. You run unattended: nobody will answer questions, so make reasonable choices yourself.',
      '',
      '## Your task',
      d.prompt.trim(),
      '',
      '## How to work',
      `1. Call get_job first. It shows your inputs (reference images inline, file paths for files), the outputs you must produce, and your limits.`,
      `2. Use your tools${d.tools.length ? ` (${d.tools.join(', ')})` : ''} to do the work. Save every file you make under ${job.workDir} (absolute paths).`,
      `3. After each meaningful attempt, render or save a preview image and call submit_revision with the file paths, a one-line note on what changed, and a 0–10 score for how well it matches the task. Include the model/file itself when the output is a file.`,
      `4. Limits, enforced by Nodus: at most ${d.limits.maxRevisions} revision(s) and ${Math.round(d.limits.timeLimitSec / 60 * 10) / 10} minute(s). submit_revision tells you what is left. When satisfied, or with one revision or about a minute left, call finish with a value for every output: ${outs}. Files are absolute paths; text is plain text.`,
      '5. Stop right after calling finish.',
    ].join('\n');
  }

  function jobFor(jid, token) {
    const job = jobs.get(jid);
    if (!job || job.token !== token) throw new RunError('JOB_NOT_FOUND', 'No such running job (it may have finished or timed out).', undefined, 404);
    return job;
  }

  function jobBrief(jid, token) {
    const job = jobFor(jid, token);
    const d = job.d;
    return {
      jobId: job.id,
      task: d.prompt,
      inputs: job.inputs,
      outputs: d.outputs,
      tools: d.tools,
      workDir: job.workDir,
      limits: d.limits,
      revisionsUsed: job.revisions.length,
      revisionsLeft: Math.max(0, d.limits.maxRevisions - job.revisions.length),
      secondsLeft: Math.max(0, Math.round((job.deadline - Date.now()) / 1000)),
      revisions: job.revisions.map((r) => ({ n: r.n, note: r.note, score: r.score, files: r.files.map((f) => f.path) })),
    };
  }

  function checkFile(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new RunError('BAD_FILE', `File paths must be absolute: ${JSON.stringify(p)}`);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new RunError('BAD_FILE', `No file at ${p}`);
    if (fs.statSync(p).size > 500 * 1024 * 1024) throw new RunError('BAD_FILE', `${p} is larger than 500 MB`);
    return p;
  }

  function jobRevision(jid, token, { note = '', files = [], score } = {}) {
    const job = jobFor(jid, token);
    const d = job.d;
    if (job.finished) throw new RunError('JOB_FINISHED', 'finish was already called; stop now.', undefined, 409);
    if (Date.now() > job.deadline) {
      job.hitTimeLimit = true;
      throw new RunError('TIME_UP', 'The time limit is reached. Call finish now with your best files.', undefined, 409);
    }
    if (job.revisions.length >= d.limits.maxRevisions) {
      throw new RunError('REVISION_LIMIT', `No revisions left (limit ${d.limits.maxRevisions}). Call finish now with your best files.`, undefined, 409);
    }
    if (!Array.isArray(files) || !files.length) throw new RunError('BAD_FILE', 'submit_revision needs at least one file (a preview render).');
    const paths = files.map(checkFile);
    const n = job.revisions.length + 1;
    const recs = persistFiles(
      job.ctx,
      job.node,
      paths.map((p) => ({ buffer: fs.readFileSync(p), ext: path.extname(p).toLowerCase() || '.bin' })),
      { kind: 'agent', label: d.label || 'agent', revision: n, note: String(note), score: score ?? null, prompt: { positive: d.prompt } },
      `${d.label || 'agent'}_r${n}`,
    );
    store.addOutputs(job.rec.projectId, job.rec.assetId, recs);
    job.revisions.push({ n, note: String(note), score: typeof score === 'number' ? score : null, files: recs.map((r, i) => ({ path: r.path, src: paths[i], kind: r.kind, id: r.id })) });
    const ns = job.rec.nodes[job.nodeId];
    ns.progress = `revision ${n}/${d.limits.maxRevisions}`;
    ns.outputs = [...(ns.outputs || []), ...recs.map((r) => r.id)];
    job.rec.outputs.push(...recs.map((r) => r.id));
    saveRecord(job.rec);
    const left = d.limits.maxRevisions - n;
    const secs = Math.max(0, Math.round((job.deadline - Date.now()) / 1000));
    return { revision: n, revisionsLeft: left, secondsLeft: secs, outputs: recs.map((r) => r.id), message: left ? `Revision ${n} saved. ${left} left, ${secs}s left.` : `Revision ${n} saved — that was the last one. Call finish now.` };
  }

  function jobFinish(jid, token, { outputs = {}, note = '' } = {}) {
    const job = jobFor(jid, token);
    if (job.finished) throw new RunError('JOB_FINISHED', 'finish was already called.', undefined, 409);
    const d = job.d;
    const clean = {};
    for (const [k, v] of Object.entries(outputs || {})) {
      const o = d.outputs.find((x) => x.name === k);
      if (!o) throw new RunError('UNKNOWN_SOCKET', `No output "${k}".`, { outputs: d.outputs.map((x) => `${x.name} (${x.type})`) });
      if (['image', 'mesh'].includes(o.type) || (o.type === 'any' && typeof v === 'string' && path.isAbsolute(v))) clean[k] = { path: checkFile(v) };
      else clean[k] = { text: typeof v === 'string' ? v : JSON.stringify(v) };
    }
    if (Date.now() > job.deadline) job.hitTimeLimit = true;
    job.finished = { outputs: clean, note: String(note) };
    // Give the agent a moment to wrap up, then stop it.
    setTimeout(() => job.stop?.('finished'), 30000).unref?.();
    const missing = d.outputs.filter((o) => !clean[o.name]).map((o) => o.name);
    return { ok: true, message: missing.length ? `Finished. Not provided (best revision used instead): ${missing.join(', ')}. You can stop now.` : 'Finished. You can stop now.' };
  }

  async function runAgentNode(node, inputs, ctx) {
    const d = generic.validateGeneric('agent', JSON.parse(JSON.stringify(node.data || {})));
    if (!d.prompt.trim()) throw new RunError('NO_PROMPT', 'This agent node has no prompt — say what it should do.');
    const cfg = agentConfig(ctx.config);
    for (const t of d.tools) {
      if (!cfg.mcpServers[t]) throw new RunError('UNKNOWN_TOOL', `Tool server "${t}" is not configured. Add it to config.agent.mcpServers (POST /api/config).`, { configured: Object.keys(cfg.mcpServers) });
    }
    const ns = ctx.rec.nodes[node.id];
    const { base } = dirs(ctx.rec.projectId, ctx.rec.assetId);
    const jobId = newId('j');
    const jobDir = path.join(base, 'jobs', jobId);
    fs.mkdirSync(path.join(jobDir, 'inputs'), { recursive: true });
    fs.mkdirSync(path.join(jobDir, 'work'), { recursive: true });

    const jobInputs = [];
    const prov = {};
    for (const i of d.inputs) {
      const v = inputs[i.name];
      if (!v) {
        if (!i.optional) throw new RunError('MISSING_INPUT', `Input "${i.name}" (${i.type}) is not connected.`, { inputs: d.inputs.map((x) => `${x.name}:${x.type}`) });
        continue;
      }
      const m = await materialize(v, i, jobDir, ctx);
      jobInputs.push(m);
      prov[i.name] = m.path ? `file:${sha1(fs.readFileSync(m.path))}` : m.text;
    }
    const key = sha1(JSON.stringify({ k: 'agent', prompt: d.prompt, tools: d.tools, inputs: d.inputs, outputs: d.outputs, limits: d.limits, model: d.model, prov }));
    ns.cacheKey = key;
    const cached = fromCache(ctx, node, key);
    if (cached) {
      fs.rmSync(jobDir, { recursive: true, force: true });
      return cached;
    }

    const job = { id: jobId, token: crypto.randomBytes(16).toString('hex'), nodeId: node.id, node, rec: ctx.rec, ctx, d, inputs: jobInputs, dir: jobDir, workDir: path.join(jobDir, 'work'), revisions: [], finished: null, deadline: Date.now() + d.limits.timeLimitSec * 1000 };
    const prompt = agentPrompt(d, job);
    const mcpConfig = {
      mcpServers: {
        nodus_job: {
          command: process.execPath,
          args: [path.join(rootDir, 'mcp', 'job-server.mjs')],
          env: { NODUS_URL: `http://127.0.0.1:${PORT}`, NODUS_JOB_ID: job.id, NODUS_JOB_TOKEN: job.token },
        },
        ...Object.fromEntries(d.tools.map((t) => [t, cfg.mcpServers[t]])),
      },
    };
    const cfgPath = path.join(jobDir, 'mcp-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2));
    const allowed = ['mcp__nodus_job__*', ...d.tools.map((t) => `mcp__${t}__*`)];
    const args = [
      ...cfg.args,
      '-p',
      'Follow the task in the piped input.',
      '--verbose',
      '--output-format',
      'stream-json',
      '--mcp-config',
      cfgPath,
      '--strict-mcp-config',
      '--permission-mode',
      cfg.permissionMode,
      '--allowedTools',
      allowed.join(','),
      '--disallowedTools',
      'Bash,Edit,Write,NotebookEdit,WebFetch',
      '--max-turns',
      String(cfg.maxTurns),
      ...((d.model || cfg.model) ? ['--model', d.model || cfg.model] : []),
      ...cfg.extraArgs,
    ];
    if (ctx.dryRun) {
      ns.agentPlan = { command: cfg.command, args, prompt, tools: d.tools };
      fs.rmSync(jobDir, { recursive: true, force: true });
      return {};
    }
    fs.writeFileSync(path.join(jobDir, 'prompt.md'), prompt);
    jobs.set(job.id, job);
    ns.agent = { jobId: job.id, revisions: 0, maxRevisions: d.limits.maxRevisions, timeLimitSec: d.limits.timeLimitSec, costUsd: null, turns: 0 };
    ns.progress = `starting agent…`;
    saveRecord(ctx.rec);

    const log = fs.createWriteStream(path.join(jobDir, 'agent.log'));
    const tail = [];
    const exit = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(cfg.command, args, { cwd: jobDir, env: { ...process.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '5000' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        resolve({ error: e });
        return;
      }
      let stopping = null;
      job.stop = (why) => {
        if (stopping || child.exitCode !== null) return;
        stopping = why;
        child.kill('SIGINT'); // ends the turn cleanly
        setTimeout(() => child.exitCode === null && child.kill('SIGTERM'), 15000).unref?.();
        setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 25000).unref?.();
      };
      const timer = setInterval(() => {
        if (Date.now() > job.deadline + 20000) job.stop('time limit'); // 20s grace to call finish
        else if (ctx.handle.cancelled) job.stop('cancelled');
      }, 1000);
      let buf = '';
      child.stdout.on('data', (chunk) => {
        log.write(chunk);
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const m = JSON.parse(line);
            if (m.type === 'assistant') {
              ns.agent.turns++;
              const txt = (m.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').trim();
              if (txt) tail.push(txt.slice(0, 300));
            } else if (m.type === 'result') {
              if (typeof m.total_cost_usd === 'number') ns.agent.costUsd = m.total_cost_usd;
              if (m.is_error || (m.subtype && m.subtype !== 'success')) tail.push(`result: ${m.subtype || 'error'} ${String(m.result || '').slice(0, 300)}`);
            } else if (m.type === 'system' && m.subtype === 'init' && Array.isArray(m.mcp_servers)) {
              const bad = m.mcp_servers.filter((x) => x.status && x.status !== 'connected');
              if (bad.length) tail.push(`MCP servers not connected: ${bad.map((x) => `${x.name} (${x.status})`).join(', ')}`);
            }
          } catch {
            tail.push(line.slice(0, 300));
          }
          if (tail.length > 20) tail.shift();
        }
      });
      child.stderr.on('data', (chunk) => {
        log.write(chunk);
        tail.push(String(chunk).trim().slice(0, 300));
        if (tail.length > 20) tail.shift();
      });
      child.on('error', (e) => {
        clearInterval(timer);
        resolve({ error: e });
      });
      child.on('close', (code) => {
        clearInterval(timer);
        resolve({ code, stopping });
      });
      child.stdin.end(prompt);
    });
    log.end();
    jobs.delete(job.id);
    delete ns.progress;
    ns.agent.revisions = job.revisions.length;
    ns.agent.finished = !!job.finished;
    if (exit.stopping === 'time limit' || job.hitTimeLimit) {
      ns.agent.timedOut = true;
      warn(ctx, node.id, exit.stopping === 'time limit' ? 'time limit reached — agent stopped; using its best revision' : 'time limit reached — agent wrapped up with what it had');
    }
    if (exit.error) {
      const hint = exit.error.code === 'ENOENT' ? ` Install Claude Code, or set config.agent.command to its full path (run "where claude" / "which claude").` : '';
      throw new RunError('AGENT_START_FAILED', `Couldn't start "${cfg.command}": ${exit.error.message}.${hint}`);
    }
    if (exit.stopping === 'cancelled') throw new RunError('CANCELLED', 'cancelled');

    // Final outputs: what finish named, else the best revision (highest score, else latest).
    const best = [...job.revisions].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.n - a.n)[0];
    const latestOfKind = (kind) => {
      const pool = best ? [best, ...[...job.revisions].reverse()] : [];
      for (const r of pool) {
        const f = r.files.find((x) => x.kind === kind);
        if (f) return f;
      }
      return null;
    };
    const result = {};
    const finalRecs = [];
    const sockets = {};
    for (const o of d.outputs) {
      const given = job.finished?.outputs?.[o.name];
      if (given?.text !== undefined) {
        result[o.name] = socketValue(o.type, [], given.text);
        sockets[o.name] = { type: o.type, text: given.text };
        continue;
      }
      if (given?.path) {
        const existing = job.revisions.flatMap((r) => r.files).find((f) => f.src === given.path || f.path === given.path);
        let file = existing?.path;
        if (!file) {
          const [rec] = persistFiles(ctx, node, [{ buffer: fs.readFileSync(given.path), ext: path.extname(given.path).toLowerCase() || '.bin', socket: o.name }], { kind: 'agent', label: d.label || 'agent', final: true, note: job.finished.note, prompt: { positive: d.prompt } }, `${d.label || 'agent'}_${o.name}`);
          finalRecs.push(rec);
          file = rec.path;
        }
        result[o.name] = socketValue(o.type, [file]);
        sockets[o.name] = { type: o.type, files: [path.basename(file)] };
        continue;
      }
      const want = o.type === 'mesh' ? 'mesh' : o.type === 'image' || o.type === 'any' ? 'image' : null;
      const f = want ? latestOfKind(want) : null;
      if (f) {
        result[o.name] = socketValue(o.type, [f.path]);
        sockets[o.name] = { type: o.type, files: [path.basename(f.path)] };
      } else if (o.type === 'text' && best) {
        result[o.name] = socketValue('text', [], best.note);
        sockets[o.name] = { type: 'text', text: best.note };
      }
    }
    if (finalRecs.length) {
      store.addOutputs(ctx.rec.projectId, ctx.rec.assetId, finalRecs);
      ns.outputs = [...(ns.outputs || []), ...finalRecs.map((r) => r.id)];
      ctx.rec.outputs.push(...finalRecs.map((r) => r.id));
    }
    if (!Object.keys(result).length) {
      throw new RunError('AGENT_NO_RESULT', `The agent ended without submitting anything${ns.agent.timedOut ? ' (time limit reached)' : ''}. Last messages: ${tail.slice(-4).join(' | ') || '(none)'}`);
    }
    if (exit.code && !job.finished && !job.revisions.length) warn(ctx, node.id, `agent exited with code ${exit.code}`);
    if (job.finished && !ns.agent.timedOut) {
      writeCache(ctx, key, { outputIds: ns.outputs || [], sockets });
    }
    return result;
  }

  // ── Tripo node: image → 3D through Tripo's own API ──
  // One paid task per run. The task id is written to the run record and to
  // tripo-pending.json (keyed like the cache) as soon as Tripo hands it out, so a
  // restart, a cancel or a timeout doesn't lose a task that is already paid for:
  // the next run of the same node with the same settings and image picks it up.

  const TRIPO_HELP = 'Set it in Settings (Tripo API key) or POST /api/config {"tripoApiKey": "tsk_…"}. Keys: https://developers.tripo3d.com/en/keys';

  function tripoRunError(e) {
    if (e instanceof RunError) return e;
    const hint = e.suggestion ? ` ${e.suggestion}.` : '';
    const req = e.requestId ? ` (request ${e.requestId})` : '';
    const details = { httpStatus: e.httpStatus || undefined, tripoCode: e.tripoCode ?? undefined, requestId: e.requestId || undefined };
    switch (e.kind) {
      case 'no_key':
        return new RunError('TRIPO_NO_KEY', `No Tripo API key configured. ${TRIPO_HELP}`);
      case 'auth':
        return new RunError('TRIPO_AUTH', `Tripo rejected the API key: ${e.message}.${hint} Check the key (it is shown only once when created). ${TRIPO_HELP}`, details);
      case 'insufficient_balance':
        return new RunError('TRIPO_INSUFFICIENT_BALANCE', `Tripo: not enough credits for this task${e.balance ? ` (balance ${e.balance.balance} credits, ${e.balance.frozen} frozen)` : ''}.${hint || ' Top up at https://developers.tripo3d.com.'} Lower-cost options: texture off, texture_quality standard, P1 instead of P2.`, details);
      case 'forbidden':
        return new RunError('TRIPO_FORBIDDEN', `Tripo refused the request (HTTP 403): ${e.message}.${hint}${req}`, details);
      case 'rate_limited':
        return new RunError('TRIPO_RATE_LIMITED', `Tripo rate or concurrency limit hit (${e.message}), still refused after retrying. Wait a minute and run again, or run fewer Tripo nodes at once (default 10 concurrent H-series tasks per account).${req}`, details);
      case 'invalid_image':
        return new RunError('TRIPO_INVALID_IMAGE', `Tripo can't use the input image: ${e.message}.${hint} Tripo wants a PNG/JPEG/WebP under 20 MB, at least 256×256, showing one object.${req}`, details);
      case 'content_policy':
        return new RunError('TRIPO_CONTENT_POLICY', `Tripo refused the image on content policy grounds: ${e.message}.${req}`, details);
      case 'version_retired':
        return new RunError('TRIPO_MODEL_RETIRED', `Tripo has retired this model version: ${e.message}. Pick another "model".${req}`, details);
      case 'bad_request':
        return new RunError('TRIPO_BAD_OPTIONS', `Tripo rejected the request: ${e.message}.${hint}${req}`, details);
      case 'task_failed':
        return new RunError('TRIPO_TASK_FAILED', `${e.message}. Failed tasks are not charged. Try another image, or enable_image_autofix.`, details);
      case 'timeout':
        return new RunError('TRIPO_TIMEOUT', `${e.message} The task keeps going on Tripo; run the node again (same settings) to pick up its result without paying twice.`, details);
      case 'cancelled':
        return new RunError('CANCELLED', 'cancelled — the Tripo task keeps running on Tripo\'s side (there is no cancel in their API) and may be charged; run the node again with the same settings to collect its result.');
      case 'unreachable':
        return new RunError('TRIPO_UNREACHABLE', `${e.message} Check the internet connection${e.message.includes('openapi.tripo3d.com') ? '' : ' and config.tripoBaseUrl'}.`, details);
      case 'unavailable':
      case 'server_error':
        return new RunError('TRIPO_SERVER_ERROR', `Tripo server error (HTTP ${e.httpStatus}): ${e.message}. Try again later.${req}`, details);
      default:
        return new RunError('TRIPO_ERROR', `Tripo: ${e.message}${hint}${req}`, details);
    }
  }

  function tripoPending(ctx) {
    const file = path.join(dirs(ctx.rec.projectId, ctx.rec.assetId).base, 'tripo-pending.json');
    const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
    return {
      get: (key) => read()[key] || null,
      set: (key, v) => store.writeJsonAtomic(file, { ...read(), [key]: v }),
      del: (key) => {
        const all = read();
        if (key in all) {
          delete all[key];
          store.writeJsonAtomic(file, all);
        }
      },
    };
  }

  /** Bytes Tripo accepts: PNG/JPEG under 20 MB (anything else is converted). */
  async function tripoImage(item, ctx) {
    const { buffer, ext } = await itemBytes(item, ctx.config.comfyUrl);
    const ok = ['.png', '.jpg', '.jpeg'].includes(ext) && buffer.length < 19 * 1024 * 1024;
    if (ok) return { buffer, name: `input${ext}`, mime: ext === '.png' ? 'image/png' : 'image/jpeg' };
    const sharp = require('sharp');
    let out = await sharp(buffer).png().toBuffer();
    if (out.length >= 19 * 1024 * 1024) out = await sharp(buffer).resize(4096, 4096, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 92 }).toBuffer();
    const png = out[0] === 0x89;
    return { buffer: out, name: png ? 'input.png' : 'input.jpg', mime: png ? 'image/png' : 'image/jpeg' };
  }

  async function runTripoNode(node, inputs, ctx) {
    const d = node.data || {};
    const ns = ctx.rec.nodes[node.id];
    const item = firstImage(inputs.image);
    // In a dry run upstream generators produce no files; a connected input is enough.
    if (!item && !(ctx.dryRun && inputs.image)) throw new RunError('MISSING_INPUT', 'Tripo needs an image connected to its "image" input (an Image, Reference, Generate, ComfyUI node…).');
    const { body, problems, warnings } = tripoApi.buildRequest(d);
    if (problems.length) throw new RunError('TRIPO_BAD_OPTIONS', `These Tripo options don't go together: ${problems.join('; ')}. Nothing was sent to Tripo.`, { problems });
    for (const w of warnings) warn(ctx, node.id, w);
    const imageFp = fingerprint(item);
    const key = sha1(JSON.stringify({ k: 'tripo', body, image: imageFp }));
    ns.cacheKey = key;
    const cached = fromCache(ctx, node, key);
    if (cached) return cached;

    const baseUrl = ctx.config.tripoBaseUrl || tripoApi.DEFAULT_BASE_URL;
    if (ctx.dryRun) {
      ns.tripoRequest = { method: 'POST', url: `${baseUrl.replace(/\/+$/, '')}/generation/image-to-model`, body: { input: '<file_token from POST /files>', ...body } };
      return {};
    }
    const apiKey = ctx.config.tripoApiKey || process.env.TRIPO_API_KEY;
    if (!apiKey) throw tripoRunError({ kind: 'no_key' });
    const client = tripoApi.createTripoClient({ apiKey, baseUrl });
    const pending = tripoPending(ctx);
    const label = d.label || 'tripo';
    ns.tripo = { model: body.model, taskId: null, status: 'starting', progress: 0 };

    try {
      // Resume a task an earlier (interrupted, cancelled or timed-out) run already paid for.
      let taskId = null;
      const prior = pending.get(key);
      if (prior && Date.now() - Date.parse(prior.createdAt) < 6 * 24 * 3600 * 1000) {
        taskId = prior.taskId;
        ns.tripo.resumed = { fromRun: prior.runId, createdAt: prior.createdAt };
        warn(ctx, node.id, `resuming Tripo task ${taskId} started by run ${prior.runId} (not paying twice)`);
      }
      if (!taskId) {
        ns.progress = 'uploading image to Tripo';
        saveRecord(ctx.rec);
        const img = await tripoImage(item, ctx);
        const fileToken = await client.uploadImage(img.buffer, img.name, img.mime);
        if (ctx.handle.cancelled) throw new RunError('CANCELLED', 'cancelled (before a Tripo task was created — nothing charged)');
        ns.progress = 'creating Tripo task';
        saveRecord(ctx.rec);
        taskId = await client.createImageToModel({ input: fileToken, ...body });
        pending.set(key, { taskId, runId: ctx.rec.id, nodeId: node.id, createdAt: now() });
      }
      ns.tripo.taskId = taskId;
      ns.progress = 'tripo: queued';
      saveRecord(ctx.rec);

      let task;
      try {
        task = await client.waitForTask(taskId, {
          pollMs: Number(ctx.config.tripoPollMs) || 2000,
          timeoutMs: (Number(ctx.config.tripoTimeoutSec) || 900) * 1000,
          isCancelled: () => ctx.handle.cancelled,
          onProgress: (t) => {
            const p = `tripo: ${t.status || 'unknown'}${t.status === 'running' || t.progress ? ` ${t.progress ?? 0}%` : ''}`;
            ns.tripo.status = t.status;
            ns.tripo.progress = t.progress ?? 0;
            if (p !== ns.progress) {
              ns.progress = p;
              saveRecord(ctx.rec);
            }
          },
        });
      } catch (e) {
        // A finished-badly or unknown task won't produce anything: forget it so the next run starts fresh.
        if (e.kind === 'task_failed' || e.kind === 'not_found') pending.del(key);
        if (e.kind === 'not_found' && ns.tripo.resumed) throw new RunError('TRIPO_TASK_LOST', `Tripo no longer knows task ${taskId} (from run ${ns.tripo.resumed.fromRun}); run again to start a new one.`);
        throw e;
      }
      Object.assign(ns.tripo, {
        status: task.status,
        progress: 100,
        credits: task.credits_consumed ?? null,
        costAmount: task.cost_amount ?? null,
        currency: task.currency ?? null,
        filesExpireAt: task.files_expire_at ?? null,
      });

      // Download outputs (signed URLs, kept ~7 days by Tripo).
      ns.progress = 'downloading model';
      saveRecord(ctx.rec);
      const o = task.output || {};
      const urlOf = (...vals) => vals.map((x) => (x && typeof x === 'object' ? x.url : x)).find((x) => typeof x === 'string' && x);
      const modelUrl = urlOf(o.model_url, o.pbr_model_url, o.base_model_url, o.pbr_model, o.model, o.base_model);
      const previewUrl = urlOf(o.rendered_image_url, o.rendered_image, o.generated_image_url);
      if (!modelUrl) throw new RunError('TRIPO_NO_OUTPUT', `Tripo task ${taskId} succeeded but returned no model URL${task.files_expired ? ' (its files have expired)' : ''}. Output fields: ${Object.keys(o).join(', ') || 'none'}.`);
      const files = [];
      const mesh = await client.download(modelUrl);
      files.push({ buffer: mesh.buffer, ext: tripoApi.extFor(modelUrl, mesh.contentType, mesh.buffer, body.quad ? '.fbx' : '.glb'), socket: 'model' });
      if (previewUrl) {
        try {
          const pv = await client.download(previewUrl);
          files.push({ buffer: pv.buffer, ext: tripoApi.extFor(previewUrl, pv.contentType, pv.buffer, '.png'), socket: 'preview' });
        } catch (e) {
          warn(ctx, node.id, `couldn't download the preview image: ${e.message}`);
        }
      } else warn(ctx, node.id, 'Tripo returned no preview image');

      const { input: _omit, ...options } = body;
      const provenance = {
        kind: 'tripo',
        provider: 'tripo',
        label,
        taskId,
        model: body.model,
        options,
        seed: body.model_seed ?? null,
        textureSeed: body.texture_seed ?? null,
        inputs: { image: imageFp },
        credits: ns.tripo.credits,
        costAmount: ns.tripo.costAmount,
        currency: ns.tripo.currency,
        filesExpireAt: ns.tripo.filesExpireAt,
      };
      const recs = persistFiles(ctx, node, files, provenance, label);
      store.addOutputs(ctx.rec.projectId, ctx.rec.assetId, recs);
      pending.del(key);
      ns.outputs = recs.map((r) => r.id);
      ctx.rec.outputs.push(...ns.outputs);
      if (typeof ns.tripo.credits === 'number') {
        ctx.rec.cost.credits = Math.round((ctx.rec.cost.credits + ns.tripo.credits) * 100) / 100;
        const t = (ctx.rec.cost.tripo ??= { credits: 0, amount: 0, currency: ns.tripo.currency || null });
        t.credits = Math.round((t.credits + ns.tripo.credits) * 100) / 100;
        if (ns.tripo.costAmount != null) t.amount = Math.round((t.amount + Number(ns.tripo.costAmount)) * 100) / 100;
      } else warn(ctx, node.id, 'Tripo did not report the credits used');
      delete ns.progress;

      const sockets = {};
      for (const r of recs) (sockets[r.provenance.socket] ??= { type: r.provenance.socket === 'model' ? 'mesh' : 'image', files: [] }).files.push(r.file);
      writeCache(ctx, key, { outputIds: ns.outputs, sockets });
      return Object.fromEntries(Object.entries(sockets).map(([k, s]) => [k, socketValue(s.type, s.files.map((f) => path.join(dirs(ctx.rec.projectId, ctx.rec.assetId).files, f)))]));
    } catch (e) {
      delete ns.progress;
      if (e.kind === 'insufficient_balance') {
        try {
          e.balance = await client.getBalance();
        } catch {
          /* best effort */
        }
      }
      throw tripoRunError(e);
    }
  }

  // ── Material node: tiling PBR maps from the Python worker ──

  async function runMaterialNode(node, ctx) {
    const d = node.data || {};
    const ns = ctx.rec.nodes[node.id];
    const materials = getMaterials(rootDir, configRef);
    await materials.list(); // picks up new or edited recipes
    const job = { material: d.material, values: materials.resolveValues(d.material, d.values), seed: Number(d.seed) || 0, size: materials.SIZES.includes(d.size) ? d.size : '2048' };
    const build = materials.build(d.material);
    const key = sha1(JSON.stringify({ k: 'material', ...job, build }));
    ns.cacheKey = key;
    const cached = fromCache(ctx, node, key);
    if (cached) return cached;
    if (ctx.dryRun) {
      ns.materialRequest = job;
      return {};
    }
    ns.progress = `making ${job.size}px maps`;
    saveRecord(ctx.rec);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nodus-material-'));
    try {
      let r;
      try {
        r = await materials.cook({ ...job, dir: tmp }, { isCancelled: () => ctx.handle.cancelled });
      } catch (e) {
        if (ctx.handle.cancelled) throw new RunError('CANCELLED', 'cancelled');
        throw e;
      }
      if (ctx.handle.cancelled) throw new RunError('CANCELLED', 'cancelled');
      // Preview goes last: the asset's thumbnail is its newest image.
      const files = materials.SOCKETS.map((socket) => ({ buffer: fs.readFileSync(r.files[socket]), ext: '.png', socket, suffix: socket }));
      const provenance = { kind: 'material', label: d.label || '', ...job, build, library: r.library, displacement: r.displacement };
      const recs = persistFiles(ctx, node, files, provenance, d.label || d.material);
      store.addOutputs(ctx.rec.projectId, ctx.rec.assetId, recs);
      ns.outputs = recs.map((x) => x.id);
      ctx.rec.outputs.push(...ns.outputs);
      const sockets = Object.fromEntries(recs.map((x) => [x.provenance.socket, { type: 'image', files: [x.file] }]));
      writeCache(ctx, key, { outputIds: ns.outputs, sockets });
      return Object.fromEntries(recs.map((x) => [x.provenance.socket, socketValue('image', [x.path])]));
    } finally {
      delete ns.progress;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Keep the existing behaviour: if an output folder is configured, copy results
  // there with a JSON sidecar.
  function copyToOutputDir(config, name, buffer, rec) {
    if (!config.outputDir) return;
    try {
      const dir = rec.kind === 'mesh' ? path.join(config.outputDir, '3D') : config.outputDir;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), buffer);
      fs.writeFileSync(path.join(dir, name.replace(/\.[^.]+$/, '.json')), JSON.stringify(rec.provenance, null, 2));
    } catch (e) {
      console.error(`[run] copy to output dir failed: ${e.message}`);
    }
  }

  return { startRun, getRun, listRuns, cancelRun, RunError, jobBrief, jobRevision, jobFinish, agentStatus };
}

module.exports = { createRunEngine, RunError };
