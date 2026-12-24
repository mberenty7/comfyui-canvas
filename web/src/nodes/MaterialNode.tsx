import { useEffect } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useCanvasStore } from '../store';
import { SOCKET_COLOR } from '../generic';
import { useNodeOutputs } from '../tripo';
import { thumbUrl } from '../assetsApi';
import { MATERIAL_OUTPUTS, dropPreview, requestPreview, useMaterialList, useMaterials, type MaterialNodeData } from '../material';

const BORDER: Record<string, string> = { running: '#ff9800', done: '#3ecf8e', error: '#f2555a' };
const ACCENT = '#e08a4f';

/** Procedural tiling material with a live preview. Sliders are in the Properties panel. */
export function MaterialNode({ id, data, selected }: NodeProps) {
  const d = data as unknown as MaterialNodeData;
  const list = useMaterialList();
  const status = useCanvasStore((s) => s.genStatus[id]);
  const update = useCanvasStore((s) => s.updateNodeData);
  const live = useMaterials((s) => s.previews[id]);
  const view = useMaterials((s) => s.views[id] ?? 'lit');
  const in3D = useMaterials((s) => s.open3D === id); // the 3D window covers this node: don't make previews nobody sees
  const saved = thumbUrl(useNodeOutputs(id).find((o) => o.provenance.socket === 'preview')?.url, 512) || undefined;
  const def = list?.materials.find((m) => m.id === d.material);
  const values = JSON.stringify(d.values ?? {});

  useEffect(() => {
    const first = list?.materials.find((m) => !m.error);
    if (!d.material && first) update(id, { material: first.id });
  }, [id, list, d.material, update]);

  useEffect(() => {
    if (list?.ready && d.material && !in3D) void requestPreview(id, { material: d.material, values: JSON.parse(values), seed: d.seed ?? 0, view });
  }, [id, list?.ready, d.material, values, d.seed, view, in3D]);

  useEffect(() => () => {
    if (!useCanvasStore.getState().nodes.some((n) => n.id === id)) dropPreview(id);
  }, [id]);

  const stateColor = status ? BORDER[status.state] : undefined;
  const src = live?.url ?? saved;
  const problem = live?.error ?? (list && !list.ready ? list.help : null);

  return (
    <div
      className={`cv-node gn-node material-node${selected ? ' selected' : ''}`}
      style={{ borderColor: selected ? '#fff' : stateColor ?? ACCENT, borderStyle: status?.state === 'running' ? 'dashed' : 'solid' }}
    >
      <div className="gn-head">
        <span className="gn-kind" style={{ color: ACCENT }}>Material</span>
        <span className="gn-title">{d.label || def?.label || d.material || '…'}</span>
      </div>
      <div className="mt-face" title="Double-click to view in 3D" onDoubleClick={() => list?.ready && def && useMaterials.setState({ open3D: id })}>
        {src ? <img src={src} alt="Material preview" draggable={false} /> : <div className="mt-empty">{problem ? 'No preview' : 'Preparing preview…'}</div>}
        {live?.busy && src && <span className="mt-busy">updating…</span>}
      </div>
      {problem && <div className="mt-problem">{problem}</div>}
      <div className="gn-sockets">
        <div className="gn-col gn-foot" style={{ padding: '2px 10px 0' }}>
          {d.size}px{d.seed ? ` · variation ${d.seed}` : ''}
        </div>
        <div className="gn-col gn-col-out">
          {MATERIAL_OUTPUTS.map((o) => (
            <div key={o.handle} className="gn-socket gn-out" title={o.help}>
              {o.label}
              <Handle id={o.handle} type="source" position={Position.Right} className="gn-handle" style={{ background: SOCKET_COLOR.image }} />
            </div>
          ))}
        </div>
      </div>
      {status && <div className="cv-node-status gn-status">{status.text}</div>}
    </div>
  );
}
