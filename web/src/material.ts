// Material node: tiling PBR textures from the server's Python worker. The list of
// materials and their sliders comes from GET /api/materials, so a new recipe shows
// up here without touching the canvas code.
import { useEffect } from 'react';
import { create } from 'zustand';
import { apiGet, apiPost } from './api';
import { useCanvasStore } from './store';

export interface MaterialSlider {
  name: string;
  label: string;
  default: number;
  min: number;
  max: number;
  step: number;
}
export interface MaterialDef {
  id: string;
  label: string;
  sliders: MaterialSlider[];
  shading?: MaterialShading;
  error?: string;
}
/** How a renderer should shade a material. "fabric" adds sheen: the soft edge glow of loose fibres. "metal" is lit by a softbox studio. */
export interface MaterialShading {
  kind: 'standard' | 'fabric' | 'metal';
  shape: 'cloth' | 'sphere' | 'flat';
  repeat: number;
  sheen?: number;
  sheen_roughness?: number;
  sheen_tint?: number;
  specular?: number;
}
export interface MaterialMaps {
  maps: { color: string; normal: string; orm: string; height: string; opacity?: string }; // base64 JPEG
  displacement: number;
  shading: MaterialShading;
}
export interface MaterialList {
  ready: boolean;
  help: string | null;
  sizes: string[];
  views: string[];
  materials: MaterialDef[];
}
export interface MaterialNodeData {
  label: string;
  material: string;
  values: Record<string, number>;
  seed: number;
  size: string;
  [key: string]: unknown;
}

/** New-node data; matches the catalog defaults. The first material is picked once the list loads. */
export const defaultMaterialData = (): MaterialNodeData => ({ label: '', material: '', values: {}, seed: 0, size: '2048' });

export const MATERIAL_OUTPUTS: { handle: string; label: string; help: string }[] = [
  { handle: 'basecolor', label: 'base color', help: 'Base color, no baked lighting' },
  { handle: 'normal', label: 'normal', help: 'Normal map, OpenGL (Y+)' },
  { handle: 'height', label: 'height', help: '16-bit height' },
  { handle: 'orm', label: 'ORM', help: 'R = ambient occlusion, G = roughness, B = metallic' },
  { handle: 'opacity', label: 'opacity', help: 'White = solid, black = hole. All white for materials without holes' },
  { handle: 'preview', label: 'preview', help: 'Lit preview render' },
];

interface Preview {
  url?: string;
  busy: boolean;
  error?: string;
}
interface MaterialState {
  list: MaterialList | null;
  listError: string | null;
  previews: Record<string, Preview>;
  open3D: string | null; // the node shown in the 3D view
  views: Record<string, string>; // which map each node's preview shows (not saved in the graph)
}
export const useMaterials = create<MaterialState>(() => ({ list: null, listError: null, previews: {}, open3D: null, views: {} }));

let loading = false;
export async function loadMaterials() {
  if (loading) return;
  loading = true;
  try {
    useMaterials.setState({ list: await apiGet<MaterialList>('/api/materials'), listError: null });
  } catch (e) {
    useMaterials.setState({ listError: (e as Error).message });
  } finally {
    loading = false;
  }
}

/** The material list, loaded when the first Material node appears. */
export function useMaterialList(): MaterialList | null {
  const list = useMaterials((s) => s.list);
  useEffect(() => {
    if (!useMaterials.getState().list) void loadMaterials();
  }, []);
  return list;
}

/** Set one slider (undefined = back to its default). Reads the newest values: a fast drag can fire again before React re-renders. */
export function setMaterialValue(id: string, name: string, v: number | undefined, update: (id: string, patch: Record<string, unknown>) => void) {
  const now = (useCanvasStore.getState().nodes.find((n) => n.id === id)?.data.values as Record<string, number>) ?? {};
  const { [name]: _old, ...rest } = now;
  update(id, { values: v === undefined ? rest : { ...rest, [name]: v } });
}

/** All maps for the 3D view. */
export const fetchMaps = (req: { material: string; values: Record<string, number>; seed: number; size: number }) => apiPost<MaterialMaps>('/api/materials/maps', req);

// ── Live previews ─────────────────────────────
// One request at a time per node. While a slider moves, only its newest position
// is asked for (rough but quick); once it settles, a clean one follows.

interface Request {
  material: string;
  values: Record<string, number>;
  seed: number;
  view: string;
}
const slots = new Map<string, { running: boolean; next: Request | null; shown: string }>();

const patch = (id: string, p: Partial<Preview>) =>
  useMaterials.setState((s) => ({ previews: { ...s.previews, [id]: { ...(s.previews[id] ?? { busy: false }), ...p } } }));

async function fetchPreview(req: Request, quality: 1 | 2): Promise<string> {
  const res = await fetch('/api/materials/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...req, quality }) });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message || `Preview failed (HTTP ${res.status})`);
  return URL.createObjectURL(await res.blob());
}

function show(id: string, url: string) {
  const old = useMaterials.getState().previews[id]?.url;
  patch(id, { url, error: undefined });
  if (old) setTimeout(() => URL.revokeObjectURL(old), 1000); // after the <img> has swapped
}

export async function requestPreview(id: string, req: Request) {
  const slot = slots.get(id) ?? { running: false, next: null, shown: '' };
  slots.set(id, slot);
  const key = JSON.stringify(req);
  if (!slot.running && slot.shown === key) return;
  slot.next = req;
  if (slot.running) return;
  slot.running = true;
  patch(id, { busy: true });
  try {
    while (slot.next) {
      const now: Request = slot.next;
      slot.next = null;
      const draft = await fetchPreview(now, 1);
      show(id, draft);
      if (slot.next) continue; // moved on already
      if (now.view === 'lit') {
        const clean = await fetchPreview(now, 2);
        if (slot.next) {
          URL.revokeObjectURL(clean);
          continue;
        }
        show(id, clean);
      }
      slot.shown = JSON.stringify(now);
    }
    patch(id, { busy: false });
  } catch (e) {
    slot.next = null;
    slot.shown = '';
    patch(id, { busy: false, error: (e as Error).message });
  } finally {
    slot.running = false;
  }
}

/** Forget a deleted node's preview. */
export function dropPreview(id: string) {
  const url = useMaterials.getState().previews[id]?.url;
  if (url) URL.revokeObjectURL(url);
  slots.delete(id);
  useMaterials.setState((s) => {
    const { [id]: _gone, ...previews } = s.previews;
    return { previews };
  });
}
