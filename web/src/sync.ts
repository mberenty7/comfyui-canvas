// Document sync: the canvas edits either the local Scratch canvas (localStorage,
// as before) or an asset graph that lives on the server — the same record agents
// edit through the API/MCP.
//
// Asset mode:
//   • Autosave: debounced PUT of the whole graph with expectedVersion.
//   • Live: the server broadcasts every change over /ws. Remote edits are pulled
//     and merged into the canvas while you work.
//   • Merge: three-way, node-by-node and edge-by-edge (base = last synced graph).
//     Your change and a remote change to different nodes both survive; when the
//     same node changed on both sides, yours wins. A refused save (409 STALE)
//     goes through the same merge and retries.
//   • Runs: Generate nodes run on the server; progress and results stream back.

import { create } from 'zustand';
import type { Node, Edge } from '@xyflow/react';
import { useCanvasStore } from './store';
import { fromCanvasFormat } from './serialize';
import { addLog } from './logStore';
import {
  assetsApi,
  ApiError,
  CLIENT_ID,
  type Asset,
  type Category,
  type GraphRecord,
  type Output,
  type RunRecord,
  type StoredEdge,
  type StoredNode,
} from './assetsApi';
import type { CanvasFileV2 } from './types';

export const SCRATCH_KEY = 'comfyui-canvas-autosave';

export interface DocRef {
  projectId: string;
  assetId: string;
  graphId: string;
}
export type SaveState = 'saved' | 'pending' | 'saving' | 'error';
export interface Toast {
  id: number;
  text: string;
  level: 'info' | 'success' | 'warn' | 'error';
}

interface DocState {
  /** What the editor holds: nothing (tracker pages), the Scratch canvas, or an asset graph. */
  mode: 'none' | 'scratch' | 'asset';
  doc: DocRef | null;
  projectName: string;
  /** The open project's asset categories. */
  categories: Category[];
  asset: Asset | null;
  version: number;
  saveState: SaveState;
  saveError: string | null;
  live: boolean;
  /** Bumped when projects/assets change anywhere, so lists refresh. */
  libraryNonce: number;
  /** Bumped when any run changes state (for run lists outside the editor). */
  runNonce: number;
  /** Bumped when the canvas should re-fit (a document was opened). */
  fitNonce: number;
  /** Recent runs of the open asset, newest last. */
  runs: RunRecord[];
  toasts: Toast[];
  /** Set while a remote (agent) edit is being shown, for a brief highlight. */
  remoteFlash: number;
}

export const useDoc = create<DocState>(() => ({
  mode: 'none',
  doc: null,
  projectName: '',
  categories: [],
  asset: null,
  version: 0,
  saveState: 'saved',
  saveError: null,
  live: false,
  libraryNonce: 0,
  runNonce: 0,
  fitNonce: 0,
  runs: [],
  toasts: [],
  remoteFlash: 0,
}));

let toastId = 0;
export function notify(text: string, level: Toast['level'] = 'info') {
  const t = { id: ++toastId, text, level };
  useDoc.setState({ toasts: [...useDoc.getState().toasts, t].slice(-4) });
  setTimeout(() => useDoc.setState({ toasts: useDoc.getState().toasts.filter((x) => x.id !== t.id) }), level === 'error' ? 7000 : 3500);
  addLog(text, level === 'warn' ? 'warn' : level);
}

// ── Snapshots ─────────────────────────────────

// Derived from edges on the canvas; never stored.
const DERIVED = ['connectedInputs', 'connectedWorkflow', 'connectedModel', 'connectedImage'];
const round = (v: number) => Math.round(v * 10) / 10;

function stripNode(n: { id: string; type?: string; position: { x: number; y: number }; data?: Record<string, unknown> }): StoredNode {
  const data = { ...(n.data ?? {}) };
  for (const k of DERIVED) delete data[k];
  return { id: n.id, type: n.type ?? 'default', position: { x: round(n.position.x), y: round(n.position.y) }, data };
}

function stripEdge(e: { id: string; source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null; data?: Record<string, unknown> }): StoredEdge {
  return { id: e.id, source: e.source, sourceHandle: e.sourceHandle ?? null, target: e.target, targetHandle: e.targetHandle ?? null, data: { ...(e.data ?? {}) } };
}

