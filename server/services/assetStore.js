// On-disk store for projects → assets → graphs. The server is the source of
// truth for graphs so that the browser UI and external agents edit the same
// record through the same code path.
//
// Layout (all paths relative to the repo root, so a projects/ folder is portable):
//   projects/<projectId>/project.json
//   projects/<projectId>/assets/<assetId>/asset.json   ← holds the asset's graphs
//
// Every graph change goes through mutateGraph(). Its read-modify-write is fully
// synchronous, so on Node's event loop two requests can never interleave inside
// it — concurrent edits are serialized for free. Each change bumps the graph's
// version; whole-graph saves must name the version they started from, so a
// stale tab or script is refused (409) instead of overwriting newer work.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// Ids are used as directory names, so they are restricted to a safe alphabet
// (no dots or slashes → no path traversal).
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

class StoreError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function now() {
  return new Date().toISOString();
}

function emptyGraph(id, name) {
  return { id, name, version: 1, updatedAt: now(), nodes: [], edges: [] };
}

function createAssetStore(rootDir) {
  const ROOT = path.join(rootDir, 'projects');
  fs.mkdirSync(ROOT, { recursive: true });
  const events = new EventEmitter();

  const projectDir = (pid) => path.join(ROOT, pid);
  const projectFile = (pid) => path.join(projectDir(pid), 'project.json');
  const assetsDir = (pid) => path.join(projectDir(pid), 'assets');
  const assetFile = (pid, aid) => path.join(assetsDir(pid), aid, 'asset.json');

  function assertId(id, what) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      throw new StoreError('BAD_ID', `Invalid ${what} id: ${JSON.stringify(id)}`, 400);
    }
  }

  function readJson(file, what) {
    if (!fs.existsSync(file)) throw new StoreError('NOT_FOUND', `${what} not found`, 404);
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new StoreError('CORRUPT', `${what} could not be read: ${e.message}`, 500);
    }
  }

  // Write via temp file + rename so a crash mid-write never leaves a torn file.
  function writeJsonAtomic(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
  }

  // ── Projects ──────────────────────────────────

  // Asset categories (ShotGrid-style asset types). An asset's `kind` is the
  // category id. Each project can rename, reorder or add its own.
  const DEFAULT_CATEGORIES = [
    { id: 'character', name: 'Characters' },
    { id: 'prop', name: 'Props' },
    { id: 'environment', name: 'Environments' },
    { id: 'texture', name: 'Textures' },
    { id: 'sprite', name: 'Sprites' },
    { id: 'icon', name: 'Icons' },
    { id: 'ui', name: 'UI' },
    { id: 'fx', name: 'FX' },
    { id: 'concept', name: 'Concepts' },
  ];

  function cleanCategories(list) {
    if (!Array.isArray(list)) throw new StoreError('BAD_CATEGORIES', 'categories must be an array of { id, name }', 400);
    const seen = new Set();
    return list.map((c) => {
      const id = String(c?.id || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) throw new StoreError('BAD_CATEGORIES', `Invalid category id: ${JSON.stringify(c?.id)}`, 400);
      if (seen.has(id)) throw new StoreError('BAD_CATEGORIES', `Duplicate category id: ${id}`, 400);
      seen.add(id);
      return { id, name: String(c.name || id).trim() || id };
    });
  }

  function readProject(pid) {
    assertId(pid, 'project');
    const p = readJson(projectFile(pid), `Project ${pid}`);
    if (!Array.isArray(p.categories)) p.categories = DEFAULT_CATEGORIES;
    return p;
  }

  function listAssetSummaries(pid) {
    const dir = assetsDir(pid);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((aid) => ID_RE.test(aid) && fs.existsSync(assetFile(pid, aid)))
      .map((aid) => {
        const a = readJson(assetFile(pid, aid), `Asset ${aid}`);
        // Thumbnail: newest approved image, else newest image.
        const imgs = (a.outputs || []).filter((o) => o.kind === 'image');
        const thumbOut = [...imgs].reverse().find((o) => o.approved) || imgs[imgs.length - 1];
        return {
          id: a.id,
          name: a.name,
          thumb: thumbOut ? thumbOut.url : null,
          kind: a.kind || '',
          status: a.status || 'draft',
          tags: a.tags || [],
          updatedAt: a.updatedAt,
          graphs: Object.keys(a.graphs || {}),
          outputCount: (a.outputs || []).length,
          approvedCount: (a.outputs || []).filter((o) => o.approved).length,
          description: a.description || '',
          createdAt: a.createdAt,
        };
      })
      .sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1));
  }

  function listProjects() {
    return fs
      .readdirSync(ROOT)
      .filter((pid) => ID_RE.test(pid) && fs.existsSync(projectFile(pid)))
      .map((pid) => {
        const p = readProject(pid);
        const assets = listAssetSummaries(pid);
        const statusCounts = {};
        for (const a of assets) statusCounts[a.status] = (statusCounts[a.status] || 0) + 1;
        return { ...p, assetCount: assets.length, statusCounts, thumbs: assets.filter((a) => a.thumb).slice(0, 4).map((a) => a.thumb) };
      })
      .sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1));
  }

  function createProject({ name } = {}) {
    const project = { id: newId('p'), name: String(name || 'Untitled project'), categories: DEFAULT_CATEGORIES, createdAt: now(), updatedAt: now() };
    writeJsonAtomic(projectFile(project.id), project);
    events.emit('change', { kind: 'project', projectId: project.id, op: 'create' });
    return project;
  }

  function getProject(pid) {
    const project = readProject(pid);
    return { ...project, assets: listAssetSummaries(pid) };
  }

  function updateProject(pid, { name, categories }) {
    const project = readProject(pid);
    if (name !== undefined) project.name = String(name);
    if (categories !== undefined) project.categories = cleanCategories(categories);
    project.updatedAt = now();
    writeJsonAtomic(projectFile(pid), project);
    events.emit('change', { kind: 'project', projectId: pid, op: 'update' });
    return project;
  }

  function deleteProject(pid) {
    readProject(pid); // 404 if missing
    fs.rmSync(projectDir(pid), { recursive: true, force: true });
    events.emit('change', { kind: 'project', projectId: pid, op: 'delete' });
  }

  // ── Assets ────────────────────────────────────

  function readAsset(pid, aid) {
    readProject(pid);
    assertId(aid, 'asset');
    return readJson(assetFile(pid, aid), `Asset ${aid}`);
  }

  function writeAsset(pid, asset) {
    asset.updatedAt = now();
    writeJsonAtomic(assetFile(pid, asset.id), asset);
    // Touch the project so it sorts as recently active.
    const project = readProject(pid);
    project.updatedAt = asset.updatedAt;
    writeJsonAtomic(projectFile(pid), project);
  }

  // Tracker fields. `kind` is free text (texture, character, prop, sprite, ui…) so
  // it can match whatever a game/engine calls things; status is a fixed pipeline.
  const STATUSES = ['draft', 'in_progress', 'review', 'approved', 'final'];

  function cleanMeta({ kind, status, tags, description } = {}) {
    const meta = {};
    if (kind !== undefined) meta.kind = String(kind);
    if (description !== undefined) meta.description = String(description);
    if (status !== undefined) {
      if (!STATUSES.includes(status)) {
        throw new StoreError('BAD_STATUS', `status must be one of ${STATUSES.join(', ')}`, 400, { statuses: STATUSES });
      }
      meta.status = status;
    }
    if (tags !== undefined) {
      if (!Array.isArray(tags)) throw new StoreError('BAD_TAGS', 'tags must be an array of strings', 400);
      meta.tags = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
    }
    return meta;
  }

  function createAsset(pid, { name, ...meta } = {}) {
    readProject(pid);
    const asset = {
      id: newId('a'),
      projectId: pid,
      name: String(name || 'Untitled asset'),
      kind: '',
      status: 'draft',
      tags: [],
      description: '',
      ...cleanMeta(meta),
      createdAt: now(),
      updatedAt: now(),
      graphs: { main: emptyGraph('main', 'Main') },
      // Produced files (renders, textures, models) with provenance: which graph,
      // node and run made them. Engine exporters will read from here.
      outputs: [],
    };
    writeAsset(pid, asset);
    events.emit('change', { kind: 'asset', projectId: pid, assetId: asset.id, op: 'create' });
    return asset;
  }

  function getAsset(pid, aid) {
    return readAsset(pid, aid);
  }

  function updateAsset(pid, aid, { name, ...meta } = {}) {
    const asset = readAsset(pid, aid);
    if (name !== undefined) asset.name = String(name);
    Object.assign(asset, cleanMeta(meta));
    writeAsset(pid, asset);
    events.emit('change', { kind: 'asset', projectId: pid, assetId: aid, op: 'update' });
    return asset;
  }

  function deleteAsset(pid, aid) {
    readAsset(pid, aid); // 404 if missing
    fs.rmSync(path.dirname(assetFile(pid, aid)), { recursive: true, force: true });
    events.emit('change', { kind: 'asset', projectId: pid, assetId: aid, op: 'delete' });
  }

  // ── Outputs (produced files, with provenance) ──

  /** Folder holding an asset's files/, runs/ and cache. */
  function assetDir(pid, aid) {
    readAsset(pid, aid);
    return path.dirname(assetFile(pid, aid));
  }

  function addOutputs(pid, aid, outputs) {
    if (!outputs.length) return;
    const asset = readAsset(pid, aid);
    asset.outputs = [...(asset.outputs || []), ...outputs];
    writeAsset(pid, asset);
    events.emit('change', { kind: 'outputs', projectId: pid, assetId: aid, op: 'add', ids: outputs.map((o) => o.id) });
  }

  // Review fields only; provenance is immutable.
  function updateOutput(pid, aid, oid, { approved, note, tags } = {}) {
    const asset = readAsset(pid, aid);
    const out = (asset.outputs || []).find((o) => o.id === oid);
    if (!out) throw new StoreError('NOT_FOUND', `Output ${oid} not found on asset ${aid}`, 404);
    if (approved !== undefined) out.approved = Boolean(approved);
    if (note !== undefined) out.note = String(note);
    if (tags !== undefined) out.tags = cleanMeta({ tags }).tags;
    writeAsset(pid, asset);
    events.emit('change', { kind: 'outputs', projectId: pid, assetId: aid, op: 'update', ids: [oid] });
    return out;
  }

  // ── Graphs ────────────────────────────────────

  function pickGraph(asset, gid) {
    assertId(gid, 'graph');
    const graph = asset.graphs && asset.graphs[gid];
    if (!graph) {
      throw new StoreError('NOT_FOUND', `Graph ${gid} not found on asset ${asset.id}`, 404, {
        graphs: Object.keys(asset.graphs || {}),
      });
    }
    return graph;
  }

  function createGraph(pid, aid, { name, id } = {}) {
    const asset = readAsset(pid, aid);
    const gid = id || newId('g');
    assertId(gid, 'graph');
    if (asset.graphs[gid]) throw new StoreError('EXISTS', `Graph ${gid} already exists`, 409);
    asset.graphs[gid] = emptyGraph(gid, String(name || gid));
    writeAsset(pid, asset);
    events.emit('change', { kind: 'graph', projectId: pid, assetId: aid, graphId: gid, version: 1, op: 'create' });
    return asset.graphs[gid];
  }

  function getGraph(pid, aid, gid) {
    return pickGraph(readAsset(pid, aid), gid);
  }

  function checkVersion(graph, expectedVersion) {
    if (expectedVersion === undefined || expectedVersion === null) return;
    if (Number(expectedVersion) !== graph.version) {
      throw new StoreError(
        'STALE',
        `Graph changed since version ${expectedVersion}; it is now at version ${graph.version}. Re-read it and retry.`,
        409,
        { currentVersion: graph.version },
      );
    }
  }

  /**
   * The single path for every graph change. `mutator(graph)` edits the graph in
   * place and may throw a StoreError to reject the change (nothing is written).
   * Returns { graph, result } where result is whatever the mutator returned.
   */
  function mutateGraph(pid, aid, gid, mutator, { expectedVersion, op = 'edit', by } = {}) {
    const asset = readAsset(pid, aid);
    const graph = pickGraph(asset, gid);
    checkVersion(graph, expectedVersion);
    // Work on a deep copy so a throwing mutator leaves the stored graph untouched.
    const draft = JSON.parse(JSON.stringify(graph));
    const result = mutator(draft);
    draft.version = graph.version + 1;
    draft.updatedAt = now();
    asset.graphs[gid] = draft;
    writeAsset(pid, asset);
    events.emit('change', { kind: 'graph', projectId: pid, assetId: aid, graphId: gid, version: draft.version, op, ...(by ? { by } : {}) });
    return { graph: draft, result };
  }

  /** Replace a graph's nodes/edges wholesale (UI autosave). Requires expectedVersion. */
  function saveGraph(pid, aid, gid, { nodes, edges, expectedVersion, by }) {
    if (expectedVersion === undefined || expectedVersion === null) {
      throw new StoreError('VERSION_REQUIRED', 'Whole-graph saves must send expectedVersion (the version you loaded).', 400);
    }
    if (!Array.isArray(nodes) || !Array.isArray(edges)) {
      throw new StoreError('BAD_GRAPH', 'Graph must have nodes[] and edges[] arrays.', 400);
    }
    return mutateGraph(
      pid,
      aid,
      gid,
      (g) => {
        g.nodes = nodes;
        g.edges = edges;
      },
      { expectedVersion, op: 'save', by },
    ).graph;
  }

  return {
    events,
    STATUSES,
    DEFAULT_CATEGORIES,
    listProjects,
    createProject,
    getProject,
    updateProject,
    deleteProject,
    createAsset,
    getAsset,
    updateAsset,
    deleteAsset,
    assetDir,
    addOutputs,
    updateOutput,
    writeJsonAtomic,
    createGraph,
    getGraph,
    mutateGraph,
    saveGraph,
  };
}

module.exports = { createAssetStore, StoreError, newId };
