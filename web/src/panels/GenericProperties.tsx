import { useEffect, useState } from 'react';
import { apiGet, apiPost } from '../api';
import { useDoc, runOnServer, notify } from '../sync';
import { SOCKET_TYPES, type AgentNodeData, type ComfyNodeData, type ComfySetting, type Socket, type SocketType } from '../generic';

type Change = (id: string, patch: Record<string, unknown>) => void;
const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/i;

function Section({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="prop-section">
      <label className="prop-section-label">{label}</label>
      {children}
      {hint && <div className="gp-hint">{hint}</div>}
    </div>
  );
}

/** Editable list of sockets (name + type). */
function SocketEditor({ sockets, types, onChange, side }: { sockets: Socket[]; types: SocketType[]; onChange: (s: Socket[]) => void; side: 'input' | 'output' }) {
  const [draft, setDraft] = useState(sockets);
  useEffect(() => setDraft(sockets), [sockets]);
  const commit = (next: Socket[]) => {
    setDraft(next);
    const names = next.map((s) => s.name);
    if (next.every((s) => NAME_RE.test(s.name)) && new Set(names).size === names.length) onChange(next);
  };
  return (
    <div className="gp-sockets">
      {draft.map((s, i) => (
        <div key={i} className="gp-socket-row">
          <input
            className={`prop-input${NAME_RE.test(s.name) ? '' : ' gp-bad'}`}
            value={s.name}
            title="letters, digits and _ — start with a letter"
            onChange={(e) => commit(draft.map((x, j) => (j === i ? { ...x, name: e.target.value.trim() } : x)))}
          />
          <select className="prop-input" value={s.type} onChange={(e) => commit(draft.map((x, j) => (j === i ? { ...x, type: e.target.value as SocketType } : x)))}>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          {side === 'input' && (
            <label className="gp-opt" title="optional input">
              <input type="checkbox" checked={!!s.optional} onChange={(e) => commit(draft.map((x, j) => (j === i ? { ...x, optional: e.target.checked } : x)))} />?
            </label>
          )}
          <button className="prop-btn gp-x" onClick={() => commit(draft.filter((_, j) => j !== i))} title="Remove">
            ✕
          </button>
        </div>
      ))}
      <button
        className="prop-btn"
        onClick={() => {
          let n = side === 'input' ? 'input' : 'output';
          let k = 1;
          while (draft.some((s) => s.name === n)) n = `${side}_${++k}`;
          commit([...draft, { name: n, type: types[0] }]);
        }}
      >
        + {side}
      </button>
    </div>
  );
}

function RunButton({ id }: { id: string }) {
  const mode = useDoc((s) => s.mode);
  if (mode !== 'asset') return <div className="gp-hint">Open this graph from an asset to run it on the server.</div>;
  return (
    <button className="generate-btn" onClick={() => runOnServer([id])}>
      ▶ Run this node
    </button>
  );
}

export function AgentProperties({ id, data, onChange }: { id: string; data: AgentNodeData; onChange: Change }) {
  const [tools, setTools] = useState<string[] | null>(null);
  useEffect(() => {
    apiGet<{ tools: string[] }>('/api/agent').then((a) => setTools(a.tools), () => setTools([]));
  }, []);
  const lim = data.limits ?? { maxRevisions: 5, timeLimitSec: 600 };
  return (
    <>
      <Section label="Label">
        <input className="prop-input" value={data.label ?? ''} onChange={(e) => onChange(id, { label: e.target.value })} />
      </Section>
      <Section label="Task" hint="What the agent should do with its inputs. It works headlessly in Claude Code, submits revisions, and finishes with the outputs below.">
        <textarea className="prop-textarea" rows={6} value={data.prompt ?? ''} placeholder="e.g. Model the object in the reference image as a low-poly game prop in Blender…" onChange={(e) => onChange(id, { prompt: e.target.value })} />
      </Section>
      <Section label="Tools" hint={tools && !tools.length ? 'No tool servers configured yet — add e.g. Blender MCP under agent.mcpServers in config (see AGENTS.md).' : undefined}>
        <div className="gp-tools">
          {(tools ?? []).map((t) => (
            <label key={t} className="gp-tool">
              <input
                type="checkbox"
                checked={data.tools?.includes(t) ?? false}
                onChange={(e) => onChange(id, { tools: e.target.checked ? [...new Set([...(data.tools ?? []), t])] : (data.tools ?? []).filter((x) => x !== t) })}
              />
              {t}
            </label>
          ))}
          {(data.tools ?? []).filter((t) => tools && !tools.includes(t)).map((t) => (
            <span key={t} className="gp-tool gp-bad" title="not configured">
              {t} (missing)
            </span>
          ))}
        </div>
      </Section>
      <Section label="Limits" hint="Enforced by Nodus: extra revisions are refused; at the time limit the agent is stopped and its best revision is used.">
        <div className="range-row" style={{ gap: 8 }}>
          <label className="gp-inline">
            revisions
            <input type="number" className="prop-input" min={1} max={50} value={lim.maxRevisions} onChange={(e) => onChange(id, { limits: { ...lim, maxRevisions: Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 1)) } })} />
          </label>
          <label className="gp-inline">
            minutes
            <input type="number" className="prop-input" min={1} max={120} value={Math.round(lim.timeLimitSec / 60)} onChange={(e) => onChange(id, { limits: { ...lim, timeLimitSec: Math.max(60, Math.min(7200, (parseInt(e.target.value, 10) || 1) * 60)) } })} />
          </label>
        </div>
      </Section>
      <Section label="Inputs">
        <SocketEditor sockets={data.inputs ?? []} types={SOCKET_TYPES} side="input" onChange={(inputs) => onChange(id, { inputs })} />
      </Section>
      <Section label="Outputs">
        <SocketEditor sockets={data.outputs ?? []} types={SOCKET_TYPES} side="output" onChange={(outputs) => onChange(id, { outputs })} />
      </Section>
      <Section label="Model (optional)">
        <input className="prop-input" placeholder="default — or sonnet / opus" value={data.model ?? ''} onChange={(e) => onChange(id, { model: e.target.value })} />
      </Section>
      <div className="prop-section">
        <RunButton id={id} />
      </div>
    </>
  );
}