/** JSON with sorted keys, so equal content compares equal. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_, x) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x,
  );
}

interface Snap {
  nodes: StoredNode[];
  edges: StoredEdge[];
}
const snapCanvas = (): Snap => {
  const { nodes, edges } = useCanvasStore.getState();
  return { nodes: nodes.map(stripNode), edges: edges.map(stripEdge) };
};
const snapRecord = (g: { nodes: StoredNode[]; edges: StoredEdge[] }): Snap => ({ nodes: g.nodes.map(stripNode), edges: g.edges.map(stripEdge) });
const sameSnap = (a: Snap, b: Snap) => stable(a) === stable(b);

/** Three-way merge of one list keyed by id. Conflicts (both changed) keep local. */
function mergeList<T extends { id: string }>(base: T[], local: T[], remote: T[]): { list: T[]; localIds: Set<string> } {
  const key = (list: T[]) => new Map(list.map((x) => [x.id, stable(x)]));
  const B = key(base);
  const L = key(local);
  const R = key(remote);
  const byL = new Map(local.map((x) => [x.id, x]));
  const byR = new Map(remote.map((x) => [x.id, x]));
  const out: T[] = [];
  const localIds = new Set<string>();
  const ids = [...new Set([...remote.map((x) => x.id), ...local.map((x) => x.id)])];
  for (const id of ids) {
    const b = B.get(id);
    const l = L.get(id);
    const r = R.get(id);
    let pick: 'l' | 'r' | null;
    if (l === r) pick = l === undefined ? null : 'l';
    else if (l === b) pick = r === undefined ? null : 'r'; // only remote changed (or deleted)
    else if (r === b) pick = l === undefined ? null : 'l'; // only local changed (or deleted)
    else pick = l !== undefined ? 'l' : 'r'; // both changed: keep local; edit beats delete
    if (pick === 'l') {
      out.push(byL.get(id)!);
      if (l !== r) localIds.add(id);
    } else if (pick === 'r') out.push(byR.get(id)!);
  }
  return { list: out, localIds };
}

function merge3(base: Snap, local: Snap, remote: Snap): Snap {
  const nodes = mergeList(base.nodes, local.nodes, remote.nodes).list;
  const ids = new Set(nodes.map((n) => n.id));
  const { list, localIds } = mergeList(base.edges, local.edges, remote.edges);
  // Drop wires to deleted nodes; keep one wire per input (local wins).
  const valid = list.filter((e) => ids.has(e.source) && ids.has(e.target));
  const taken = new Map<string, StoredEdge>();
  for (const e of [...valid.filter((x) => localIds.has(x.id)), ...valid.filter((x) => !localIds.has(x.id))]) {
    const k = e.targetHandle ? `${e.target}:${e.targetHandle}` : `edge:${e.id}`;
    if (!taken.has(k)) taken.set(k, e);
  }
  return { nodes, edges: valid.filter((e) => [...taken.values()].includes(e)) };
}

// ── Applying a graph to the canvas ────────────

let applying = false;

