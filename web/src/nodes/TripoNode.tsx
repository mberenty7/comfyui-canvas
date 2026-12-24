import { thumbUrl } from '../assetsApi';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useCanvasStore } from '../store';
import { SOCKET_COLOR } from '../generic';
import { tripoSummary, useNodeOutputs, type TripoNodeData } from '../tripo';

const BORDER: Record<string, string> = { running: '#ff9800', done: '#3ecf8e', error: '#f2555a' };
const ACCENT = '#00b894';

/** Tripo: image → 3D through Tripo's own API. Outputs the mesh and Tripo's preview render. */
export function TripoNode({ id, data, selected }: NodeProps) {
  const d = data as unknown as TripoNodeData;
  const status = useCanvasStore((s) => s.genStatus[id]);
  const outputs = useNodeOutputs(id);
  const stateColor = status ? BORDER[status.state] : undefined;
  // Latest preview: from the current run if there is one, else the newest saved output.
  const preview = status?.results?.[0]?.url ?? outputs.find((o) => o.kind === 'image')?.url;
  const meshes = outputs.filter((o) => o.kind === 'mesh').length;

  return (
    <div
      className={`cv-node gn-node tripo-node${selected ? ' selected' : ''}`}
      style={{ borderColor: selected ? '#fff' : stateColor ?? ACCENT, borderStyle: status?.state === 'running' ? 'dashed' : 'solid' }}
    >
      <div className="gn-head">
        <span className="gn-kind" style={{ color: ACCENT }}>Tripo</span>
        <span className="gn-title">{d.label || 'Image → 3D'}</span>
      </div>
      <div className="gn-sockets" style={{ minHeight: 40 }}>
        <div className="gn-col">
          <div className="gn-socket gn-in" title="image (image)">
            <Handle id="image" type="target" position={Position.Left} className="gn-handle" style={{ background: SOCKET_COLOR.image }} />
            image
          </div>
        </div>
        <div className="gn-col gn-col-out">
          <div className="gn-socket gn-out" title="model (3D mesh)">
            model
            <Handle id="model" type="source" position={Position.Right} className="gn-handle" style={{ background: SOCKET_COLOR.mesh }} />
          </div>
          <div className="gn-socket gn-out" title="preview (Tripo's rendered image)">
            preview
            <Handle id="preview" type="source" position={Position.Right} className="gn-handle" style={{ background: SOCKET_COLOR.image }} />
          </div>
        </div>
      </div>
      <div className="gn-foot">
        {tripoSummary(d)}
        {meshes ? ` · ${meshes} model${meshes === 1 ? '' : 's'}` : ''}
      </div>
      {status && <div className="cv-node-status gn-status">{status.text}</div>}
      {preview && (
        <div className="st-gen-results">
          <img src={thumbUrl(preview, 512)} alt="Tripo preview" draggable={false} />
        </div>
      )}
    </div>
  );
}
