import { thumbUrl } from '../assetsApi';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useCanvasStore } from '../store';
import { SOCKET_COLOR, type AgentNodeData, type ComfyNodeData, type Socket } from '../generic';

const BORDER: Record<string, string> = { running: '#ff9800', done: '#3ecf8e', error: '#f2555a' };

/**
 * ComfyUI and Agent nodes: one component, sockets drawn from the node's own
 * data (they can have any number of named, typed inputs and outputs).
 */
export function GenericNode({ id, type, data, selected }: NodeProps) {
  const d = data as unknown as ComfyNodeData & AgentNodeData;
  const status = useCanvasStore((s) => s.genStatus[id]);
  const inputs: Socket[] = d.inputs ?? [];
  const outputs: Socket[] = d.outputs ?? [];
  const rows = Math.max(inputs.length, outputs.length, 1);
  const isAgent = type === 'agent';
  const accent = isAgent ? '#f472b6' : '#4a9eff';
  const stateColor = status ? BORDER[status.state] : undefined;
  const classes = !isAgent ? [...new Set(Object.values(d.workflow ?? {}).map((n) => n.class_type))] : [];

  return (
    <div
      className={`cv-node gn-node${selected ? ' selected' : ''}`}
      style={{ borderColor: selected ? '#fff' : stateColor ?? accent, borderStyle: status?.state === 'running' ? 'dashed' : 'solid' }}
    >
      <div className="gn-head">
        <span className="gn-kind" style={{ color: accent }}>{isAgent ? 'Agent' : 'ComfyUI'}</span>
        <span className="gn-title">{d.label || (isAgent ? 'Agent' : 'ComfyUI node')}</span>
      </div>
      <div className="gn-sockets" style={{ minHeight: rows * 20 }}>
        <div className="gn-col">
          {inputs.map((s) => (
            <div key={s.name} className="gn-socket gn-in" title={`${s.name} (${s.type})${s.optional ? ' — optional' : ''}`}>
              <Handle id={s.name} type="target" position={Position.Left} className="gn-handle" style={{ background: SOCKET_COLOR[s.type] }} />
              {s.label || s.name}
              {s.optional ? <span className="gn-opt">?</span> : null}
            </div>
          ))}
        </div>
        <div className="gn-col gn-col-out">
          {outputs.map((s) => (
            <div key={s.name} className="gn-socket gn-out" title={`${s.name} (${s.type})`}>
              {s.label || s.name}
              <Handle id={s.name} type="source" position={Position.Right} className="gn-handle" style={{ background: SOCKET_COLOR[s.type] }} />
            </div>
          ))}
        </div>
      </div>
      <div className="gn-foot">
        {isAgent ? (
          <>
            {d.tools?.length ? d.tools.join(', ') : 'no tools'} · ≤{d.limits?.maxRevisions} rev · {Math.round((d.limits?.timeLimitSec ?? 0) / 60)} min
          </>
        ) : classes.length ? (
          <>{classes.length} workflow nodes{d.count > 1 ? ` · ×${d.count}` : ''}</>
        ) : (
          <>paste a workflow in Properties</>
        )}
      </div>
      {isAgent && d.prompt ? <div className="st-node-snippet">{d.prompt}</div> : null}
      {status && <div className="cv-node-status gn-status">{status.text}</div>}
      {status?.results && status.results.length > 0 && (
        <div className="st-gen-results">
          {status.results.slice(0, 4).map((r) => (
            <img key={r.id} src={thumbUrl(r.url, 256)} alt="" draggable={false} />
          ))}
          {status.results.length > 4 && <span>+{status.results.length - 4}</span>}
        </div>
      )}
    </div>
  );
}
