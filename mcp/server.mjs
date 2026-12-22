#!/usr/bin/env node
// MCP server for Nodus Operandi: gives Claude (Claude Code, Claude Desktop, any
// MCP client) native tools to find, read, build, run and look at asset graphs.
// It is a thin client of the REST API in server/routes/assets.js — the canvas
// server stays the source of truth, and people see the same records in the UI.
//
//   NODUS_URL         Nodus Operandi server (default http://localhost:3002)
//   NODUS_AUTOSTART   "0" to disable starting the server when it isn't running
//   NODUS_TOOL_WAIT   seconds a tool waits for a run before handing back the run id (45)
// (The older CANVAS_URL / CANVAS_AUTOSTART / CANVAS_TOOL_WAIT names still work.)
//
// Run: node mcp/server.mjs  (stdio). Registered for Claude Code in .mcp.json.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = (name) => process.env[`NODUS_${name}`] ?? process.env[`CANVAS_${name}`];
const BASE = (env('URL') || 'http://localhost:3002').replace(/\/$/, '');
const AUTOSTART = env('AUTOSTART') !== '0' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE);

// ── HTTP plumbing ──────────────────────────────

class ApiError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

let starting = null;
async function ensureServer() {
  if (starting) return starting;
  starting = (async () => {
    const log = path.join(os.tmpdir(), 'nodus-server.log');
    const fd = fs.openSync(log, 'a');
    const port = new URL(BASE).port || '3002';
    const child = spawn(process.execPath, [path.join(REPO, 'server.js')], {
      cwd: REPO,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, PORT: port },
    });
    child.unref();
    console.error(`[nodus-mcp] started Nodus Operandi server (pid ${child.pid}), log: ${log}`);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        await fetch(`${BASE}/api/catalog`);
        return;
      } catch {
        /* not up yet */
      }
    }
    throw new Error(`Started the Nodus Operandi server but it did not answer at ${BASE}; see ${log}`);
  })();
  try {
    await starting;
  } finally {
    starting = null;
  }
}

async function rawFetch(pathname, init) {
  try {
    return await fetch(BASE + pathname, init);
  } catch (e) {
    if (!AUTOSTART) throw new ApiError('SERVER_UNREACHABLE', `Nodus Operandi server not reachable at ${BASE}. Start it with "npm start" in ${REPO}.`);
    await ensureServer();
    return fetch(BASE + pathname, init);
  }
}

async function api(method, pathname, body) {
  const res = await rawFetch(pathname, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    if (!res.ok) throw new ApiError(`HTTP_${res.status}`, text.slice(0, 500));
    return text;
  }
  if (json && json.ok === false) throw new ApiError(json.error.code, json.error.message, json.error.details);
  return json && 'data' in json ? json.data : json;
}

async function image(pathname) {
  const res = await rawFetch(pathname);
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new ApiError(j.error?.code || `HTTP_${res.status}`, j.error?.message || 'image request failed');
  }
  return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'image/png', legend: res.headers.get('x-legend') };
}

// ── Result helpers ─────────────────────────────

const text = (t) => ({ type: 'text', text: t });
const img = (buffer, mimeType) => ({ type: 'image', data: buffer.toString('base64'), mimeType });
const A = (p, a) => `/api/projects/${p}/assets/${a}`;
const G = (p, a, g = 'main') => `${A(p, a)}/graphs/${g}`;

function tool(name, description, shape, fn) {
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      const out = await fn(args);
      return { content: Array.isArray(out) ? out : [text(typeof out === 'string' ? out : JSON.stringify(out, null, 2))] };
    } catch (e) {
      const details = e.details ? `\ndetails: ${JSON.stringify(e.details)}` : '';
      return { isError: true, content: [text(`${e.code || 'ERROR'}: ${e.message}${details}`)] };
    }
  });
}