function maxCounter(nodes: { id: string }[]): number {
  let max = 0;
  for (const n of nodes) {
    const m = /^node_(\d+)$/.exec(n.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

function applyToCanvas(g: Snap, reset = false) {
  const cs = useCanvasStore.getState();
  const prevN = new Map(cs.nodes.map((n) => [n.id, n]));
  const prevE = new Map(cs.edges.map((e) => [e.id, e]));
  // Keep existing objects where nothing changed (no re-render, selection and
  // measured sizes survive); otherwise carry UI state onto the new content.
  const nodes: Node[] = g.nodes.map((sn) => {
    const p = prevN.get(sn.id);
    if (p && !reset && stable(stripNode(p)) === stable(sn)) return p;
    return { ...(reset ? {} : p), id: sn.id, type: sn.type, position: { ...sn.position }, data: { ...sn.data } } as Node;
  });
  const groupOf = new Map(nodes.map((n) => [n.id, (n.data?.group as string) || 'root']));
  const edges: Edge[] = g.edges.map((se) => {
    const p = prevE.get(se.id);
    if (p && !reset && stable(stripEdge(p)) === stable(se)) return p;
    return {
      ...(reset ? {} : p),
      id: se.id,
      source: se.source,
      sourceHandle: se.sourceHandle ?? null,
      target: se.target,
      targetHandle: se.targetHandle ?? null,
      data: { ...se.data, group: (se.data?.group as string) || groupOf.get(se.source) || 'root' },
    } as Edge;
  });
  applying = true;
  try {
    useCanvasStore.setState({
      nodes,
      edges,
      nodeIdCounter: Math.max(reset ? 0 : cs.nodeIdCounter, maxCounter(nodes)),
      ...(reset
        ? { selectedId: null, currentGroup: 'root', groupPath: [{ id: 'root', name: 'Root' }], genStatus: {} }
        : { selectedId: nodes.some((n) => n.id === cs.selectedId) ? cs.selectedId : null }),
    });
  } finally {
    applying = false;
  }
}

// ── Save / pull (serialized through one queue) ──

let base: Snap | null = null;
let queue: Promise<unknown> = Promise.resolve();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => undefined);
  return p;
}
const sameDoc = (a: DocRef | null, b: DocRef | null) => !!a && !!b && a.projectId === b.projectId && a.assetId === b.assetId && a.graphId === b.graphId;

function scheduleSave() {
  if (!useDoc.getState().doc) return;
  if (useDoc.getState().saveState !== 'saving') useDoc.setState({ saveState: 'pending' });
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void enqueue(() => save());
  }, 600);
}

async function save(attempt = 0): Promise<void> {
  const doc = useDoc.getState().doc;
  if (!doc || !base) return;
  const cur = snapCanvas();
  if (sameSnap(cur, base)) {
    useDoc.setState({ saveState: 'saved', saveError: null });
    return;
  }
  useDoc.setState({ saveState: 'saving' });
  try {
    const g = await assetsApi.saveGraph(doc.projectId, doc.assetId, doc.graphId, { ...cur, expectedVersion: useDoc.getState().version });
    if (!sameDoc(doc, useDoc.getState().doc)) return;
    base = cur;
    useDoc.setState({ version: g.version, saveState: saveTimer ? 'pending' : 'saved', saveError: null });
  } catch (e) {
    if (e instanceof ApiError && e.code === 'STALE' && attempt < 3) {
      // Someone (an agent, another tab) saved first: merge their changes in, retry.
      await pull(true);
      return save(attempt + 1);
    }
    useDoc.setState({ saveState: 'error', saveError: (e as Error).message });
    notify(`Couldn't save: ${(e as Error).message}`, 'error');
  }
}

/** Fetch the server graph and merge it into the canvas. */
async function pull(force = false): Promise<void> {
  const doc = useDoc.getState().doc;
  if (!doc) return;
  const remote = await assetsApi.getGraph(doc.projectId, doc.assetId, doc.graphId);
  if (!sameDoc(doc, useDoc.getState().doc)) return;
  if (!force && remote.version <= useDoc.getState().version) return;
  const rs = snapRecord(remote);
  const local = snapCanvas();
  const merged = !base || sameSnap(local, base) ? rs : merge3(base, local, rs);
  base = rs;
  useDoc.setState({ version: remote.version, remoteFlash: Date.now() });
  applyToCanvas(merged);
  if (!sameSnap(merged, rs)) scheduleSave();
  else if (useDoc.getState().saveState !== 'saving') useDoc.setState({ saveState: 'saved' });
}

/** Save now (e.g. before a run or switching documents). */
export async function flushSave(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  await enqueue(() => save());
}

// ── Opening documents ─────────────────────────

let scratchTimer: ReturnType<typeof setTimeout> | null = null;

function writeScratch() {
  if (scratchTimer) {
    clearTimeout(scratchTimer);
    scratchTimer = null;
  }
  // Only the Scratch canvas may be written to the Scratch slot — never an asset graph.
  if (useDoc.getState().mode !== 'scratch') return;
  try {
    localStorage.setItem(SCRATCH_KEY, JSON.stringify(useCanvasStore.getState().serialize()));
  } catch (err) {
    console.warn('Scratch autosave failed:', err);
  }
}

