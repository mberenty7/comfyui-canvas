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
const path = require('path');
const crypto = require('crypto');
const { newId, StoreError } = require('./assetStore');
const { getTemplate } = require('./templateService');
const { resolveParams, buildComfyWorkflow, missingInputs } = require('./graphWorkflow');
const { proxyRequest, uploadImageToComfy, fetchComfyBuffer } = require('./comfyClient');
const { runBfl } = require('./bflClient');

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

  async function itemBytes(item, comfyUrl) {
    if (item.file) return { buffer: fs.readFileSync(item.file), ext: path.extname(item.file).toLowerCase() || '.png' };
    if (item.buffer) return { buffer: item.buffer, ext: item.ext || '.png' };
    const q = item.comfyInput
      ? new URLSearchParams({ filename: item.comfyInput, subfolder: '', type: 'input' })
      : new URLSearchParams({ filename: item.comfyOutput, subfolder: item.subfolder || '', type: 'output' });
    const { buffer } = await fetchComfyBuffer(comfyUrl, `/view?${q}`);
    return { buffer, ext: path.extname(item.comfyInput || item.comfyOutput).toLowerCase() || '.png' };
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

  function plan(graph, targets) {
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    let goal = targets;
    if (!goal || goal.length === 0) {
      goal = graph.nodes.filter((n) => n.type === 'generate').map((n) => n.id);
      if (!goal.length) throw new RunError('NO_TARGETS', 'Nothing to run: this graph has no Generate node. Add one, or name nodes to run in "nodes".');
    }
    for (const id of goal) {
      if (!byId.has(id)) throw new RunError('NODE_NOT_FOUND', `No node "${id}" in this graph.`, { nodes: graph.nodes.map((n) => `${n.id} (${n.type})`) });
    }
    // Upstream closure, then topological order.
    const need = new Set();
    const visit = (id) => {
      if (need.has(id)) return;
      need.add(id);
      for (const e of graph.edges) if (e.target === id) visit(e.source);
    };
    goal.forEach(visit);
    const order = [];
    const state = new Map();
    const dfs = (id) => {
      if (state.get(id) === 2) return;
      if (state.get(id) === 1) throw new RunError('CYCLE', `The graph has a cycle through node ${id}.`);
      state.set(id, 1);
      for (const e of graph.edges) if (e.target === id && need.has(e.source)) dfs(e.source);
      state.set(id, 2);
      order.push(id);
    };
    [...need].forEach(dfs);
    return { targets: goal, order: order.filter((id) => !IGNORED.has(byId.get(id).type)) };
  }

  // ── Start ─────────────────────────────────────

  function startRun(pid, aid, gid, { nodes: targetIds, force = false, dryRun = false } = {}) {
    const graph = JSON.parse(JSON.stringify(store.getGraph(pid, aid, gid))); // snapshot: later edits don't affect this run
    const { targets, order } = plan(graph, targetIds);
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
    handle.promise = execute(rec, graph, order, { force, dryRun, handle })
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

  async function execute(rec, graph, order, { force, dryRun, handle }) {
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
      for (const e of graph.edges.filter((x) => x.target === id)) {
        const up = results.get(e.source);
        if (!up) {
          if (rec.nodes[e.source]) blocked = e.source;
          continue;
        }
        const v = up[e.sourceHandle || 'out'];
        if (v) inputs[e.targetHandle] = v;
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
    for (const out of Object.values(entry.outputs || {})) {
      for (const img of out.images || []) {
        if (img.type === 'temp') continue; // previews
        const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
        const { buffer } = await fetchComfyBuffer(comfyUrl, `/view?${q}`);
        files.push({ buffer, ext: path.extname(img.filename).toLowerCase() || '.png' });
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
        if (got) files.push({ buffer: got.buffer, ext: path.extname(base).toLowerCase() });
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

  return { startRun, getRun, listRuns, cancelRun, RunError };
}

module.exports = { createRunEngine, RunError };
