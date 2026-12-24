// Agent / script API for projects → assets → graphs. The browser UI will use the
// same endpoints, so an agent and a person edit the same records the same way.
// See AGENTS.md for a walkthrough. Every response is { ok, data } or
// { ok: false, error: { code, message, details } }.

const express = require('express');
const { ok, err } = require('../utils/apiResponse');
const { createAssetStore } = require('../services/assetStore');
const { createNodeCatalog } = require('../services/nodeCatalog');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const ops = require('../services/graphOps');
const { createRunEngine } = require('../services/runEngine');
const { makeContactSheet } = require('../services/contactSheet');
const { inferComfyNode } = require('../services/genericNodes');
const { proxyRequest } = require('../services/comfyClient');

function createAssetsRouter({ rootDir, configRef, store: givenStore } = {}) {
  const router = express.Router();
  const store = givenStore || createAssetStore(rootDir);
  const catalog = createNodeCatalog(rootDir);
  const runs = createRunEngine({ rootDir, store, catalog, configRef });

  // Wrap a handler so StoreError / CatalogError become clean API errors.
  const h = (fn) => (req, res) => {
    try {
      const out = fn(req, res);
      if (out !== undefined && !res.headersSent) ok(res, out);
    } catch (e) {
      if (e.code && e.status) return err(res, e.code, e.message, e.status, e.details);
      console.error('[assets api]', e);
      return err(res, 'INTERNAL', e.message, 500);
    }
  };

  const ha = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) ok(res, out);
    } catch (e) {
      if (e.code && e.status) return err(res, e.code, e.message, e.status, e.details);
      console.error('[assets api]', e);
      return err(res, 'INTERNAL', e.message, 500);
    }
  };

  const g = (req) => [req.params.pid, req.params.aid, req.params.gid];
  const expected = (req) => req.body?.expectedVersion ?? req.query.expectedVersion;
  const describeGraph = (graph) => ({
    ...graph,
    nodes: graph.nodes.map((n) => ops.describeNode(graph, catalog, n)),
  });

  // ── Discovery ─────────────────────────────────
  router.get('/api/catalog', h(() => ({ ...catalog.getCatalog(), assetStatuses: store.STATUSES })));

  // ── Projects ──────────────────────────────────
  router.get('/api/projects', h(() => store.listProjects()));
  router.post('/api/projects', h((req, res) => ok(res, store.createProject(req.body || {}), 201)));

  // Filters for tracker views: ?status=review&kind=texture&tag=hero&q=sword
  router.get('/api/projects/:pid', h((req) => {
    const project = store.getProject(req.params.pid);
    const { status, kind, tag, q } = req.query;
    project.assets = project.assets.filter((a) =>
      (!status || a.status === status) &&
      (!kind || a.kind === kind) &&
      (!tag || a.tags.includes(tag)) &&
      (!q || a.name.toLowerCase().includes(String(q).toLowerCase())));
    return project;
  }));
  router.patch('/api/projects/:pid', h((req) => store.updateProject(req.params.pid, req.body || {})));
  router.delete('/api/projects/:pid', h((req) => {
    store.deleteProject(req.params.pid);
    return { deleted: req.params.pid };
  }));

  // ── Assets ────────────────────────────────────
  router.post('/api/projects/:pid/assets', h((req, res) => ok(res, store.createAsset(req.params.pid, req.body || {}), 201)));
  router.get('/api/projects/:pid/assets/:aid', h((req) => store.getAsset(req.params.pid, req.params.aid)));
  router.patch('/api/projects/:pid/assets/:aid', h((req) => store.updateAsset(req.params.pid, req.params.aid, req.body || {})));
  router.delete('/api/projects/:pid/assets/:aid', h((req) => {
    store.deleteAsset(req.params.pid, req.params.aid);
    return { deleted: req.params.aid };
  }));

  // ── Graphs ────────────────────────────────────
  const G = '/api/projects/:pid/assets/:aid/graphs/:gid';

  router.post('/api/projects/:pid/assets/:aid/graphs', h((req, res) =>
    ok(res, store.createGraph(req.params.pid, req.params.aid, req.body || {}), 201)));

  // ?view=raw returns the stored record exactly; ?view=text returns compact
  // code-like text for a model to read; the default adds resolved sockets.
  router.get(G, h((req, res) => {
    const graph = store.getGraph(...g(req));
    if (req.query.view === 'text') {
      const asset = store.getAsset(req.params.pid, req.params.aid);
      res.type('text/plain').send(ops.graphToText(graph, catalog, asset));
      return undefined;
    }
    return req.query.view === 'raw' ? graph : describeGraph(graph);
  }));

  // Every graph of an asset as text, for loading a whole asset into context.
  router.get('/api/projects/:pid/assets/:aid/text', h((req, res) => {
    const asset = store.getAsset(req.params.pid, req.params.aid);
    const text = Object.values(asset.graphs).map((graph, i) => ops.graphToText(graph, catalog, i === 0 ? asset : null)).join('\n');
    res.type('text/plain').send(text);
    return undefined;
  }));

  // Whole-graph save (the UI's autosave). Requires expectedVersion.
  router.put(G, h((req) => store.saveGraph(...g(req), { ...(req.body || {}), by: req.get('X-Client-Id') || undefined })));

  // Batch of ops, applied atomically. The quickest way for an agent to build a graph.
  router.post(`${G}/ops`, h((req) => {
    const { graph, result } = store.mutateGraph(...g(req), (draft) => ops.applyOps(draft, catalog, req.body?.ops), {
      expectedVersion: expected(req),
      op: 'ops',
    });
    return { version: graph.version, ...result };
  }));

  // ── Nodes ─────────────────────────────────────
  router.post(`${G}/nodes`, h((req, res) => {
    const { graph, result } = store.mutateGraph(...g(req), (draft) => ops.addNode(draft, catalog, req.body || {}), {
      expectedVersion: expected(req),
      op: 'addNode',
    });
    return ok(res, { version: graph.version, node: ops.describeNode(graph, catalog, result) }, 201);
  }));

  router.get(`${G}/nodes/:nid`, h((req) => {
    const graph = store.getGraph(...g(req));
    return ops.describeNode(graph, catalog, ops.findNode(graph, req.params.nid));
  }));

  router.patch(`${G}/nodes/:nid`, h((req) => {
    const { graph, result } = store.mutateGraph(...g(req), (draft) => ops.updateNode(draft, catalog, req.params.nid, req.body || {}), {
      expectedVersion: expected(req),
      op: 'updateNode',
    });
    return { version: graph.version, node: ops.describeNode(graph, catalog, result) };
  }));

  router.delete(`${G}/nodes/:nid`, h((req) => {
    const { graph, result } = store.mutateGraph(...g(req), (draft) => ops.deleteNode(draft, req.params.nid), {
      expectedVersion: expected(req),
      op: 'deleteNode',
    });
    return { version: graph.version, ...result };
  }));

  // ── Edges ─────────────────────────────────────
  router.post(`${G}/edges`, h((req, res) => {
    const { graph, result } = store.mutateGraph(...g(req), (draft) => ops.connect(draft, catalog, req.body || {}), {
      expectedVersion: expected(req),
      op: 'connect',
    });
    return ok(res, { version: graph.version, ...result }, 201);
  }));

  router.delete(`${G}/edges/:eid`, h((req) => {
    const { graph, result } = store.mutateGraph(...g(req), (draft) => ops.disconnect(draft, req.params.eid), {
      expectedVersion: expected(req),
      op: 'disconnect',
    });
    return { version: graph.version, deleted: result.id };
  }));

  // ── Runs ──────────────────────────────────────
  // POST G/run { nodes?, force?, dryRun?, wait = true, timeout = 600 }
  // Waits for the run by default and returns the finished record (200). If it
  // is still going after `timeout` seconds — or wait is false — returns the
  // record so far (202); poll GET …/runs/:runId.
  router.post(`${G}/run`, ha(async (req, res) => {
    const { nodes, force, dryRun, inputs, wait = true, timeout = 600 } = req.body || {};
    const { record, done } = runs.startRun(...g(req), { nodes, force, dryRun, inputs });
    if (!wait) return ok(res, record, 202);
    let timer;
    const finished = await Promise.race([done.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), Math.max(1, Number(timeout) || 600) * 1000); })]);
    clearTimeout(timer);
    const rec = runs.getRun(req.params.pid, req.params.aid, record.id);
    if (finished) rec.outputDetails = outputsById(req.params.pid, req.params.aid, rec.outputs);
    return ok(res, rec, finished ? 200 : 202);
  }));

  const A = '/api/projects/:pid/assets/:aid';
  const outputsById = (pid, aid, ids) => {
    const all = store.getAsset(pid, aid).outputs || [];
    return ids.map((id) => all.find((o) => o.id === id)).filter(Boolean);
  };

  router.get(`${A}/runs`, h((req) => runs.listRuns(req.params.pid, req.params.aid, { graphId: req.query.graph, limit: Number(req.query.limit) || 20 })));
  router.get(`${A}/runs/:rid`, h((req) => {
    const rec = runs.getRun(req.params.pid, req.params.aid, req.params.rid);
    rec.outputDetails = outputsById(req.params.pid, req.params.aid, rec.outputs);
    return rec;
  }));
  router.post(`${A}/runs/:rid/cancel`, h((req) => runs.cancelRun(req.params.pid, req.params.aid, req.params.rid)));

  // ── Outputs & files ───────────────────────────
  // ?approved=true · ?run=<runId> · ?node=<nodeId> · ?kind=image|mesh
  router.get(`${A}/outputs`, h((req) => {
    const { approved, run, node, kind } = req.query;
    return (store.getAsset(req.params.pid, req.params.aid).outputs || []).filter((o) =>
      (approved === undefined || o.approved === (approved === 'true')) &&
      (!run || o.provenance?.runId === run) &&
      (!node || o.provenance?.nodeId === node) &&
      (!kind || o.kind === kind));
  }));
  router.patch(`${A}/outputs/:oid`, h((req) => store.updateOutput(req.params.pid, req.params.aid, req.params.oid, req.body || {})));

  // Contact sheet: outputs tiled into one numbered image.
  // ?outputs=o_1,o_2 (exact, in order) or filters ?run=&node=&approved=&kind=, newest first;
  // ?limit=16 (max 64) &tile=256 &cols= &format=jpeg|png.
  // The X-Legend header maps tile numbers to output ids.
  router.get(`${A}/contact-sheet`, ha(async (req, res) => {
    const { outputs: ids, run, node, approved, kind, tile, cols, format } = req.query;
    const all = store.getAsset(req.params.pid, req.params.aid).outputs || [];
    let picked;
    if (ids) {
      picked = String(ids).split(',').map((id) => all.find((o) => o.id === id.trim()));
      const missing = String(ids).split(',').filter((_, i) => !picked[i]);
      if (missing.length) return err(res, 'NOT_FOUND', `Unknown output id(s): ${missing.join(', ')}`, 404);
    } else {
      picked = all
        .filter((o) =>
          (approved === undefined || o.approved === (approved === 'true')) &&
          (!run || o.provenance?.runId === run) &&
          (!node || o.provenance?.nodeId === node) &&
          (!kind || o.kind === kind))
        .reverse();
    }
    picked = picked.slice(0, Math.min(64, Number(req.query.limit) || 16));
    if (!picked.length) return err(res, 'NO_OUTPUTS', 'No outputs match. Run the graph first, or loosen the filters.', 404);
    const legend = picked.map((o, i) => ({ n: i + 1, id: o.id, seed: o.provenance?.seed, approved: o.approved, kind: o.kind, file: o.file }));
    const sheet = await makeContactSheet(
      picked.map((o, i) => ({
        path: o.path,
        kind: o.kind,
        // A mesh is drawn with its sibling preview render (same run + node), e.g. Tripo's.
        preview: o.kind === 'mesh' ? all.find((x) => x.kind === 'image' && x.provenance?.runId === o.provenance?.runId && x.provenance?.nodeId === o.provenance?.nodeId)?.path : undefined,
        label: `#${i + 1}${o.kind === 'mesh' ? ' 3D' : ''}${o.provenance?.seed !== undefined ? ` S${o.provenance.seed}` : ''}${o.approved ? ' *' : ''}`,
      })),
      { tile, cols, format },
    );
    res.set('X-Legend', JSON.stringify(legend));
    res.type(sheet.mimeType).send(sheet.buffer);
    return undefined;
  }));

  // ── Agent jobs (called by mcp/job-server.mjs inside a running agent) ──
  const tok = (req) => req.get('X-Job-Token') || '';
  router.get('/api/jobs/:jid', h((req) => runs.jobBrief(req.params.jid, tok(req))));
  router.post('/api/jobs/:jid/revisions', h((req) => runs.jobRevision(req.params.jid, tok(req), req.body || {})));
  router.post('/api/jobs/:jid/finish', h((req) => runs.jobFinish(req.params.jid, tok(req), req.body || {})));

  /** Agent node setup: which command runs agents and which tool servers they may use. */
  router.get('/api/agent', h(() => runs.agentStatus()));

  // ── ComfyUI helpers for building comfy nodes ──
  /** Draft a comfy node from an API-format workflow: { workflow, label? } → { data, notes } */
  router.post('/api/comfy/infer-node', h((req) => inferComfyNode(req.body?.workflow, { label: req.body?.label || '' })));

  /**
   * What the connected ComfyUI has: { workflow? } → missing node classes for that
   * workflow, plus checkpoint/LoRA lists. Lets an agent avoid building a node that can't run.
   */
  router.post('/api/comfy/inspect', ha(async (req) => {
    const cfg = configRef();
    let info;
    try {
      const r = await proxyRequest(cfg.comfyUrl, 'GET', '/object_info');
      if (r.status !== 200 || typeof r.data !== 'object') throw new Error(`HTTP ${r.status}`);
      info = r.data;
    } catch (e) {
      throw Object.assign(new Error(`Can't reach ComfyUI at ${cfg.comfyUrl}: ${e.message}`), { code: 'COMFY_UNREACHABLE', status: 502 });
    }
    const options = (cls, field) => {
      const f = info[cls]?.input?.required?.[field];
      return Array.isArray(f) && Array.isArray(f[0]) ? f[0] : [];
    };
    const wf = req.body?.workflow;
    const used = wf && typeof wf === 'object' ? [...new Set(Object.values(wf).map((n) => n?.class_type).filter(Boolean))] : [];
    return {
      comfyUrl: cfg.comfyUrl,
      nodeClassCount: Object.keys(info).length,
      missingClasses: used.filter((c) => !info[c]),
      checkpoints: options('CheckpointLoaderSimple', 'ckpt_name'),
      loras: options('LoraLoader', 'lora_name'),
      samplers: options('KSampler', 'sampler_name'),
      schedulers: options('KSampler', 'scheduler'),
    };
  }));

  // Output files never change once written (every name is unique), so browsers may keep them.
  // ?w=128|256|512 serves a small WebP thumbnail instead (made once, kept in files/.thumbs):
  // a 2048 px material map is several MB as PNG and ~20 KB as a 256 px thumbnail.
  const THUMB_SIZES = new Set([128, 256, 512]);
  const thumbsInProgress = new Map();
  router.get(`${A}/files/:name`, async (req, res) => {
    try {
      const dir = path.join(store.assetDir(req.params.pid, req.params.aid), 'files');
      const name = path.basename(req.params.name);
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) return err(res, 'NOT_FOUND', `No file ${req.params.name}`, 404);
      const w = Number(req.query.w);
      if (!THUMB_SIZES.has(w) || !/\.(png|jpe?g|webp)$/i.test(name)) return res.sendFile(file, { maxAge: '365d', immutable: true });
      const thumb = path.join(dir, '.thumbs', `${name}.${w}.webp`);
      if (!fs.existsSync(thumb)) {
        if (!thumbsInProgress.has(thumb)) {
          const job = (async () => {
            fs.mkdirSync(path.dirname(thumb), { recursive: true });
            const tmp = `${thumb}.${process.pid}.tmp`;
            await sharp(file).resize(w, w, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(tmp);
            fs.renameSync(tmp, thumb);
          })().finally(() => thumbsInProgress.delete(thumb));
          thumbsInProgress.set(thumb, job);
        }
        await thumbsInProgress.get(thumb);
      }
      return res.type('image/webp').sendFile(thumb, { maxAge: '365d', immutable: true });
    } catch (e) {
      if (e.code && e.status) return err(res, e.code, e.message, e.status, e.details);
      console.error('[assets api] thumbnail', e);
      return err(res, 'INTERNAL', e.message, 500);
    }
  });

  return router;
}

module.exports = createAssetsRouter;