function fmtRun(r) {
  const lines = [`run ${r.id} — ${r.status}${r.dryRun ? ' (dry run)' : ''} · graph ${r.graphId} v${r.graphVersion}${r.cost?.credits ? ` · ${r.cost.credits} credits` : ''}`];
  if (r.error) lines.push(`error: ${r.error.code}: ${r.error.message}`);
  for (const [id, n] of Object.entries(r.nodes || {})) {
    let line = `  ${id} ${n.type}: ${n.status}`;
    if (n.ms) line += ` (${(n.ms / 1000).toFixed(1)}s)`;
    if (n.cachedFrom) line += ` from ${n.cachedFrom}`;
    if (n.agent) line += ` [agent: ${n.agent.revisions}/${n.agent.maxRevisions} revisions${n.agent.timedOut ? ', hit time limit' : ''}${n.agent.finished ? ', finished' : ''}${typeof n.agent.costUsd === 'number' ? `, $${n.agent.costUsd.toFixed(2)}` : ''}]`;
    if (n.tripo?.taskId) line += ` [tripo task ${n.tripo.taskId}${n.tripo.status && n.status === 'running' ? `, ${n.tripo.status} ${n.tripo.progress ?? 0}%` : ''}${typeof n.tripo.credits === 'number' ? `, ${n.tripo.credits} credits${n.tripo.costAmount ? ` = ${n.tripo.costAmount} ${n.tripo.currency || ''}` : ''}` : ''}${n.tripo.resumed ? ', resumed' : ''}]`;
    if (n.tripoRequest) line += ` [would send: ${JSON.stringify(n.tripoRequest.body)}]`;
    if (n.outputs?.length) line += ` → ${n.outputs.join(', ')}`;
    if (n.error) line += ` — ${n.error.code}: ${n.error.message}`;
    lines.push(line);
    for (const w of n.warnings || []) lines.push(`    ⚠ ${w}`);
  }
  for (const o of r.outputDetails || []) lines.push(`  output ${o.id}${o.kind === 'mesh' ? ' [3D mesh]' : ''}${o.provenance?.socket ? ` (${o.provenance.socket})` : ''}: seed ${o.provenance?.seed ?? '—'} · ${o.path}`);
  return lines.join('\n');
}

function fmtCatalog(cat, templates) {
  const out = ['# Node types (use exact handle ids when connecting)'];
  for (const t of cat.nodeTypes) {
    out.push(`\n${t.type} [${t.category}] — ${t.help}`);
    const ins = Array.isArray(t.inputs) ? t.inputs.map((i) => `${i.handle}:${(i.accepts || i.types || [i.type]).join('|')}`).join(', ') || '—' : t.inputs;
    const outs = Array.isArray(t.outputs) ? t.outputs.map((o) => `${o.handle}:${o.provides.join('|')}`).join(', ') || '—' : t.outputs;
    out.push(`  inputs: ${ins}`);
    out.push(`  outputs: ${outs}`);
    const settings = (t.settings || [])
      .filter((s) => s.name !== 'label')
      .map((s) => {
        let d = `${s.name}:${s.type}`;
        if (s.options) d += `(${s.options.join('|')})`;
        if (s.min !== undefined || s.max !== undefined) d += ` ${s.min ?? ''}..${s.max ?? ''}`;
        if (s.default !== undefined && s.default !== '' && !(typeof s.default === 'object' && !Object.keys(s.default).length)) d += ` =${JSON.stringify(s.default)}`;
        if (s.required) d += ' (required)';
        return d;
      });
    if (settings.length) out.push(`  settings: ${settings.join(', ')}`);
  }
  if (cat.materials?.length) out.push('\n# Materials — addNode {type:"material", data:{material, values:{slider: number}}}');
  for (const m of cat.materials || []) out.push(`\n${m.id} — ${m.label}\n  values: ${m.sliders.map((s) => `${s.name} ("${s.label}") ${s.min}..${s.max} =${s.default}`).join(', ')}`);
  out.push('\n# Workflow templates — addNode {type:"workflow", data:{templateId}}; inputs become its sockets');
  for (const t of templates) {
    const ins = (t.inputs || []).map((i) => `${i.name}:${i.type}${i.optional ? '?' : ''}`).join(', ');
    const params = (t.params || [])
      .map((p) => {
        let d = `${p.name}:${p.type}`;
        if (p.options) d += `(${p.options.join('|')})`;
        if (p.min !== undefined || p.max !== undefined) d += ` ${p.min ?? ''}..${p.max ?? ''}`;
        if (p.default !== undefined) d += ` =${JSON.stringify(p.default)}`;
        return d;
      })
      .join(', ');
    const cost = t.cost?.credits ? ` · ${t.cost.credits} credits/run` : '';
    out.push(`\n${t.id} — ${t.name}${t.backend ? ` [${t.backend}]` : ''}${cost}: ${t.description || ''}\n  inputs: ${ins || '—'}\n  params: ${params || '—'}`);
  }
  if (cat.socketTypes) out.push(`\n# Socket types (comfy/agent nodes): ${cat.socketTypes.join(', ')} — text ≈ prompt, mesh ≈ model, any fits anything`);
  if (cat.notes?.length) out.push(`\n# Notes\n${cat.notes.map((n) => `- ${n}`).join('\n')}`);
  return out.join('\n');
}