function loadScratch() {
  try {
    const saved = localStorage.getItem(SCRATCH_KEY);
    applying = true;
    if (saved) useCanvasStore.getState().deserialize(JSON.parse(saved) as CanvasFileV2);
    else useCanvasStore.setState({ nodes: [], edges: [], selectedId: null, currentGroup: 'root', groupPath: [{ id: 'root', name: 'Root' }] });
  } catch (err) {
    console.error('Scratch restore failed:', err);
  } finally {
    applying = false;
  }
}

// Each open/close bumps this; a slower, superseded open gives up after its fetch.
let openSeq = 0;

export async function openAsset(ref: Omit<DocRef, 'graphId'> & { graphId?: string }) {
  const seq = ++openSeq;
  const st = useDoc.getState();
  if (st.mode === 'asset' && st.doc && st.doc.projectId === ref.projectId && st.doc.assetId === ref.assetId && (!ref.graphId || st.doc.graphId === ref.graphId)) return;
  if (st.mode === 'asset') await flushSave();
  else if (st.mode === 'scratch') writeScratch();
  const [asset, project] = await Promise.all([assetsApi.getAsset(ref.projectId, ref.assetId), assetsApi.getProject(ref.projectId)]);
  if (seq !== openSeq) return;
  const graphId = ref.graphId && asset.graphs[ref.graphId] ? ref.graphId : asset.graphs.main ? 'main' : Object.keys(asset.graphs)[0];
  const graph: GraphRecord = asset.graphs[graphId];
  const doc = { projectId: ref.projectId, assetId: ref.assetId, graphId };
  base = snapRecord(graph);
  useDoc.setState({
    mode: 'asset',
    doc,
    asset,
    projectName: project.name,
    categories: project.categories,
    version: graph.version,
    saveState: 'saved',
    saveError: null,
    runs: [],
    fitNonce: useDoc.getState().fitNonce + 1,
  });
  applyToCanvas(base, true);
  // Show the asset's run history (newest last), not just this session's runs.
  assetsApi.listRuns(doc.projectId, doc.assetId).then(
    (list) => {
      if (!sameDoc(doc, useDoc.getState().doc)) return;
      const known = new Set(useDoc.getState().runs.map((r) => r.id));
      const older = (list as RunRecord[]).filter((r) => !known.has(r.id)).reverse();
      useDoc.setState({ runs: [...older, ...useDoc.getState().runs] });
    },
    () => undefined,
  );
}

export async function openScratch() {
  ++openSeq;
  if (useDoc.getState().mode === 'scratch') return;
  if (useDoc.getState().mode === 'asset') await flushSave();
  base = null;
  useDoc.setState({ mode: 'scratch', doc: null, asset: null, projectName: '', version: 0, runs: [], saveState: 'saved', fitNonce: useDoc.getState().fitNonce + 1 });
  loadScratch();
}

/** Leave the editor (back to tracker pages): save, then empty the canvas. */
export async function closeDoc() {
  ++openSeq;
  const mode = useDoc.getState().mode;
  if (mode === 'none') return;
  if (mode === 'asset') await flushSave();
  else writeScratch();
  base = null;
  useDoc.setState({ mode: 'none', doc: null, asset: null, projectName: '', version: 0, runs: [], saveState: 'saved' });
  applying = true;
  try {
    useCanvasStore.setState({ nodes: [], edges: [], selectedId: null, genStatus: {}, currentGroup: 'root', groupPath: [{ id: 'root', name: 'Root' }] });
  } finally {
    applying = false;
  }
}

/** The Scratch canvas as a file (live canvas if Scratch is open, else the saved copy). */
export function scratchFile(): CanvasFileV2 | null {
  if (useDoc.getState().mode === 'scratch') return useCanvasStore.getState().serialize();
  try {
    const saved = localStorage.getItem(SCRATCH_KEY);
    return saved ? (JSON.parse(saved) as CanvasFileV2) : null;
  } catch {
    return null;
  }
}

/** Create an asset from a saved canvas file (the Scratch canvas or a .json export). */
export async function importCanvasAsAsset(projectId: string, name: string, file: CanvasFileV2, kind = ''): Promise<Asset> {
  const r = fromCanvasFormat(file);
  const groupOf = new Map(r.nodes.map((n) => [n.id, (n.data?.group as string) || 'root']));
  const nodes = r.nodes.map(stripNode);
  const edges = r.edges.map((e) => stripEdge({ ...e, data: { ...e.data, group: groupOf.get(e.source) || 'root' } }));
  const asset = await assetsApi.createAsset(projectId, { name, kind });
  await assetsApi.saveGraph(projectId, asset.id, 'main', { nodes, edges, expectedVersion: asset.graphs.main.version });
  return asset;
}

