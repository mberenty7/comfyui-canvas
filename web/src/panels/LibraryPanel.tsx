import { useCallback, useEffect, useMemo, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { useUI } from '../ui';
import { useCanvasStore } from '../store';
import { Icon } from '../icons';
import { imageDimensions } from '../nodeActions';
import {
  ASSET_STATUSES,
  STATUS_LABEL,
  assetsApi,
  type AssetStatus,
  type Output,
  type Project,
  type ProjectSummary,
  type RunRecord,
} from '../assetsApi';
import {
  useDoc,
  openAsset,
  openScratch,
  importCanvasAsAsset,
  scratchFile,
  notify,
  updateAssetMeta,
  reviewOutput,
  runOnServer,
} from '../sync';
import type { CanvasFileV2 } from '../types';

const KINDS = ['texture', 'sprite', 'icon', 'prop', 'character', 'environment', 'ui', 'concept', 'model'];
const PROJECT_KEY = 'cv-project';

function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function Thumb({ src, name, kind, size = 44 }: { src: string | null; name: string; kind?: string; size?: number }) {
  if (src) return <img className="st-thumb" src={src} alt="" style={{ width: size, height: size }} loading="lazy" />;
  const hue = [...(kind || name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return (
    <div className="st-thumb st-thumb-empty" style={{ width: size, height: size, background: `hsl(${hue} 30% 22%)`, color: `hsl(${hue} 60% 75%)` }}>
      {(name.trim()[0] || '?').toUpperCase()}
    </div>
  );
}

// ── Library tab ───────────────────────────────

function LibraryTab() {
  const doc = useDoc((s) => s.doc);
  const nonce = useDoc((s) => s.libraryNonce);
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [projectId, setProjectId] = useState<string | null>(() => doc?.projectId ?? localStorage.getItem(PROJECT_KEY));
  const [project, setProject] = useState<Project | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<AssetStatus | 'all'>('all');
  const [newProject, setNewProject] = useState<string | null>(null);
  const [newAsset, setNewAsset] = useState<{ name: string; kind: string } | null>(null);
  const [scratchName, setScratchName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadProjects = useCallback(async () => {
    try {
      const list = await assetsApi.listProjects();
      setProjects(list);
      setProjectId((cur) => (cur && list.some((p) => p.id === cur) ? cur : list[0]?.id ?? null));
    } catch (e) {
      notify(`Couldn't load projects: ${(e as Error).message}`, 'error');
      setProjects([]);
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects, nonce]);

  useEffect(() => {
    if (doc?.projectId) setProjectId(doc.projectId);
  }, [doc?.projectId]);

  useEffect(() => {
    if (!projectId) {
      setProject(null);
      return;
    }
    localStorage.setItem(PROJECT_KEY, projectId);
    assetsApi.getProject(projectId).then(setProject, () => setProject(null));
  }, [projectId, nonce]);

  const assets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (project?.assets ?? []).filter(
      (a) => (status === 'all' || a.status === status) && (!q || a.name.toLowerCase().includes(q) || a.kind.toLowerCase().includes(q) || a.tags.some((t) => t.toLowerCase().includes(q))),
    );
  }, [project, query, status]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: project?.assets.length ?? 0 };
    for (const a of project?.assets ?? []) c[a.status] = (c[a.status] ?? 0) + 1;
    return c;
  }, [project]);

  async function createProject(name: string) {
    if (!name.trim()) return;
    const p = await assetsApi.createProject(name.trim());
    setNewProject(null);
    await loadProjects();
    setProjectId(p.id);
  }

  async function createAsset() {
    if (!newAsset?.name.trim() || !projectId) return;
    setBusy(true);
    try {
      const a = await assetsApi.createAsset(projectId, { name: newAsset.name.trim(), kind: newAsset.kind });
      setNewAsset(null);
      await openAsset({ projectId, assetId: a.id });
      useUI.getState().setLibraryTab('asset');
    } finally {
      setBusy(false);
    }
  }

  async function importScratch() {
    const file = scratchFile();
    if (!projectId || !file || !scratchName?.trim()) return;
    setBusy(true);
    try {
      const a = await importCanvasAsAsset(projectId, scratchName.trim(), file);
      setScratchName(null);
      notify(`Saved Scratch as “${a.name}”`, 'success');
      await openAsset({ projectId, assetId: a.id });
    } catch (e) {
      notify(`Import failed: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  function importFiles() {
    if (!projectId) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.multiple = true;
    input.onchange = async () => {
      const files = [...(input.files ?? [])];
      setBusy(true);
      let ok = 0;
      for (const f of files) {
        try {
          const data = JSON.parse(await f.text()) as CanvasFileV2;
          await importCanvasAsAsset(projectId, f.name.replace(/\.json$/i, '').replace(/[-_]+/g, ' '), data);
          ok++;
        } catch (e) {
          notify(`${f.name}: ${(e as Error).message}`, 'error');
        }
      }
      setBusy(false);
      if (ok) notify(`Imported ${ok} canvas${ok === 1 ? '' : 'es'} as assets`, 'success');
    };
    input.click();
  }

  if (projects && projects.length === 0 && newProject === null) {
    return (
      <div className="st-empty">
        <Icon name="library" size={28} />
        <h4>No projects yet</h4>
        <p>A project holds assets — textures, props, characters — and each asset keeps the graphs that make it.</p>
        <button className="st-btn st-btn-primary" onClick={() => setNewProject('')}>
          <Icon name="plus" /> New project
        </button>
        <ScratchSection doc={!!doc} onImport={() => undefined} disabled />
      </div>
    );
  }

  return (
    <>
      <div className="st-dock-section">
        {newProject !== null ? (
          <form
            className="st-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void createProject(newProject);
            }}
          >
            <input autoFocus className="st-input" placeholder="Project name" value={newProject} onChange={(e) => setNewProject(e.target.value)} />
            <button className="st-btn st-btn-primary" type="submit">Create</button>
            <button className="st-icon-btn" type="button" onClick={() => setNewProject(null)}>
              <Icon name="x" />
            </button>
          </form>
        ) : (
          <div className="st-row">
            <select className="st-select st-grow" value={projectId ?? ''} onChange={(e) => setProjectId(e.target.value)}>
              {(projects ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.assetCount})
                </option>
              ))}
            </select>
            <button className="st-icon-btn" title="New project" onClick={() => setNewProject('')}>
              <Icon name="plus" />
            </button>
          </div>
        )}
        <div className="st-search">
          <Icon name="search" size={14} />
          <input placeholder="Search assets, kinds, tags" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="st-filters">
          {(['all', ...ASSET_STATUSES] as const).map((s) => (
            <button key={s} className={`st-filter${status === s ? ' active' : ''}${s !== 'all' ? ` st-filter-${s}` : ''}`} onClick={() => setStatus(s)}>
              {s === 'all' ? 'All' : STATUS_LABEL[s]}
              <span className="st-filter-count">{counts[s] ?? 0}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="st-dock-body">
        {newAsset ? (
          <form
            className="st-card st-new-asset"
            onSubmit={(e) => {
              e.preventDefault();
              void createAsset();
            }}
          >
            <input autoFocus className="st-input" placeholder="Asset name, e.g. Hero sword" value={newAsset.name} onChange={(e) => setNewAsset({ ...newAsset, name: e.target.value })} />
            <div className="st-row">
              <input className="st-input st-grow" list="st-kinds" placeholder="Kind" value={newAsset.kind} onChange={(e) => setNewAsset({ ...newAsset, kind: e.target.value })} />
              <button className="st-btn st-btn-primary" type="submit" disabled={busy || !newAsset.name.trim()}>
                Create
              </button>
              <button className="st-icon-btn" type="button" onClick={() => setNewAsset(null)}>
                <Icon name="x" />
              </button>
            </div>
          </form>
        ) : (
          <button className="st-add-row" disabled={!projectId} onClick={() => setNewAsset({ name: '', kind: '' })}>
            <Icon name="plus" /> New asset
          </button>
        )}

        {project && assets.length === 0 && <div className="st-hint">{project.assets.length ? 'No assets match.' : 'No assets in this project yet.'}</div>}
        <div className="st-asset-list">
          {assets.map((a) => {
            const active = doc?.assetId === a.id;
            return (
              <button
                key={a.id}
                className={`st-asset${active ? ' active' : ''}`}
                onClick={() => (active ? useUI.getState().setLibraryTab('asset') : openAsset({ projectId: projectId!, assetId: a.id }).catch((e) => notify((e as Error).message, 'error')))}
              >
                <Thumb src={a.thumb} name={a.name} kind={a.kind} />
                <div className="st-asset-main">
                  <div className="st-asset-name">{a.name}</div>
                  <div className="st-asset-meta">
                    {a.kind || 'asset'} · {a.outputCount} output{a.outputCount === 1 ? '' : 's'} · {timeAgo(a.updatedAt)}
                  </div>
                </div>
                <span className={`st-status st-status-${a.status}`}>{STATUS_LABEL[a.status]}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="st-dock-footer">
        {scratchName !== null ? (
          <form
            className="st-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void importScratch();
            }}
          >
            <input autoFocus className="st-input" placeholder="Name for the new asset" value={scratchName} onChange={(e) => setScratchName(e.target.value)} />
            <button className="st-btn st-btn-primary" type="submit" disabled={busy || !scratchName.trim() || !projectId}>
              Save
            </button>
            <button className="st-icon-btn" type="button" onClick={() => setScratchName(null)}>
              <Icon name="x" />
            </button>
          </form>
        ) : (
          <ScratchSection doc={!!doc} onImport={() => setScratchName('')} onImportFiles={importFiles} disabled={!projectId || busy} />
        )}
      </div>
      <datalist id="st-kinds">
        {KINDS.map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
    </>
  );
}

function ScratchSection({ doc, onImport, onImportFiles, disabled }: { doc: boolean; onImport: () => void; onImportFiles?: () => void; disabled?: boolean }) {
  return (
    <div className="st-scratch">
      <button className={`st-scratch-open${!doc ? ' active' : ''}`} onClick={() => void openScratch()} title="Your local canvas (saved in this browser)">
        <Icon name="canvas" /> Scratch canvas {!doc && <span className="st-chip">open</span>}
      </button>
      <div className="st-row">
        <button className="st-btn st-btn-ghost st-grow" onClick={onImport} disabled={disabled} title="Copy the Scratch canvas into a new asset in this project">
          <Icon name="upload" /> Scratch → asset
        </button>
        {onImportFiles && (
          <button className="st-btn st-btn-ghost st-grow" onClick={onImportFiles} disabled={disabled} title="Each canvas .json file becomes an asset">
            <Icon name="file" /> Import files
          </button>
        )}
      </div>
    </div>
  );
}

// ── Asset tab ─────────────────────────────────

function TagEditor({ tags, onChange }: { tags: string[]; onChange: (t: string[]) => void }) {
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

function RunRow({ run }: { run: RunRecord }) {
  const doc = useDoc((s) => s.doc);
  const active = run.status === 'running' || run.status === 'queued';
  const progress = Object.values(run.nodes).find((n) => n.progress)?.progress;
  const cached = Object.values(run.nodes).filter((n) => n.status === 'cached').length;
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
          {timeAgo(run.startedAt)} · graph v{run.graphVersion}
          {run.error ? ` · ${run.error.message}` : ''}
        </div>
      </div>
      {active && doc && (
        <button className="st-icon-btn" title="Cancel run" onClick={() => assetsApi.cancelRun(doc.projectId, doc.assetId, run.id)}>
          <Icon name="stop" />
        </button>
      )}
    </div>
  );
}

async function placeOutput(o: Output, fallback: { x: number; y: number }) {
  const cs = useCanvasStore.getState();
  const gen = cs.nodes.find((n) => n.id === o.provenance.nodeId);
  const siblings = gen ? cs.edges.filter((e) => e.source === gen.id && !e.targetHandle).length : 0;
  const pos = gen ? { x: gen.position.x + 240, y: gen.position.y + siblings * 230 } : fallback;
  const { width, height } = await imageDimensions(o.url);
  const id = cs.addNode('image', { label: o.provenance.seed !== undefined ? `seed: ${o.provenance.seed}` : o.file, imageUrl: o.url, filename: o.file, comfyName: '', width, height, format: 'PNG' }, pos);
  if (gen) cs.addResultEdge(gen.id, id);
  notify('Added to the canvas', 'success');
}

function OutputLightbox({ o, onClose, onPlace }: { o: Output; onClose: () => void; onPlace: () => void }) {
  const [note, setNote] = useState(o.note ?? '');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const p = o.provenance;
  return (
    <div className="cv-modal-overlay" onClick={onClose}>
      <div className="st-lightbox" onClick={(e) => e.stopPropagation()}>
        <div className="st-lightbox-img">
          <img src={o.url} alt="" />
        </div>
        <div className="st-lightbox-side">
          <div className="st-row st-between">
            <h4>{o.file}</h4>
            <button className="st-icon-btn" onClick={onClose}>
              <Icon name="x" />
            </button>
          </div>
          <div className="st-row">
            <button className={`st-btn${o.approved ? ' st-btn-good' : ''}`} onClick={() => reviewOutput(o, { approved: !o.approved })}>
              <Icon name="star" fill={o.approved} /> {o.approved ? 'Approved' : 'Approve'}
            </button>
            <button className="st-btn st-btn-ghost" onClick={onPlace}>
              <Icon name="canvas" /> Add to canvas
            </button>
            <a className="st-icon-btn" href={o.url} target="_blank" rel="noreferrer" title="Open full size">
              <Icon name="external" />
            </a>
          </div>
          <label className="st-label">Note</label>
          <textarea className="st-input st-textarea" placeholder="What works, what doesn't…" value={note} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== (o.note ?? '') && reviewOutput(o, { note })} />
          <label className="st-label">How it was made</label>
          <dl className="st-prov">
            {p.template && (
              <>
                <dt>Template</dt>
                <dd>{p.template}</dd>
              </>
            )}
            {p.seed !== undefined && (
              <>
                <dt>Seed</dt>
                <dd>{p.seed}</dd>
              </>
            )}
            {p.prompt?.positive && (
              <>
                <dt>Prompt</dt>
                <dd>{p.prompt.positive}</dd>
              </>
            )}
            {p.prompt?.negative && (
              <>
                <dt>Negative</dt>
                <dd>{p.prompt.negative}</dd>
              </>
            )}
            {Object.entries(p.params ?? {})
              .filter(([k]) => k !== 'seed')
              .map(([k, v]) => (
                <span key={k} style={{ display: 'contents' }}>
                  <dt>{k}</dt>
                  <dd>{String(v)}</dd>
                </span>
              ))}
            <dt>Run</dt>
            <dd>
              {p.runId} · graph {p.graphId} v{p.graphVersion}
            </dd>
          </dl>
        </div>
      </div>
    </div>
  );
}

function AssetTab() {
  const rf = useReactFlow();
  const doc = useDoc((s) => s.doc)!;
  const asset = useDoc((s) => s.asset);
  const runs = useDoc((s) => s.runs);
  const [name, setName] = useState(asset?.name ?? '');
  const [desc, setDesc] = useState(asset?.description ?? '');
  const [onlyApproved, setOnlyApproved] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [newGraph, setNewGraph] = useState<string | null>(null);

  useEffect(() => {
    setName(asset?.name ?? '');
    setDesc(asset?.description ?? '');
  }, [asset?.id, asset?.name, asset?.description]);

  if (!asset) return <div className="st-hint">Loading…</div>;
  const outputs = [...asset.outputs].reverse().filter((o) => !onlyApproved || o.approved);
  const approvedCount = asset.outputs.filter((o) => o.approved).length;
  const center = () => rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
  const lbOutput = asset.outputs.find((o) => o.id === lightbox);

  async function addGraph(n: string) {
    if (!n.trim()) return;
    const g = await assetsApi.createGraph(doc.projectId, doc.assetId, n.trim());
    setNewGraph(null);
    await openAsset({ ...doc, graphId: g.id });
  }

  return (
    <div className="st-dock-body st-asset-tab">
      <input
        className="st-title-input"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() && name !== asset.name && updateAssetMeta({ name: name.trim() })}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      <div className="st-row">
        <input
          className="st-input st-grow"
          list="st-kinds-asset"
          placeholder="Kind"
          defaultValue={asset.kind}
          key={`kind-${asset.id}-${asset.kind}`}
          onBlur={(e) => e.target.value !== asset.kind && updateAssetMeta({ kind: e.target.value })}
        />
        <datalist id="st-kinds-asset">
          {KINDS.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
      </div>

      <label className="st-label">Status</label>
      <div className="st-status-picker">
        {ASSET_STATUSES.map((s) => (
          <button key={s} className={`st-status-opt st-status-${s}${asset.status === s ? ' active' : ''}`} onClick={() => asset.status !== s && updateAssetMeta({ status: s })}>
            {STATUS_LABEL[s]}
          </button>
        ))}
      </div>

      <label className="st-label">Tags</label>
      <TagEditor tags={asset.tags} onChange={(tags) => updateAssetMeta({ tags })} />

      <label className="st-label">Brief</label>
      <textarea
        className="st-input st-textarea"
        placeholder="What this asset is for — size, style, constraints. Agents read this too."
        value={desc}
        onChange={(e) => setDesc(e.target.value)}
        onBlur={() => desc !== asset.description && updateAssetMeta({ description: desc })}
      />

      <label className="st-label">Graphs</label>
      <div className="st-graph-list">
        {Object.values(asset.graphs).map((g) => (
          <button key={g.id} className={`st-graph-chip${g.id === doc.graphId ? ' active' : ''}`} onClick={() => g.id !== doc.graphId && openAsset({ ...doc, graphId: g.id })}>
            <Icon name="graph" size={13} /> {g.name}
            <span className="st-graph-count">{g.nodes.length}</span>
          </button>
        ))}
        {newGraph !== null ? (
          <form
            className="st-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void addGraph(newGraph);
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
        <button className="st-btn st-btn-ghost st-btn-sm" onClick={() => runOnServer()}>
          <Icon name="play" size={12} fill /> Run graph
        </button>
      </div>
      {runs.length === 0 ? (
        <div className="st-hint">No runs this session. Run the graph, or hit ▶ on a Generate node.</div>
      ) : (
        <div className="st-runs">
          {[...runs]
            .reverse()
            .slice(0, 5)
            .map((r) => (
              <RunRow key={r.id} run={r} />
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
        <div className="st-outputs">
          {outputs.map((o) => (
            <div key={o.id} className={`st-output${o.approved ? ' approved' : ''}`}>
              {o.kind === 'image' ? <img src={o.url} alt="" loading="lazy" onClick={() => setLightbox(o.id)} /> : <div className="st-output-mesh" onClick={() => setLightbox(o.id)}>3D</div>}
              <button className="st-output-star" title={o.approved ? 'Approved — click to unapprove' : 'Approve'} onClick={() => reviewOutput(o, { approved: !o.approved })}>
                <Icon name="star" size={14} fill={o.approved} />
              </button>
              <div className="st-output-bar">
                <span>{o.provenance.seed !== undefined ? `seed ${o.provenance.seed}` : o.file}</span>
                <button title="Add to canvas" onClick={() => placeOutput(o, center())}>
                  <Icon name="canvas" size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {lbOutput && <OutputLightbox o={lbOutput} onClose={() => setLightbox(null)} onPlace={() => placeOutput(lbOutput, center())} />}
    </div>
  );
}

export function LibraryPanel() {
  const tab = useUI((s) => s.libraryTab);
  const doc = useDoc((s) => s.doc);
  const showAsset = tab === 'asset' && !!doc;
  return (
    <aside className="st-dock">
      <div className="st-dock-tabs">
        <button className={!showAsset ? 'active' : ''} onClick={() => useUI.getState().setLibraryTab('library')}>
          Library
        </button>
        <button className={showAsset ? 'active' : ''} disabled={!doc} onClick={() => useUI.getState().setLibraryTab('asset')} title={doc ? '' : 'Open an asset first'}>
          Asset
        </button>
        <span className="st-grow" />
        <button className="st-icon-btn" onClick={() => useUI.getState().toggleLibrary()} title="Close">
          <Icon name="x" />
        </button>
      </div>
      {showAsset ? <AssetTab /> : <LibraryTab />}
    </aside>
  );
}
