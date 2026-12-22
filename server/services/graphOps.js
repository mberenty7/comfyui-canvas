// Graph operations used by the agent API (and, later, a CLI or run engine).
// Each one edits a *draft* graph in place inside assetStore.mutateGraph(), so a
// thrown error discards the whole change. Validation comes from the node catalog.

const { newId } = require('./assetStore');
const { CatalogError } = require('./nodeCatalog');
const { isGeneric, patchGeneric } = require('./genericNodes');

const fail = (code, message, details) => {
  throw new CatalogError(code, message, details);
};

function findNode(graph, nid) {
  const node = graph.nodes.find((n) => n.id === nid);
  if (!node) fail('NODE_NOT_FOUND', `No node "${nid}" in this graph.`, { nodes: graph.nodes.map((n) => `${n.id} (${n.type})`) });
  return node;
}

// New nodes go to the right of everything already there, so agent-built graphs
// read left → right and nothing stacks on top of anything else.
function nextPosition(graph) {
  if (graph.nodes.length === 0) return { x: 0, y: 0 };
  const maxX = Math.max(...graph.nodes.map((n) => n.position?.x ?? 0));
  return { x: maxX + 280, y: 0 };
}

function checkPosition(position) {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
    fail('BAD_POSITION', 'position must be { x: number, y: number }.');
  }
  return { x: position.x, y: position.y };
}

// Workflow params are declared by the template, so check them against it.
function checkParamValues(node, values) {
  const params = node.data.params || [];
  const clean = {};
  for (const [name, raw] of Object.entries(values)) {
    const p = params.find((x) => x.name === name);
    if (!p) fail('UNKNOWN_PARAM', `Template "${node.data.templateId}" has no param "${name}".`, { params: params.map((x) => `${x.name} (${x.type})`) });
    let v = raw;
    if (['integer', 'number', 'slider', 'seed', 'range'].includes(p.type)) {
      v = Number(raw);
      if (!Number.isFinite(v)) fail('BAD_PARAM', `${name}: expected a number.`);
      if (p.type === 'integer' || p.type === 'seed') v = Math.round(v);
      if (p.min !== undefined && v < p.min) fail('BAD_PARAM', `${name}: must be ≥ ${p.min}.`);
      if (p.max !== undefined && v > p.max) fail('BAD_PARAM', `${name}: must be ≤ ${p.max}.`);
    } else if (p.type === 'select' && Array.isArray(p.options) && !p.options.includes(raw)) {
      fail('BAD_PARAM', `${name}: expected one of ${p.options.join(', ')}.`);
    }
    clean[name] = v;
  }
  return clean;
}

function addNode(graph, catalog, { type, data, position, label }) {
  if (!type) fail('MISSING_TYPE', 'type is required (see GET /api/catalog).');
  const nodeData = catalog.buildNodeData(type, { ...(data || {}), ...(label !== undefined ? { label } : {}) });
  const node = {
    id: newId('n'),
    type,
    position: position ? checkPosition(position) : nextPosition(graph),
    data: nodeData,
  };
  graph.nodes.push(node);
  return node;
}

function updateNode(graph, catalog, nid, { data, position }) {
  const node = findNode(graph, nid);
  if (data !== undefined && isGeneric(node.type)) {
    const { group, ...rest } = node.data || {};
    node.data = { ...patchGeneric(node.type, rest, data), ...(group ? { group } : {}) };
  } else if (data !== undefined) {
    const patch = { ...data };
    if (node.type === 'workflow') {
      if (patch.templateId !== undefined && patch.templateId !== node.data.templateId) {
        fail('TEMPLATE_IMMUTABLE', 'A workflow node\'s template fixes its sockets; delete it and add a new node instead.');
      }
      delete patch.templateId;
      if (patch.paramValues !== undefined) {
        if (!patch.paramValues || typeof patch.paramValues !== 'object') fail('BAD_SETTING', 'paramValues must be an object.');
        const clean = checkParamValues(node, patch.paramValues);
        node.data.paramValues = { ...(node.data.paramValues || {}), ...clean }; // merge, so one param can change
        delete patch.paramValues;
      }
    }
    const clean = catalog.validatePatch(node.type, patch);
    if (node.type === 'template' && clean.tagDefaults) {
      clean.tagDefaults = { ...(node.data.tagDefaults || {}), ...clean.tagDefaults };
    }
    Object.assign(node.data, node.type === 'material' ? catalog.patchMaterial(node.data, clean) : clean);
  }
  if (position !== undefined) node.position = checkPosition(position);
  return node;
}