function SettingField({ s, value, onChange }: { s: ComfySetting; value: unknown; onChange: (v: unknown) => void }) {
  const v = value ?? s.default;
  if (s.type === 'boolean') return <input type="checkbox" checked={!!v} onChange={(e) => onChange(e.target.checked)} />;
  if (s.type === 'select' && s.options?.length) {
    return (
      <select className="prop-input" value={String(v ?? '')} onChange={(e) => onChange(e.target.value)}>
        {s.options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    );
  }
  if (s.type === 'number' || s.type === 'integer' || s.type === 'seed') {
    return (
      <div className="range-row">
        <input
          type="number"
          className="prop-input"
          style={{ flex: 1 }}
          min={s.min}
          max={s.max}
          step={s.type === 'number' ? 'any' : 1}
          value={v === undefined || v === null ? '' : String(v)}
          onChange={(e) => onChange(e.target.value === '' ? undefined : s.type === 'number' ? parseFloat(e.target.value) : parseInt(e.target.value, 10))}
        />
        {s.type === 'seed' && (
          <button className="prop-btn" style={{ flex: 0, padding: '6px 10px' }} onClick={() => onChange(Math.floor(Math.random() * 999999))}>
            🎲
          </button>
        )}
      </div>
    );
  }
  return <input className="prop-input" value={String(v ?? '')} onChange={(e) => onChange(e.target.value)} />;
}

export function ComfyProperties({ id, data, onChange }: { id: string; data: ComfyNodeData; onChange: Change }) {
  const [paste, setPaste] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const classes = [...new Set(Object.values(data.workflow ?? {}).map((n) => n.class_type))];

  async function applyWorkflow() {
    try {
      const workflow = JSON.parse(paste || '');
      const r = await apiPost<{ data: ComfyNodeData; notes: string[] }>('/api/comfy/infer-node', { workflow, label: data.label });
      const { label: _l, ...rest } = r.data;
      onChange(id, rest as unknown as Record<string, unknown>);
      setNotes(r.notes);
      setPaste(null);
      notify('Workflow loaded — inputs, settings and outputs drafted', 'success');
    } catch (e) {
      notify(`Couldn't use that workflow: ${(e as Error).message}`, 'error');
    }
  }

  return (
    <>
      <Section label="Label">
        <input className="prop-input" value={data.label ?? ''} onChange={(e) => onChange(id, { label: e.target.value })} />
      </Section>
      <Section label="Workflow" hint={classes.length ? classes.join(' · ') : 'No workflow yet. In ComfyUI use "Save (API Format)" and paste the JSON here.'}>
        {paste === null ? (
          <button className="prop-btn" onClick={() => setPaste('')}>
            {classes.length ? 'Replace workflow…' : 'Paste workflow JSON…'}
          </button>
        ) : (
          <>
            <textarea className="prop-textarea" rows={6} placeholder='{"3": {"class_type": "KSampler", "inputs": {…}}, …}' value={paste} onChange={(e) => setPaste(e.target.value)} />
            <div className="range-row" style={{ gap: 6 }}>
              <button className="prop-btn" onClick={() => void applyWorkflow()} disabled={!paste.trim()}>
                Use workflow
              </button>
              <button className="prop-btn" onClick={() => setPaste(null)}>
                Cancel
              </button>
            </div>
          </>
        )}
        {notes.map((n) => (
          <div key={n} className="gp-hint">
            • {n}
          </div>
        ))}
      </Section>
      {(data.settings ?? []).map((s) => (
        <Section key={s.name} label={s.label || s.name}>
          <SettingField s={s} value={data.values?.[s.name]} onChange={(v) => onChange(id, { values: { ...(data.values ?? {}), [s.name]: v } })} />
        </Section>
      ))}
      <Section label="Variations">
        <div className="range-row" style={{ gap: 8 }}>
          <input type="number" className="prop-input" min={1} max={16} value={data.count ?? 1} onChange={(e) => onChange(id, { count: Math.max(1, Math.min(16, parseInt(e.target.value, 10) || 1)) })} />
          <select className="prop-input" value={data.seedMode ?? 'increment'} onChange={(e) => onChange(id, { seedMode: e.target.value })}>
            <option value="increment">seed, seed+1, …</option>
            <option value="random">random each</option>
            <option value="fixed">same seed</option>
          </select>
        </div>
      </Section>
      <Section label="Sockets" hint="Inputs write into workflow fields (bind); outputs collect what the workflow saves. Edit the bindings via the API or ask an agent.">
        <div className="gp-sig">
          in: {(data.inputs ?? []).map((i) => `${i.name}:${i.type}${i.optional ? '?' : ''}`).join(', ') || '—'}
          <br />
          out: {(data.outputs ?? []).map((o) => `${o.name}:${o.type}`).join(', ') || '—'}
        </div>
      </Section>
      <div className="prop-section">
        <RunButton id={id} />
      </div>
    </>
  );
}
