// Typed client for the projects → assets → graphs API (server/routes/assets.js).
// The same endpoints agents use, so the canvas and agents edit the same records.

export type AssetStatus = 'draft' | 'in_progress' | 'review' | 'approved' | 'final';
export const ASSET_STATUSES: AssetStatus[] = ['draft', 'in_progress', 'review', 'approved', 'final'];
export const STATUS_LABEL: Record<AssetStatus, string> = {
  draft: 'Draft',
  in_progress: 'In progress',
  review: 'Review',
  approved: 'Approved',
  final: 'Final',
};

export interface Category {
  id: string;
  name: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  assetCount: number;
  updatedAt: string;
  categories: Category[];
  statusCounts: Partial<Record<AssetStatus, number>>;
  thumbs: string[];
}

export interface AssetSummary {
  id: string;
  name: string;
  kind: string;
  status: AssetStatus;
  tags: string[];
  updatedAt: string;
  graphs: string[];
  outputCount: number;
  approvedCount: number;
  description: string;
  createdAt: string;
  thumb: string | null;
}

export interface Project extends Omit<ProjectSummary, 'assetCount' | 'statusCounts' | 'thumbs'> {
  assets: AssetSummary[];
}

export interface StoredNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}
export interface StoredEdge {
  id: string;
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
  data?: Record<string, unknown>;
}
export interface GraphRecord {
  id: string;
  name: string;
  version: number;
  updatedAt: string;
  nodes: StoredNode[];
  edges: StoredEdge[];
}

export interface Output {
  id: string;
  kind: 'image' | 'mesh';
  file: string;
  url: string;
  createdAt: string;
  approved: boolean;
  note?: string;
  tags?: string[];
  provenance: {
    runId: string;
    graphId: string;
    graphVersion: number;
    nodeId: string;
    /** Which output socket of the node made this file (Tripo, Material…). */
    socket?: string;
    template?: string;
    seed?: number;
    prompt?: { positive?: string; negative?: string } | null;
    params?: Record<string, unknown>;
  };
}

export interface Asset {
  id: string;
  projectId: string;
  name: string;
  kind: string;
  status: AssetStatus;
  tags: string[];
  description: string;
  createdAt: string;
  updatedAt: string;
  graphs: Record<string, GraphRecord>;
  outputs: Output[];
}

export interface RunNodeState {
  type: string;
  status: string;
  progress?: string;
  ms?: number;
  outputs?: string[];
  cachedFrom?: string;
  error?: { code: string; message: string };
  warnings?: string[];
  /** Tripo nodes: the paid task behind this result. */
  tripo?: { taskId: string | null; model?: string; status?: string; progress?: number; credits?: number | null; costAmount?: string | null; currency?: string | null; filesExpireAt?: string | null; resumed?: { fromRun: string } };
}
export interface RunRecord {
  id: string;
  graphId: string;
  graphVersion: number;
  status: 'running' | 'queued' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: string;
  finishedAt: string | null;
  targets: string[];
  nodes: Record<string, RunNodeState>;
  outputs: string[];
  warnings: string[];
  error: { code: string; message: string } | null;
  outputDetails?: Output[];
}

export class ApiError extends Error {
  constructor(public code: string, message: string, public status: number, public details?: unknown) {
    super(message);
  }
}

/** Identifies this browser tab, so it can ignore the echo of its own saves. */
export const CLIENT_ID = `tab_${Math.random().toString(36).slice(2, 10)}`;

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { 'X-Client-Id': CLIENT_ID, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!json || json.ok === false) {
    const e = json?.error;
    throw new ApiError(e?.code || `HTTP_${res.status}`, e?.message || res.statusText, res.status, e?.details);
  }
  return json.data as T;
}

const P = (pid: string) => `/api/projects/${pid}`;
const A = (pid: string, aid: string) => `${P(pid)}/assets/${aid}`;
const G = (pid: string, aid: string, gid: string) => `${A(pid, aid)}/graphs/${gid}`;

export const assetsApi = {
  listProjects: () => req<ProjectSummary[]>('GET', '/api/projects'),
  createProject: (name: string) => req<ProjectSummary>('POST', '/api/projects', { name }),
  renameProject: (pid: string, name: string) => req<ProjectSummary>('PATCH', P(pid), { name }),
  getProject: (pid: string) => req<Project>('GET', P(pid)),
  setCategories: (pid: string, categories: Category[]) => req<Project>('PATCH', P(pid), { categories }),
  listRuns: (pid: string, aid: string) => req<RunRecord[]>('GET', `${A(pid, aid)}/runs?limit=8`),

  createAsset: (pid: string, body: { name: string; kind?: string; tags?: string[] }) => req<Asset>('POST', `${P(pid)}/assets`, body),
  getAsset: (pid: string, aid: string) => req<Asset>('GET', A(pid, aid)),
  updateAsset: (pid: string, aid: string, body: Partial<Pick<Asset, 'name' | 'kind' | 'status' | 'tags' | 'description'>>) =>
    req<Asset>('PATCH', A(pid, aid), body),
  deleteAsset: (pid: string, aid: string) => req<unknown>('DELETE', A(pid, aid)),

  createGraph: (pid: string, aid: string, name: string) => req<GraphRecord>('POST', `${A(pid, aid)}/graphs`, { name }),
  getGraph: (pid: string, aid: string, gid: string) => req<GraphRecord>('GET', `${G(pid, aid, gid)}?view=raw`),
  saveGraph: (pid: string, aid: string, gid: string, body: { nodes: StoredNode[]; edges: StoredEdge[]; expectedVersion: number }) =>
    req<GraphRecord>('PUT', G(pid, aid, gid), body),

  run: (pid: string, aid: string, gid: string, body: { nodes?: string[]; force?: boolean | string[] }) =>
    req<RunRecord>('POST', `${G(pid, aid, gid)}/run`, { ...body, wait: false }),
  getRun: (pid: string, aid: string, rid: string) => req<RunRecord>('GET', `${A(pid, aid)}/runs/${rid}`),
  cancelRun: (pid: string, aid: string, rid: string) => req<unknown>('POST', `${A(pid, aid)}/runs/${rid}/cancel`),

  reviewOutput: (pid: string, aid: string, oid: string, body: { approved?: boolean; note?: string }) =>
    req<Output>('PATCH', `${A(pid, aid)}/outputs/${oid}`, body),
};

/**
 * A small version of an output image (served as WebP by the server and kept by the
 * browser). Full-size material maps are several MB each; panels and nodes only need
 * a thumbnail. Other URLs (uploads, data URLs, ComfyUI) are returned unchanged.
 */
export function thumbUrl(url: string | null | undefined, w: 128 | 256 | 512 = 256): string {
  if (!url) return '';
  return /^\/api\/projects\/[^/]+\/assets\/[^/]+\/files\/[^/?]+$/.test(url) ? `${url}?w=${w}` : url;
}