async function contactSheet(pid, aid, query) {
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== '')).toString();
  const sheet = await image(`${A(pid, aid)}/contact-sheet?${qs}`);
  const legend = sheet.legend ? JSON.parse(sheet.legend) : [];
  const key = legend.map((l) => `#${l.n} = ${l.id}${l.seed !== undefined ? ` (seed ${l.seed})` : ''}${l.approved ? ' ★approved' : ''}${l.kind === 'mesh' ? ' [3D mesh]' : ''}`).join('\n');
  return [img(sheet.buffer, sheet.mimeType), text(`Contact sheet legend:\n${key}`)];
}

// ── Server + tools ─────────────────────────────

const server = new McpServer(
  { name: 'nodus', version: '0.3.0' },
  {
    instructions: [
      'Nodus Operandi: projects → assets → graphs. Each asset (texture, prop, character…) is made by node graphs; running a graph produces outputs (images/meshes) with full provenance.',
      'Typical loop: list_projects/get_project → read_graph (text view) → get_catalog (once, for node types + templates) → edit_graph (atomic ops) → run_graph (returns a contact sheet of results) → view_outputs to look closer → review_output to approve the good ones → update_asset status.',
      'Before building a new asset, read the graphs of similar approved assets: they are the recipes that worked.',
      'You can create new node behaviour yourself — no code needed. Two generic node kinds carry their implementation inside the node: "comfy" (any ComfyUI workflow; draft one with make_comfy_node, check it with inspect_comfy) and "agent" (a prompt + MCP tool servers such as Blender + enforced limits on revisions and time; see agent_setup). Add them with edit_graph, try one in isolation with test_node, then wire it into the graph.',
      'Errors say exactly what was wrong and list valid choices in details — fix the call and retry.',
    ].join('\n'),
  },
);

const ID = z.string().describe('id as returned by an earlier call');

tool('list_projects', 'List projects with asset counts (most recently active first).', {}, async () => {
  const ps = await api('GET', '/api/projects');
  return ps.length ? ps.map((p) => `${p.id}  "${p.name}"  ${p.assetCount} assets  updated ${p.updatedAt}`).join('\n') : 'No projects yet — create_project to start.';
});

tool('create_project', 'Create a project (a game, a pack, a campaign…).', { name: z.string() }, async ({ name }) => api('POST', '/api/projects', { name }));