// ── Asset metadata, outputs and runs ──────────

let assetTimer: ReturnType<typeof setTimeout> | null = null;
export function refreshAsset() {
  if (assetTimer) clearTimeout(assetTimer);
  assetTimer = setTimeout(async () => {
    const doc = useDoc.getState().doc;
    if (!doc) return;
    try {
      const asset = await assetsApi.getAsset(doc.projectId, doc.assetId);
      if (sameDoc(doc, useDoc.getState().doc)) useDoc.setState({ asset });
    } catch {
      /* asset deleted — leave as is */
    }
  }, 200);
}

export async function updateAssetMeta(patch: Parameters<typeof assetsApi.updateAsset>[2]) {
  const doc = useDoc.getState().doc;
  if (!doc) return;
  const asset = await assetsApi.updateAsset(doc.projectId, doc.assetId, patch);
  useDoc.setState({ asset: { ...useDoc.getState().asset!, ...asset } });
}

export async function reviewOutput(o: Output, patch: { approved?: boolean; note?: string }) {
  const doc = useDoc.getState().doc;
  if (!doc) return;
  await assetsApi.reviewOutput(doc.projectId, doc.assetId, o.id, patch);
  refreshAsset();
}

const runTimers = new Map<string, ReturnType<typeof setTimeout>>();

function statusText(n: RunRecord['nodes'][string], outputs: number): { state: 'running' | 'done' | 'error' | 'idle'; text: string } {
  const noun = n.type === 'generate' ? 'image' : 'output';
  switch (n.status) {
    case 'pending':
      return { state: 'running', text: 'Queued…' };
    case 'running':
      return { state: 'running', text: n.progress ? (/^\d/.test(n.progress) ? `Generating ${n.progress}…` : `${n.progress[0].toUpperCase()}${n.progress.slice(1)}…`) : 'Running…' };
    case 'done':
      return { state: 'done', text: `Done — ${outputs} ${noun}${outputs === 1 ? '' : 's'}` };
    case 'cached':
      return { state: 'done', text: `Cached — ${outputs} ${noun}${outputs === 1 ? '' : 's'}` };
    case 'failed':
      return { state: 'error', text: n.error?.message || 'Failed' };
    case 'skipped':
      return { state: 'error', text: n.error?.message || 'Skipped' };
    default:
      return { state: 'idle', text: n.status };
  }
}

function applyRun(rec: RunRecord) {
  const runs = useDoc.getState().runs.filter((r) => r.id !== rec.id);
  useDoc.setState({ runs: [...runs, rec].slice(-20) });
  if (rec.graphId !== useDoc.getState().doc?.graphId) return;
  const cs = useCanvasStore.getState();
  for (const [nid, n] of Object.entries(rec.nodes)) {
    if (!['generate', 'comfy', 'agent', 'tripo', 'material'].includes(n.type)) continue;
    const outs = (rec.outputDetails || []).filter((o) => o.provenance.nodeId === nid);
    const st = statusText(n, outs.length || n.outputs?.length || 0);
    cs.setGenStatus(nid, { ...st, results: outs.filter((o) => o.kind === 'image').map((o) => ({ id: o.id, url: o.url })), runId: rec.id });
  }
}

function onRunEvent(runId: string) {
  if (runTimers.has(runId)) return;
  runTimers.set(
    runId,
    setTimeout(async () => {
      runTimers.delete(runId);
      const doc = useDoc.getState().doc;
      if (!doc) return;
      try {
        const rec = await assetsApi.getRun(doc.projectId, doc.assetId, runId);
        if (!sameDoc(doc, useDoc.getState().doc)) return;
        const prev = useDoc.getState().runs.find((r) => r.id === runId);
        applyRun(rec);
        const finished = rec.status !== 'running' && rec.status !== 'queued';
        if (finished && prev?.status === 'running') {
          if (rec.status === 'succeeded') notify(`Run finished — ${rec.outputs.length} output${rec.outputs.length === 1 ? '' : 's'}`, 'success');
          else if (rec.status === 'failed') notify(`Run failed: ${rec.error?.message || 'see the Generate node'}`, 'error');
          refreshAsset();
        }
      } catch {
        /* run vanished */
      }
    }, 300),
  );
}