function deleteNode(graph, nid) {
  findNode(graph, nid);
  // Deleting a Group removes its whole nested subtree, as on the canvas.
  const doomed = new Set([nid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of graph.nodes) {
      if (!doomed.has(n.id) && doomed.has(n.data?.group)) {
        doomed.add(n.id);
        grew = true;
      }
    }
  }
  graph.nodes = graph.nodes.filter((n) => !doomed.has(n.id));
  const before = graph.edges.length;
  graph.edges = graph.edges.filter((e) => !doomed.has(e.source) && !doomed.has(e.target));
  return { deletedNodes: [...doomed], deletedEdges: before - graph.edges.length };
}

function connect(graph, catalog, { source, sourceHandle, target, targetHandle }) {
  if (!source || !target) fail('MISSING_ENDPOINT', 'source and target node ids are required.');
  const s = findNode(graph, source);
  const t = findNode(graph, target);
  const handles = catalog.checkConnection(s, sourceHandle, t, targetHandle);
  // One wire per input socket: a new wire replaces the old one, as on the canvas.
  const replaced = graph.edges.filter((e) => e.target === t.id && e.targetHandle === handles.targetHandle);
  graph.edges = graph.edges.filter((e) => !(e.target === t.id && e.targetHandle === handles.targetHandle));
  const edge = {
    id: newId('e'),
    source: s.id,
    sourceHandle: handles.sourceHandle,
    target: t.id,
    targetHandle: handles.targetHandle,
    data: { group: s.data?.group || 'root' },
  };
  graph.edges.push(edge);
  return { edge, replaced: replaced.map((e) => e.id) };
}

function disconnect(graph, eid) {
  const edge = graph.edges.find((e) => e.id === eid);
  if (!edge) fail('EDGE_NOT_FOUND', `No edge "${eid}" in this graph.`, { edges: graph.edges.map((e) => e.id) });
  graph.edges = graph.edges.filter((e) => e.id !== eid);
  return edge;
}

/** A node plus its resolved sockets and what each input is wired to — the agent's "read" view. */
function describeNode(graph, catalog, node) {
  const wired = (handle) => graph.edges.filter((e) => e.target === node.id && e.targetHandle === handle).map((e) => e.source);
  return {
    ...node,
    inputs: catalog.inputsFor(node).map((i) => ({ ...i, connectedFrom: wired(i.handle) })),
    outputs: catalog.outputsFor(node).map((o) => ({
      ...o,
      connectedTo: graph.edges.filter((e) => e.source === node.id && e.sourceHandle === o.handle).map((e) => `${e.target}.${e.targetHandle}`),
    })),
  };
}

/**
 * The graph as compact, code-like text — "code as context" for a model reading how
 * an asset is made. Nodes are listed upstream-first; each line shows the node's
 * wired inputs (by node id) and only the settings that differ from defaults.
 *
 *   n_1a2b = prompt(positive="an ornate sword")
 *   n_3c4d = workflow<txt2img>(prompt=n_1a2b, steps=30)
 *   n_5e6f = generate(workflow=n_3c4d, count=2)
 */