tool(
  'get_project',
  'A project and its assets (the asset tracker view). Filter by status, kind, tag or name search.',
  { projectId: ID, status: z.enum(['draft', 'in_progress', 'review', 'approved', 'final']).optional(), kind: z.string().optional(), tag: z.string().optional(), q: z.string().optional() },
  async ({ projectId, ...f }) => {
    const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
    const p = await api('GET', `/api/projects/${projectId}${qs ? `?${qs}` : ''}`);
    const rows = p.assets.map((a) => `${a.id}  "${a.name}"  ${a.kind || '—'} · ${a.status}${a.tags.length ? ` · #${a.tags.join(' #')}` : ''} · graphs: ${a.graphs.join(', ')} · ${a.outputCount} outputs`);
    const cats = (p.categories || []).map((c) => `${c.id} (${c.name})`).join(', ');
    return `${p.id} "${p.name}"\ncategories (asset kind ids): ${cats}\n${rows.join('\n') || '(no assets match)'}`;
  },
);

tool(
  'create_asset',
  'Create an asset in a project. It starts with an empty graph "main".',
  { projectId: ID, name: z.string(), kind: z.string().optional().describe("the project's category id (see get_project): character, prop, environment, texture, sprite, icon, ui, fx, concept, or a custom one"), tags: z.array(z.string()).optional(), description: z.string().optional() },
  async ({ projectId, ...body }) => api('POST', `/api/projects/${projectId}/assets`, body),
);

tool(
  'update_asset',
  'Update an asset’s tracker fields: name, kind, status (draft → in_progress → review → approved → final), tags (replaces the list), description.',
  { projectId: ID, assetId: ID, name: z.string().optional(), kind: z.string().optional(), status: z.enum(['draft', 'in_progress', 'review', 'approved', 'final']).optional(), tags: z.array(z.string()).optional(), description: z.string().optional() },
  async ({ projectId, assetId, ...body }) => {
    const a = await api('PATCH', A(projectId, assetId), body);
    return `${a.id} "${a.name}" — ${a.kind || '—'} · ${a.status} · tags: ${(a.tags || []).join(', ') || '—'}`;
  },
);

tool(
  'create_graph',
  'Add another graph to an asset (e.g. "variants", "lod", "normal_map"). Every asset already has "main".',
  { projectId: ID, assetId: ID, id: z.string().optional().describe('short id, letters/digits/-/_'), name: z.string().optional() },
  async ({ projectId, assetId, ...body }) => api('POST', `${A(projectId, assetId)}/graphs`, body),
);

tool(
  'get_catalog',
  'Every node type (sockets, settings, limits) and every ComfyUI workflow template (inputs, params, defaults, cost). Read once before building graphs.',
  {},
  async () => fmtCatalog(await api('GET', '/api/catalog'), await api('GET', '/api/templates')),
);

tool(
  'read_graph',
  'Read an asset graph. format "text" (default) is compact code: one line per node, upstream first, wires by node id, non-default settings only — the recipe. "json" adds positions, resolved sockets and wiring. "asset" returns every graph of the asset as text.',
  { projectId: ID, assetId: ID, graphId: z.string().default('main'), format: z.enum(['text', 'json', 'asset']).default('text') },
  async ({ projectId, assetId, graphId, format }) => {
    if (format === 'asset') return api('GET', `${A(projectId, assetId)}/text`);
    if (format === 'json') return api('GET', G(projectId, assetId, graphId));
    return api('GET', `${G(projectId, assetId, graphId)}?view=text`);
  },
);

const Op = z.object({
  op: z.enum(['addNode', 'updateNode', 'deleteNode', 'connect', 'disconnect']),
  ref: z.string().optional().describe('addNode: name this node so later ops can use "$ref"'),
  type: z.string().optional().describe('addNode: node type from get_catalog'),
  data: z.record(z.any()).optional().describe('addNode/updateNode: settings, e.g. {positive:"…"} or {templateId:"txt2img", paramValues:{steps:30}}'),
  position: z.object({ x: z.number(), y: z.number() }).optional(),
  id: z.string().optional().describe('updateNode/deleteNode: node id or "$ref"; disconnect: edge id'),
  source: z.string().optional().describe('connect: source node id or "$ref"'),
  sourceHandle: z.string().optional(),
  target: z.string().optional().describe('connect: target node id or "$ref"'),
  targetHandle: z.string().optional().describe('connect: input socket name (required when the target has several inputs)'),
});

tool(
  'edit_graph',
  'Apply a batch of graph edits atomically (all or nothing): addNode, updateNode, deleteNode, connect, disconnect. Nodes added in the batch can be referenced by later ops as "$ref". Connecting into an occupied input replaces the old wire. Returns the results and the updated graph as text.',
  { projectId: ID, assetId: ID, graphId: z.string().default('main'), ops: z.array(Op).min(1), expectedVersion: z.number().int().optional().describe('only apply if the graph is still at this version') },
  async ({ projectId, assetId, graphId, ops, expectedVersion }) => {
    const r = await api('POST', `${G(projectId, assetId, graphId)}/ops`, { ops, expectedVersion });
    const now = await api('GET', `${G(projectId, assetId, graphId)}?view=text`);
    const res = r.results.map((x) => `${x.op}${x.ref ? ` $${x.ref}` : ''} → ${x.id || x.deletedNodes?.join(', ') || ''}${x.replaced?.length ? ` (replaced ${x.replaced.join(', ')})` : ''}`);
    return `applied (graph now v${r.version}):\n${res.join('\n')}\n\n${now}`;
  },
);

// MCP clients often time out a tool call after ~60 s, while a real ComfyUI batch
// can take minutes. So tools wait at most WAIT_S, then hand back the run id; the
// run keeps going on the server and get_run (wait) picks it up.
const WAIT_S = Number(env('TOOL_WAIT') || 45);

async function finishRun(projectId, assetId, r, showResults = true) {
  const out = [text(fmtRun(r))];
  if (r.dryRun) {
    for (const [id, n] of Object.entries(r.nodes)) if (n.workflows?.length) out.push(text(`ComfyUI workflow for ${id} (first of ${n.workflows.length}):\n${JSON.stringify(n.workflows[0], null, 1)}`));
  } else if (r.status === 'running' || r.status === 'queued') {
    const progress = Object.entries(r.nodes || {}).filter(([, n]) => n.progress).map(([id, n]) => `${id} ${n.progress}`).join(', ');
    out.push(text(`Still running${progress ? ` (${progress})` : ''} — call get_run with runId "${r.id}" and wait:true to wait for it and see the results.`));
  } else if (showResults && r.outputs?.length) {
    out.push(...(await contactSheet(projectId, assetId, { outputs: r.outputs.slice(0, 32).join(',') })));
  }
  return out;
}

tool(
  'run_graph',
  `Run an asset graph on the server (ComfyUI / Flux API calls included) and return the run summary plus a contact sheet of what it produced. Unchanged Generate nodes reuse cached results. Use dryRun to see the exact ComfyUI workflows without spending anything. Waits up to ${WAIT_S}s; longer runs keep going on the server — then call get_run with wait:true.`,
  {
    projectId: ID,
    assetId: ID,
    graphId: z.string().default('main'),
    nodes: z.array(z.string()).optional().describe('node ids to produce (default: every Generate node); only their upstream runs'),
    force: z.union([z.boolean(), z.array(z.string())]).optional().describe('true or node ids: ignore the cache'),
    dryRun: z.boolean().optional(),
    showResults: z.boolean().default(true).describe('include a contact sheet of the outputs'),
  },
  async ({ projectId, assetId, graphId, showResults, ...body }) => {
    const r = await api('POST', `${G(projectId, assetId, graphId)}/run`, { ...body, timeout: WAIT_S });
    return finishRun(projectId, assetId, r, showResults);
  },
);

tool(
  'get_run',
  `A run record: per-node status, timings, errors, warnings and outputs (with a contact sheet once finished). wait:true waits up to ${WAIT_S}s for a running run to finish — call again if it is still going. Omit runId to list recent runs.`,
  { projectId: ID, assetId: ID, runId: z.string().optional(), graphId: z.string().optional(), wait: z.boolean().default(false) },
  async ({ projectId, assetId, runId, graphId, wait }) => {
    if (runId) {
      const url = `${A(projectId, assetId)}/runs/${runId}`;
      let r = await api('GET', url);
      const until = Date.now() + WAIT_S * 1000;
      while (wait && (r.status === 'running' || r.status === 'queued') && Date.now() < until) {
        await new Promise((res) => setTimeout(res, 2000));
        r = await api('GET', url);
      }
      return finishRun(projectId, assetId, r);
    }
    const runs = await api('GET', `${A(projectId, assetId)}/runs${graphId ? `?graph=${graphId}` : ''}`);
    return runs.map((r) => `${r.id} ${r.status} · ${r.graphId} v${r.graphVersion} · ${r.outputs.length} outputs · ${r.startedAt}`).join('\n') || 'No runs yet.';
  },
);

tool(
  'view_outputs',
  'Look at an asset’s outputs. Default: a numbered contact sheet (newest first) with a legend of output ids. Pick by outputIds, runId, nodeId or approved. full=true returns the images themselves at up to 1024px (max 4) for close inspection.',
  {
    projectId: ID,
    assetId: ID,
    outputIds: z.array(z.string()).optional(),
    runId: z.string().optional(),
    nodeId: z.string().optional(),
    approved: z.boolean().optional(),
    limit: z.number().int().min(1).max(64).default(16),
    full: z.boolean().default(false),
  },
  async ({ projectId, assetId, outputIds, runId, nodeId, approved, limit, full }) => {
    if (!full) {
      return contactSheet(projectId, assetId, { outputs: outputIds?.join(','), run: runId, node: nodeId, approved, limit, tile: outputIds?.length === 1 ? 768 : 256 });
    }
    const qs = new URLSearchParams(Object.entries({ run: runId, node: nodeId, approved }).filter(([, v]) => v !== undefined)).toString();
    let outs = await api('GET', `${A(projectId, assetId)}/outputs${qs ? `?${qs}` : ''}`);
    if (outputIds) outs = outputIds.map((id) => outs.find((o) => o.id === id)).filter(Boolean);
    else outs = outs.reverse();
    const meshes = outs.filter((o) => o.kind === 'mesh').slice(0, 8);
    outs = outs.filter((o) => o.kind === 'image').slice(0, 4);
    const content = meshes.map((o) => text(`${o.id} · 3D mesh (${o.file.split('.').pop()}) · ${o.path}${o.provenance?.taskId ? ` · tripo task ${o.provenance.taskId}` : ''} — images can't show it; its preview render is a separate image output of the same node/run`));
    if (!outs.length) return content.length ? content : 'No image outputs match.';
    for (const o of outs) {
      const { buffer } = await image(o.url);
      const small = await sharp(buffer).resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
      content.push(text(`${o.id} · seed ${o.provenance?.seed ?? '—'} · ${o.provenance?.template ?? (o.provenance?.kind === 'tripo' ? `tripo ${o.provenance.model} preview (task ${o.provenance.taskId})` : '')} · prompt: ${o.provenance?.prompt?.positive ?? '—'}${o.approved ? ' · ★approved' : ''}${o.note ? ` · note: ${o.note}` : ''}`));
      content.push(img(small, 'image/jpeg'));
    }
    return content;
  },
);

tool(
  'review_output',
  'Record a judgement on an output: approve it (approved outputs are what engine exports pick up), add a note on what is good or wrong, tag it.',
  { projectId: ID, assetId: ID, outputId: ID, approved: z.boolean().optional(), note: z.string().optional(), tags: z.array(z.string()).optional() },
  async ({ projectId, assetId, outputId, ...body }) => {
    const o = await api('PATCH', `${A(projectId, assetId)}/outputs/${outputId}`, body);
    return `${o.id}: ${o.approved ? 'approved' : 'not approved'}${o.note ? ` · note: ${o.note}` : ''}${o.tags?.length ? ` · tags: ${o.tags.join(', ')}` : ''}`;
  },
);

tool(
  'make_comfy_node',
  'Turn a ComfyUI workflow (API format — in ComfyUI: "Save (API Format)") into the data for a "comfy" node: inputs (text/image) and settings bound to workflow fields, outputs from SaveImage / mesh savers. Returns a draft plus notes and a check against the connected ComfyUI (missing node classes, available checkpoints). Review it, adjust (rename sockets, add min/max/options, drop settings), then add it with edit_graph {op:"addNode", type:"comfy", data:<draft>}.',
  { workflow: z.record(z.any()).optional().describe('the API-format workflow object'), path: z.string().optional().describe('…or an absolute path to a workflow .json file'), label: z.string().optional() },
  async ({ workflow, path: p, label }) => {
    let wf = workflow;
    if (!wf && p) {
      if (!fs.existsSync(p)) throw new ApiError('FILE_NOT_FOUND', `No file at ${p}`);
      wf = JSON.parse(fs.readFileSync(p, 'utf8'));
    }
    if (!wf) throw new ApiError('MISSING_WORKFLOW', 'Give workflow (object) or path (to a .json file).');
    const draft = await api('POST', '/api/comfy/infer-node', { workflow: wf, label: label || '' });
    let check = '';
    try {
      const i = await api('POST', '/api/comfy/inspect', { workflow: wf });
      check = i.missingClasses.length ? `⚠ ComfyUI is missing node classes: ${i.missingClasses.join(', ')} — install them or this node cannot run.` : '✓ every node class exists on the connected ComfyUI.';
      if (i.checkpoints.length) check += `\nCheckpoints available: ${i.checkpoints.slice(0, 20).join(', ')}`;
    } catch (e) {
      check = `(could not check against ComfyUI: ${e.message})`;
    }
    const d = draft.data;
    const summary = [
      `inputs: ${d.inputs.map((i) => `${i.name}:${i.type} → ${i.bind.map((b) => `${b.node}.${b.field}`).join('+')}`).join(', ') || '—'}`,
      `settings: ${d.settings.map((s) => `${s.name}:${s.type}=${JSON.stringify(s.default)} → ${s.bind.map((b) => `${b.node}.${b.field}`).join('+')}`).join(', ') || '—'}`,
      `outputs: ${d.outputs.map((o) => `${o.name}:${o.type}${o.from ? ` from ${o.from.join(',')}` : ''}`).join(', ')}`,
    ].join('\n');
    return `${summary}\n\nnotes:\n${draft.notes.map((n) => `- ${n}`).join('\n')}\n\n${check}\n\ndata (pass as addNode data):\n${JSON.stringify(d)}`;
  },
);

tool(
  'inspect_comfy',
  'What the connected ComfyUI has: checkpoints, LoRAs, samplers, schedulers — and, given a workflow, which of its node classes are missing. Use before building or changing a comfy node.',
  { workflow: z.record(z.any()).optional() },
  async ({ workflow }) => {
    const i = await api('POST', '/api/comfy/inspect', { workflow });
    return [
      `ComfyUI ${i.comfyUrl} — ${i.nodeClassCount} node classes`,
      workflow ? (i.missingClasses.length ? `missing classes: ${i.missingClasses.join(', ')}` : 'workflow: all node classes present') : '',
      `checkpoints: ${i.checkpoints.join(', ') || '—'}`,
      `loras: ${i.loras.join(', ') || '—'}`,
      `samplers: ${i.samplers.join(', ') || '—'}`,
      `schedulers: ${i.schedulers.join(', ') || '—'}`,
    ].filter(Boolean).join('\n');
  },
);

tool(
  'agent_setup',
  'How agent nodes run here: the command (Claude Code, headless), the MCP tool servers an agent node may list in data.tools (e.g. "blender"), and agents running now. Tool servers are configured by the user in config.agent.mcpServers.',
  {},
  async () => {
    const a = await api('GET', '/api/agent');
    return [
      `command: ${a.command} ${a.args.join(' ')}`.trim(),
      `tool servers available to agent nodes: ${a.tools.length ? a.tools.join(', ') : 'none configured yet (the user adds them to config.agent.mcpServers, e.g. {"blender": {"command": "uvx", "args": ["blender-mcp"]}})'}`,
      `permission mode: ${a.permissionMode} · max turns: ${a.maxTurns}${a.model ? ` · model: ${a.model}` : ''}`,
      a.running.length ? `running: ${a.running.map((r) => `${r.nodeId} (${r.revisions} revisions)`).join(', ')}` : 'no agents running',
      '',
      'Agent node data: { label, prompt, tools: [server names], inputs: [{name, type}], outputs: [{name, type}], limits: { maxRevisions 1–50, timeLimitSec 20–7200 }, model? }. Socket types: text, image, mesh, json, any.',
    ].join('\n');
  },
);

tool(
  'test_node',
  'Run ONE node (and only what it needs) to check it works — optionally feeding sample inputs instead of its upstream wires. inputs: socket name → { text } | { imageUrl } | { outputId } | { path }. Returns the run summary and a contact sheet of what it produced. Use this after creating or changing a comfy/agent node.',
  {
    projectId: ID,
    assetId: ID,
    graphId: z.string().default('main'),
    nodeId: ID,
    inputs: z.record(z.any()).optional(),
    force: z.boolean().default(true).describe('ignore the cache for this node (default true)'),
  },
  async ({ projectId, assetId, graphId, nodeId, inputs, force }) => {
    const r = await api('POST', `${G(projectId, assetId, graphId)}/run`, { nodes: [nodeId], inputs, force: force ? [nodeId] : undefined, timeout: WAIT_S });
    return finishRun(projectId, assetId, r, true);
  },
);

tool(
  'upload_image',
  'Upload a local image file (reference, sketch, source) so a graph can use it. Returns the imageUrl to put in an image or reference node: addNode {type:"image", data:{imageUrl}}.',
  { path: z.string().describe('absolute path to a PNG/JPEG/WebP on this machine') },
  async ({ path: p }) => {
    if (!fs.existsSync(p)) throw new ApiError('FILE_NOT_FOUND', `No file at ${p}`);
    const form = new FormData();
    form.append('image', new Blob([fs.readFileSync(p)]), path.basename(p));
    const res = await rawFetch('/api/upload', { method: 'POST', body: form });
    const j = await res.json();
    const d = j.data || j;
    if (!res.ok || j.ok === false) throw new ApiError(j.error?.code || 'UPLOAD_FAILED', j.error?.message || JSON.stringify(j));
    return `imageUrl: ${d.path || d.url}\n(use in addNode {type:"image", data:{imageUrl:"${d.path || d.url}"}})`;
  },
);

await server.connect(new StdioServerTransport());
console.error(`[nodus-mcp] ready — server at ${BASE}${AUTOSTART ? ' (autostart on)' : ''}`);
