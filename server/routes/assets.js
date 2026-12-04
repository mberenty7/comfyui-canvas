// Agent / script API for projects → assets → graphs. The browser UI will use the
// same endpoints, so an agent and a person edit the same records the same way.
// See AGENTS.md for a walkthrough. Every response is { ok, data } or
// { ok: false, error: { code, message, details } }.

const express = require('express');
const { ok, err } = require('../utils/apiResponse');
const { createAssetStore } = require('../services/assetStore');
const { createNodeCatalog } = require('../services/nodeCatalog');
const ops = require('../services/graphOps');

function createAssetsRouter({ rootDir, store: givenStore } = {}) {
  const router = express.Router();
  const store = givenStore || createAssetStore(rootDir);
  const catalog = createNodeCatalog(rootDir);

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
  router.put(G, h((req) => store.saveGraph(...g(req), req.body || {})));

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

  return router;
}

module.exports = createAssetsRouter;