function graphToText(graph, catalog, asset) {
  const lines = [];
  if (asset) {
    const meta = [asset.kind, asset.status, asset.tags?.length ? `tags: ${asset.tags.join(', ')}` : ''].filter(Boolean);
    lines.push(`# asset ${asset.id} "${asset.name}"${meta.length ? ` — ${meta.join(' · ')}` : ''}`);
    if (asset.description) lines.push(`# ${asset.description}`);
  }
  lines.push(`# graph ${graph.id} "${graph.name}" v${graph.version} — ${graph.nodes.length} nodes, ${graph.edges.length} wires`);

  // Topological order (Kahn); anything left in a cycle is appended as-is.
  const indeg = new Map(graph.nodes.map((n) => [n.id, 0]));
  for (const e of graph.edges) if (indeg.has(e.target)) indeg.set(e.target, indeg.get(e.target) + 1);
  const queue = graph.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const e of graph.edges.filter((x) => x.source === id)) {
      indeg.set(e.target, indeg.get(e.target) - 1);
      if (indeg.get(e.target) === 0) queue.push(e.target);
    }
  }
  for (const n of graph.nodes) if (!order.includes(n.id)) order.push(n.id);

  const fmt = (v) => (typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v));
  for (const id of order) {
    const n = graph.nodes.find((x) => x.id === id);
    const d = n.data || {};
    if (n.type === 'note') {
      lines.push(`# note ${n.id}: ${String(d.text || '').replace(/\n/g, ' ')}`);
      continue;
    }
    const args = graph.edges
      .filter((e) => e.target === n.id)
      .map((e) => `${e.targetHandle}=${e.source}${e.sourceHandle && e.sourceHandle !== 'out' ? `.${e.sourceHandle}` : ''}`);
    if (isGeneric(n.type)) {
      // Signature first (sockets), then what it does — compact, no workflow dump.
      const sig = `(${(d.inputs || []).map((i) => `${i.name}:${i.type}`).join(', ')}) -> (${(d.outputs || []).map((o) => `${o.name}:${o.type}`).join(', ')})`;
      const extra = [];
      if (n.type === 'comfy') {
        for (const st of d.settings || []) if (d.values && d.values[st.name] !== undefined) extra.push(`${st.name}=${fmt(d.values[st.name])}`);
        if (d.count > 1) extra.push(`count=${d.count}`);
        const classes = [...new Set(Object.values(d.workflow || {}).map((x) => x.class_type))];
        extra.push(`workflow=[${classes.slice(0, 8).join(', ')}${classes.length > 8 ? ', …' : ''}]`);
      } else {
        if (d.tools?.length) extra.push(`tools=${fmt(d.tools)}`);
        extra.push(`maxRevisions=${d.limits?.maxRevisions}`, `timeLimit=${d.limits?.timeLimitSec}s`);
        const pr = String(d.prompt || '').replace(/\s+/g, ' ');
        extra.push(`prompt=${fmt(pr.length > 160 ? `${pr.slice(0, 160)}…` : pr)}`);
      }
      const group = d.group ? `  # in ${d.group}` : '';
      lines.push(`${n.id} = ${n.type}<${d.label || 'untitled'}>${sig}(${[...args, ...extra].join(', ')})${group}`);
      continue;
    }
    let decl;
    try {
      decl = catalog.getDecl(n.type);
    } catch {
      decl = { settings: [] };
    }
    for (const s of decl.settings || []) {
      if (s.name === 'templateId' || s.name === 'paramValues') continue;
      const v = d[s.name];
      if (v === undefined || v === '' || JSON.stringify(v) === JSON.stringify(s.default)) continue;
      if (typeof v === 'object' && v && Object.keys(v).length === 0) continue;
      args.push(`${s.name}=${fmt(v)}`);
    }
    // Template params: only what differs from the template's defaults. The seed
    // param is skipped — the Generate node decides seeds.
    for (const [k, v] of Object.entries(d.paramValues || {})) {
      const p = (d.params || []).find((x) => x.name === k);
      if (p && (p.type === 'seed' || String(p.default) === String(v))) continue;
      args.push(`${k}=${fmt(v)}`);
    }
    const name = n.type === 'workflow' ? `workflow<${d.templateId}>` : n.type;
    const group = d.group ? `  # in ${d.group}` : '';
    lines.push(`${n.id} = ${name}(${args.join(', ')})${group}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Apply a list of ops atomically. Nodes added in the batch can be referenced by
 * later ops as "$<ref>" (from the op's `ref` field), so an agent can build and
 * wire a whole graph in one request. Any failure rejects the entire batch.
 */
function applyOps(graph, catalog, ops) {
  if (!Array.isArray(ops) || ops.length === 0) fail('BAD_OPS', 'ops must be a non-empty array.');
  const refs = {};
  const resolve = (id) => {
    if (typeof id === 'string' && id.startsWith('$')) {
      if (!refs[id.slice(1)]) fail('UNKNOWN_REF', `Unknown ref "${id}" — define it with "ref" on an earlier addNode op.`);
      return refs[id.slice(1)];
    }
    return id;
  };
  const results = ops.map((op, i) => {
    try {
      switch (op.op) {
        case 'addNode': {
          const node = addNode(graph, catalog, op);
          if (op.ref) refs[op.ref] = node.id;
          return { op: 'addNode', ref: op.ref, id: node.id };
        }
        case 'updateNode':
          return { op: 'updateNode', id: updateNode(graph, catalog, resolve(op.id), op).id };
        case 'deleteNode':
          return { op: 'deleteNode', ...deleteNode(graph, resolve(op.id)) };
        case 'connect': {
          const { edge, replaced } = connect(graph, catalog, { ...op, source: resolve(op.source), target: resolve(op.target) });
          return { op: 'connect', id: edge.id, replaced };
        }
        case 'disconnect':
          return { op: 'disconnect', id: disconnect(graph, op.id).id };
        default:
          return fail('UNKNOWN_OP', `Unknown op "${op.op}".`, { ops: ['addNode', 'updateNode', 'deleteNode', 'connect', 'disconnect'] });
      }
    } catch (e) {
      // Say which op failed; the whole batch is still rolled back.
      e.message = `ops[${i}] (${op.op}): ${e.message}`;
      throw e;
    }
  });
  return { results, refs };
}

module.exports = { addNode, updateNode, deleteNode, connect, disconnect, describeNode, applyOps, findNode, graphToText };