/** Run on the server: the given Generate nodes, or every Generate node. */
export async function runOnServer(nodeIds?: string[]) {
  const doc = useDoc.getState().doc;
  if (!doc) return;
  await flushSave(); // the server runs what it has stored
  const cs = useCanvasStore.getState();
  const targets = nodeIds ?? cs.nodes.filter((n) => ['generate', 'comfy', 'agent', 'tripo', 'material'].includes(n.type ?? '')).map((n) => n.id);
  for (const id of targets) cs.setGenStatus(id, { state: 'running', text: 'Starting…' });
  try {
    const rec = await assetsApi.run(doc.projectId, doc.assetId, doc.graphId, { nodes: nodeIds });
    applyRun(rec);
    onRunEvent(rec.id);
  } catch (e) {
    for (const id of targets) cs.setGenStatus(id, { state: 'error', text: (e as Error).message });
    notify(`Run failed to start: ${(e as Error).message}`, 'error');
  }
}

// ── Live connection ───────────────────────────

let ws: WebSocket | null = null;
let retry = 0;

function connect() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  ws = new WebSocket(url);
  ws.onopen = () => {
    const wasOffline = retry > 0;
    retry = 0;
    useDoc.setState({ live: true });
    // Catch up on anything missed while disconnected.
    if (wasOffline && useDoc.getState().doc) void enqueue(() => pull(true));
  };
  ws.onclose = () => {
    useDoc.setState({ live: false });
    setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
  };
  ws.onmessage = (ev) => {
    let m: { type: string; kind?: string; projectId?: string; assetId?: string; graphId?: string; version?: number; by?: string; runId?: string; op?: string };
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.type !== 'change') return;
    if (m.kind === 'run') useDoc.setState({ runNonce: useDoc.getState().runNonce + 1 });
    const st = useDoc.getState();
    const doc = st.doc;
    const mine = !!doc && m.projectId === doc.projectId && m.assetId === doc.assetId;
    if (m.kind === 'project' || m.kind === 'asset' || m.kind === 'outputs' || (m.kind === 'graph' && m.op !== 'save')) {
      useDoc.setState({ libraryNonce: st.libraryNonce + 1 });
    }
    if (!mine) return;
    if (m.kind === 'graph' && m.graphId === doc!.graphId && m.by !== CLIENT_ID && (m.version ?? 0) > st.version) {
      void enqueue(() => pull()).then(() => {
        if (m.op && m.op !== 'save') notify('Graph updated by an agent', 'info');
      });
    } else if (m.kind === 'asset' || m.kind === 'outputs') {
      refreshAsset();
    } else if (m.kind === 'run' && m.runId) {
      onRunEvent(m.runId);
    }
  };
}

// ── Startup ───────────────────────────────────

let started = false;
export function initSync() {
  if (started) return;
  started = true;
  // One-time safety copy of the existing Scratch canvas before sync first runs.
  try {
    const existing = localStorage.getItem(SCRATCH_KEY);
    if (existing && !localStorage.getItem(`${SCRATCH_KEY}-backup`)) localStorage.setItem(`${SCRATCH_KEY}-backup`, existing);
  } catch {
    /* storage full or blocked */
  }
  useCanvasStore.subscribe(() => {
    if (applying) return;
    const mode = useDoc.getState().mode;
    if (mode === 'asset') scheduleSave();
    else if (mode === 'scratch') {
      if (scratchTimer) clearTimeout(scratchTimer);
      scratchTimer = setTimeout(writeScratch, 1000);
    }
  });
  connect();
  // Which document is open is decided by the URL (see route.ts / App.tsx).
  // Don't lose a pending save when the tab closes.
  window.addEventListener('beforeunload', (e) => {
    const s = useDoc.getState().saveState;
    if (useDoc.getState().doc && (s === 'pending' || s === 'saving')) {
      void flushSave();
      e.preventDefault();
    }
  });
}
