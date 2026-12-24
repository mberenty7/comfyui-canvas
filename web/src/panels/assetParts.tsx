// Asset UI pieces shared by the tracker's detail panel and the editor's asset dock.

import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { ASSET_STATUSES, STATUS_LABEL, assetsApi, thumbUrl, type Asset, type AssetStatus, type Category, type Output, type RunRecord } from '../assetsApi';

export function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function Thumb({ src, name, kind, size = 44, className = '' }: { src: string | null; name: string; kind?: string; size?: number | string; className?: string }) {
  const style = { width: size, height: size };
  if (src) return <img className={`st-thumb ${className}`} src={thumbUrl(src, typeof size === 'number' && size <= 64 ? 128 : 256)} alt="" style={style} loading="lazy" draggable={false} />;
  const hue = [...(kind || name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return (
    <div className={`st-thumb st-thumb-empty ${className}`} style={{ ...style, background: `hsl(${hue} 30% 20%)`, color: `hsl(${hue} 60% 75%)` }}>
      {(name.trim()[0] || '?').toUpperCase()}
    </div>
  );
}

export function StatusPill({ status }: { status: AssetStatus }) {
  return <span className={`st-status st-status-${status}`}>{STATUS_LABEL[status]}</span>;
}

/** Inline status dropdown that looks like a pill (tables). */
export function StatusSelect({ value, onChange }: { value: AssetStatus; onChange: (s: AssetStatus) => void }) {
  return (
    <label className={`st-status st-status-${value} st-status-select`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {STATUS_LABEL[value]}
      <Icon name="chevronDown" size={11} />
      <select value={value} onChange={(e) => onChange(e.target.value as AssetStatus)}>
        {ASSET_STATUSES.map((s) => (
          <option key={s} value={s}>
            {STATUS_LABEL[s]}
          </option>
        ))}
      </select>
    </label>
  );
}

export function StatusPicker({ value, onChange }: { value: AssetStatus; onChange: (s: AssetStatus) => void }) {
  return (
    <div className="st-status-picker">
      {ASSET_STATUSES.map((s) => (
        <button key={s} className={`st-status-opt st-status-${s}${value === s ? ' active' : ''}`} onClick={() => value !== s && onChange(s)}>
          {STATUS_LABEL[s]}
        </button>
      ))}
    </div>
  );
}

export function TagEditor({ tags, onChange }: { tags: string[]; onChange: (t: string[]) => void }) {
  const [draft, setDraft] = useState('');
  return (
    <div className="st-tags">
      {tags.map((t) => (
        <span key={t} className="st-tag">
          #{t}
          <button onClick={() => onChange(tags.filter((x) => x !== t))} title="Remove tag">
            <Icon name="x" size={10} />
          </button>
        </span>
      ))}
      <input
        className="st-tag-input"
        placeholder={tags.length ? '+ tag' : 'Add tags…'}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ',') && draft.trim()) {
            e.preventDefault();
            onChange([...new Set([...tags, draft.trim().replace(/^#/, '')])]);
            setDraft('');
          } else if (e.key === 'Backspace' && !draft && tags.length) onChange(tags.slice(0, -1));
        }}
      />
    </div>
  );
}

type RunLike = Omit<RunRecord, 'nodes'> & { nodes?: RunRecord['nodes'] };

export function RunRow({ run, onCancel }: { run: RunLike; onCancel?: () => void }) {
  const active = run.status === 'running' || run.status === 'queued';
  const nodes = Object.values(run.nodes ?? {});
  const progress = nodes.find((n) => n.progress)?.progress;
  const cached = nodes.filter((n) => n.status === 'cached').length;
  return (
    <div className={`st-run st-run-${run.status}`}>
      <span className="st-run-dot" />
      <div className="st-grow">
        <div className="st-run-title">
          {active
            ? `Running${progress ? ` ${progress}` : '…'}`
            : run.status === 'succeeded'
              ? `${run.outputs.length} output${run.outputs.length === 1 ? '' : 's'}`
              : run.status[0].toUpperCase() + run.status.slice(1)}
          {cached > 0 && !active && <span className="st-chip">{cached} cached</span>}
        </div>
        <div className="st-run-meta">
          {timeAgo(run.startedAt)} · {run.graphId} v{run.graphVersion}
          {run.error ? ` · ${run.error.message}` : ''}
        </div>
      </div>
      {active && onCancel && (
        <button className="st-icon-btn" title="Cancel run" onClick={onCancel}>
          <Icon name="stop" />
        </button>
      )}
    </div>
  );
}

export function OutputGrid({ outputs, onApprove, onOpen, onPlace }: { outputs: Output[]; onApprove: (o: Output) => void; onOpen: (o: Output) => void; onPlace?: (o: Output) => void }) {
  return (
    <div className="st-outputs">
      {outputs.map((o) => (
        <div key={o.id} className={`st-output${o.approved ? ' approved' : ''}`}>
          {o.kind === 'image' ? <img src={thumbUrl(o.url, 256)} alt="" loading="lazy" onClick={() => onOpen(o)} /> : <div className="st-output-mesh" onClick={() => onOpen(o)}>3D</div>}
          <button className="st-output-star" title={o.approved ? 'Approved — click to unapprove' : 'Approve'} onClick={() => onApprove(o)}>
            <Icon name="star" size={14} fill={o.approved} />
          </button>
          <div className="st-output-bar">
            <span>{o.provenance.seed !== undefined ? `seed ${o.provenance.seed}` : o.file}</span>
            {onPlace && (
              <button title="Add to canvas" onClick={() => onPlace(o)}>
                <Icon name="canvas" size={13} />
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

export function OutputLightbox({ o, onClose, onReview, onPlace }: { o: Output; onClose: () => void; onReview: (o: Output, patch: { approved?: boolean; note?: string }) => void; onPlace?: () => void }) {
  const [note, setNote] = useState(o.note ?? '');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const p = o.provenance;
  const rows: [string, string][] = [];
  if (p.template) rows.push(['Template', p.template]);
  if (p.seed !== undefined) rows.push(['Seed', String(p.seed)]);
  if (p.prompt?.positive) rows.push(['Prompt', p.prompt.positive]);
  if (p.prompt?.negative) rows.push(['Negative', p.prompt.negative]);
  for (const [k, v] of Object.entries(p.params ?? {})) if (k !== 'seed') rows.push([k, String(v)]);
  rows.push(['Run', `${p.runId} · graph ${p.graphId} v${p.graphVersion}`]);
  return (
    <div className="cv-modal-overlay" onClick={onClose}>
      <div className="st-lightbox" onClick={(e) => e.stopPropagation()}>
        <div className="st-lightbox-img">{o.kind === 'image' ? <img src={o.url} alt="" /> : <div className="st-output-mesh">3D mesh — {o.file}</div>}</div>
        <div className="st-lightbox-side">
          <div className="st-row st-between">
            <h4>{o.file}</h4>
            <button className="st-icon-btn" onClick={onClose}>
              <Icon name="x" />
            </button>
          </div>
          <div className="st-row">
            <button className={`st-btn${o.approved ? ' st-btn-good' : ''}`} onClick={() => onReview(o, { approved: !o.approved })}>
              <Icon name="star" fill={o.approved} /> {o.approved ? 'Approved' : 'Approve'}
            </button>
            {onPlace && (
              <button className="st-btn st-btn-ghost" onClick={onPlace}>
                <Icon name="canvas" /> Add to canvas
              </button>
            )}
            <a className="st-icon-btn" href={o.url} target="_blank" rel="noreferrer" title="Open full size">
              <Icon name="external" />
            </a>
          </div>
          <label className="st-label">Note</label>
          <textarea className="st-input st-textarea" placeholder="What works, what doesn't…" value={note} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== (o.note ?? '') && onReview(o, { note })} />
          <label className="st-label">How it was made</label>
          <dl className="st-prov">
            {rows.map(([k, v]) => (
              <span key={k} style={{ display: 'contents' }}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </span>
            ))}
          </dl>
        </div>
      </div>
    </div>
  );
}

export type AssetPatch = Partial<Pick<Asset, 'name' | 'kind' | 'status' | 'tags' | 'description'>>;

/**
 * Everything about one asset: tracker fields, graphs, runs and outputs.
 * Used in the tracker's detail panel and in the editor's asset dock.
 */
export function AssetDetails({
  asset,
  categories,
  runs,
  activeGraphId,
  onUpdate,
  onReview,
  onOpenGraph,
  onAddGraph,
  onRun,
  onCancelRun,
  onPlace,
}: {
  asset: Asset;
  categories: Category[];
  runs: RunLike[];
  activeGraphId?: string;
  onUpdate: (patch: AssetPatch) => void;
  onReview: (o: Output, patch: { approved?: boolean; note?: string }) => void;
  onOpenGraph: (gid: string) => void;
  onAddGraph: (name: string) => void;
  onRun?: () => void;
  onCancelRun?: (runId: string) => void;
  onPlace?: (o: Output) => void;
}) {
  const [name, setName] = useState(asset.name);
  const [desc, setDesc] = useState(asset.description);
  const [onlyApproved, setOnlyApproved] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [newGraph, setNewGraph] = useState<string | null>(null);
  useEffect(() => {
    setName(asset.name);
    setDesc(asset.description);
  }, [asset.id, asset.name, asset.description]);

  const outputs = [...asset.outputs].reverse().filter((o) => !onlyApproved || o.approved);
  const approvedCount = asset.outputs.filter((o) => o.approved).length;
  const lbOutput = asset.outputs.find((o) => o.id === lightbox);
  const known = categories.some((c) => c.id === asset.kind);

  return (
    <div className="st-asset-details">
      <input
        className="st-title-input"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() && name !== asset.name && onUpdate({ name: name.trim() })}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <div className="st-field-grid">
        <label className="st-label">Type</label>
        <select className="st-select" value={asset.kind} onChange={(e) => onUpdate({ kind: e.target.value })}>
          {!known && <option value={asset.kind}>{asset.kind || 'Uncategorized'}</option>}
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>

      <label className="st-label">Status</label>
      <StatusPicker value={asset.status} onChange={(status) => onUpdate({ status })} />

      <label className="st-label">Tags</label>
      <TagEditor tags={asset.tags} onChange={(tags) => onUpdate({ tags })} />

      <label className="st-label">Brief</label>
      <textarea
        className="st-input st-textarea"
        placeholder="What this asset is for — size, style, constraints. Agents read this too."
        value={desc}
        onChange={(e) => setDesc(e.target.value)}
        onBlur={() => desc !== asset.description && onUpdate({ description: desc })}
      />

      <label className="st-label">Graphs</label>
      <div className="st-graph-list">
        {Object.values(asset.graphs).map((g) => (
          <button
            key={g.id}
            className={`st-graph-chip${g.id === activeGraphId ? ' active' : ''}`}
            onClick={() => g.id !== activeGraphId && onOpenGraph(g.id)}
            title={g.id === activeGraphId ? 'Open now' : 'Open in the graph editor'}
          >
            <Icon name="graph" size={13} /> {g.name}
            <span className="st-graph-count">{g.nodes.length}</span>
          </button>
        ))}
        {newGraph !== null ? (
          <form
            className="st-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (newGraph.trim()) onAddGraph(newGraph.trim());
              setNewGraph(null);
            }}
          >
            <input autoFocus className="st-input" placeholder="Graph name" value={newGraph} onChange={(e) => setNewGraph(e.target.value)} onBlur={() => !newGraph && setNewGraph(null)} />
          </form>
        ) : (
          <button className="st-graph-chip st-graph-add" onClick={() => setNewGraph('')}>
            <Icon name="plus" size={13} /> Graph
          </button>
        )}
      </div>

      <div className="st-row st-between st-section-head">
        <label className="st-label">Runs</label>
        {onRun && (
          <button className="st-btn st-btn-ghost st-btn-sm" onClick={onRun}>
            <Icon name="play" size={12} fill /> Run graph
          </button>
        )}
      </div>
      {runs.length === 0 ? (
        <div className="st-hint">No runs yet.</div>
      ) : (
        <div className="st-runs">
          {runs.slice(0, 5).map((r) => (
            <RunRow key={r.id} run={r} onCancel={onCancelRun ? () => onCancelRun(r.id) : undefined} />
          ))}
        </div>
      )}

      <div className="st-row st-between st-section-head">
        <label className="st-label">
          Outputs <span className="st-dim">{asset.outputs.length}</span>
        </label>
        <div className="st-seg">
          <button className={!onlyApproved ? 'active' : ''} onClick={() => setOnlyApproved(false)}>
            All
          </button>
          <button className={onlyApproved ? 'active' : ''} onClick={() => setOnlyApproved(true)}>
            <Icon name="star" size={11} fill /> {approvedCount}
          </button>
        </div>
      </div>
      {outputs.length === 0 ? (
        <div className="st-hint">{onlyApproved ? 'Nothing approved yet — star the outputs you like.' : 'Nothing generated yet.'}</div>
      ) : (
        <OutputGrid outputs={outputs} onApprove={(o) => onReview(o, { approved: !o.approved })} onOpen={(o) => setLightbox(o.id)} onPlace={onPlace} />
      )}
      {lbOutput && <OutputLightbox o={lbOutput} onClose={() => setLightbox(null)} onReview={onReview} onPlace={onPlace ? () => onPlace(lbOutput) : undefined} />}
    </div>
  );
}

/** Cancel helper for run rows. */
export const cancelRun = (pid: string, aid: string, rid: string) => assetsApi.cancelRun(pid, aid, rid);
