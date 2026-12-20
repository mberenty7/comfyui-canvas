// Tripo node (image → 3D through Tripo's own API). The option list, defaults and
// limits come from the server's catalog (server/services/nodeCatalog.js), so the
// canvas and the agent API never disagree.
import { useEffect, useState } from 'react';
import type { Node } from '@xyflow/react';
import { apiGet } from './api';
import { useDoc } from './sync';
import type { Output } from './assetsApi';

export interface CatalogSetting {
  name: string;
  type: 'string' | 'text' | 'number' | 'integer' | 'boolean' | 'enum' | 'color' | 'json';
  default?: unknown;
  min?: number;
  max?: number;
  options?: string[];
  help?: string;
}
export interface CatalogDecl {
  type: string;
  label: string;
  help: string;
  settings: CatalogSetting[];
}

export interface TripoNodeData {
  label: string;
  model: string;
  texture: boolean;
  pbr: boolean;
  texture_quality: string;
  face_limit: number;
  quad: boolean;
  smart_low_poly: boolean;
  model_seed: number;
  texture_seed: number;
  [key: string]: unknown;
}

/** New-node data; matches the catalog defaults (seeds fixed so the recipe is reproducible). */
export const defaultTripoData = (): TripoNodeData => ({
  label: '',
  model: 'v3.1-20260211',
  texture: true,
  pbr: true,
  texture_quality: 'standard',
  texture_version: 'auto',
  delight: 'auto',
  geometry_quality: 'standard',
  face_limit: 0,
  quad: false,
  smart_low_poly: false,
  generate_parts: false,
  upscale: false,
  orientation: 'default',
  texture_alignment: 'original_image',
  export_orientation: 'auto',
  auto_size: false,
  export_uv: true,
  compress: 'none',
  enable_image_autofix: false,
  model_seed: Math.floor(Math.random() * 999999),
  texture_seed: Math.floor(Math.random() * 999999),
});

/** Short summary for the node face, e.g. "v3.1 · PBR · detailed · 20k faces". */
export function tripoSummary(d: Partial<TripoNodeData>): string {
  const parts = [String(d.model || 'v3.1-20260211').replace(/-\d{8}$/, '')];
  if (d.texture === false && d.pbr === false) parts.push('no texture');
  else parts.push(d.pbr === false ? 'textured' : 'PBR');
  if (d.texture_quality && d.texture_quality !== 'standard') parts.push(String(d.texture_quality));
  if (d.quad) parts.push('quad');
  if (d.smart_low_poly) parts.push('low-poly');
  if (d.face_limit) parts.push(`${Number(d.face_limit) >= 1000 ? `${Math.round(Number(d.face_limit) / 1000)}k` : d.face_limit} faces`);
  return parts.join(' · ');
}

let catalogPromise: Promise<CatalogDecl[]> | null = null;
/** One node type's declaration from GET /api/catalog (fetched once). */
export function useCatalogDecl(type: string): CatalogDecl | null {
  const [decl, setDecl] = useState<CatalogDecl | null>(null);
  useEffect(() => {
    catalogPromise ??= apiGet<{ nodeTypes: CatalogDecl[] }>('/api/catalog').then((c) => c.nodeTypes);
    let live = true;
    catalogPromise.then((all) => live && setDecl(all.find((d) => d.type === type) ?? null)).catch(() => {
      catalogPromise = null;
    });
    return () => {
      live = false;
    };
  }, [type]);
  return decl;
}

/** This node's outputs on the open asset, newest first. */
export function useNodeOutputs(nodeId: string): Output[] {
  const outputs = useDoc((s) => s.asset?.outputs);
  return (outputs ?? []).filter((o) => o.provenance.nodeId === nodeId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** The 3D model a node provides (a Model node's file, or a Tripo node's latest mesh). */
export function modelOf(node: Node | undefined): { modelUrl: string; filename: string } | null {
  if (!node) return null;
  if (node.type === 'model') {
    const d = node.data as { modelUrl?: string; filename?: string };
    return d.modelUrl ? { modelUrl: d.modelUrl, filename: d.filename || 'model' } : null;
  }
  if (node.type === 'tripo') {
    const mesh = (useDoc.getState().asset?.outputs ?? [])
      .filter((o) => o.provenance.nodeId === node.id && o.kind === 'mesh')
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
    return mesh ? { modelUrl: mesh.url, filename: mesh.file } : null;
  }
  return null;
}
