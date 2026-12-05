// Generic node kinds (comfy, agent): sockets and implementation live in the
// node's own data — see server/services/genericNodes.js.
import type { Node } from '@xyflow/react';

export type SocketType = 'text' | 'image' | 'mesh' | 'json' | 'any';
export const SOCKET_TYPES: SocketType[] = ['text', 'image', 'mesh', 'json', 'any'];
export interface Socket {
  name: string;
  type: SocketType;
  label?: string;
  optional?: boolean;
  bind?: { node: string; field: string }[];
}
export interface ComfySetting {
  name: string;
  type: 'text' | 'number' | 'integer' | 'boolean' | 'select' | 'seed';
  label?: string;
  default?: unknown;
  min?: number;
  max?: number;
  options?: string[];
  bind: { node: string; field: string }[];
}
export interface ComfyNodeData {
  label: string;
  inputs: Socket[];
  outputs: Socket[];
  settings: ComfySetting[];
  values: Record<string, unknown>;
  workflow: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  count: number;
  seedMode: 'increment' | 'random' | 'fixed';
  notes?: string;
}
export interface AgentNodeData {
  label: string;
  prompt: string;
  tools: string[];
  inputs: Socket[];
  outputs: Socket[];
  limits: { maxRevisions: number; timeLimitSec: number };
  model?: string;
  notes?: string;
}

export const isGeneric = (n: Pick<Node, 'type'> | undefined) => n?.type === 'comfy' || n?.type === 'agent';

/** Legacy port types → socket types (prompt ≈ text, model ≈ mesh). */
export const canonical = (t: string) => (t === 'prompt' ? 'text' : t === 'model' ? 'mesh' : t);
export const compatible = (out: string, input: string) => input === 'any' || out === 'any' || canonical(out) === canonical(input);

export const SOCKET_COLOR: Record<string, string> = {
  text: '#a855f7',
  prompt: '#a855f7',
  image: '#4a9eff',
  mesh: '#2dd4bf',
  model: '#2dd4bf',
  json: '#f5a524',
  any: '#9d9db5',
};

export function genericOutputType(n: Node, handle: string | null | undefined): string | null {
  const outs = ((n.data as { outputs?: Socket[] }).outputs ?? []) as Socket[];
  return (outs.find((o) => o.name === handle) ?? outs[0])?.type ?? null;
}
export function genericInputType(n: Node, handle: string | null | undefined): string | null {
  const ins = ((n.data as { inputs?: Socket[] }).inputs ?? []) as Socket[];
  return ins.find((i) => i.name === handle)?.type ?? null;
}

export const defaultComfyData = (): ComfyNodeData => ({ label: 'ComfyUI node', inputs: [], outputs: [{ name: 'images', type: 'image' }], settings: [], values: {}, workflow: {}, count: 1, seedMode: 'increment' });
export const defaultAgentData = (): AgentNodeData => ({
  label: 'Agent',
  prompt: '',
  tools: [],
  inputs: [{ name: 'reference', type: 'image' }],
  outputs: [{ name: 'result', type: 'image' }],
  limits: { maxRevisions: 5, timeLimitSec: 600 },
  model: '',
});
