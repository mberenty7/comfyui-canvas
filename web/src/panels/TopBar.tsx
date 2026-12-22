import { useEffect, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { useCanvasStore } from '../store';
import { useLogStore } from '../logStore';
import { useUI } from '../ui';
import { AddNodeMenu } from './AddNodeMenu';
import { StatusDot } from './StatusDot';
import { Icon } from '../icons';
import { useDoc, runOnServer } from '../sync';
import { navigate } from '../route';
import { STATUS_LABEL } from '../assetsApi';
import type { CanvasFileV2 } from '../types';

function useClickAway(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, close]);
  return ref;
}

/** Save / Load / Import canvas files (the original toolbar actions). */
function FileMenu() {
  const rf = useReactFlow();
  const [open, setOpen] = useState(false);
  const ref = useClickAway(open, () => setOpen(false));

  function pick(onFile: (data: CanvasFileV2) => void) {
    setOpen(false);
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (file) onFile(JSON.parse(await file.text()) as CanvasFileV2);
    };
    input.click();
  }

  function exportFile() {
    setOpen(false);
    const selection = useCanvasStore.getState().serializeSelection();
    const data = selection ?? useCanvasStore.getState().serialize();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = selection ? 'canvas-selection.json' : 'canvas-project.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="st-menu" ref={ref}>
      <button className="st-btn st-btn-ghost" onClick={() => setOpen((o) => !o)} title="Canvas files">
        <Icon name="file" /> File <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div className="st-menu-pop">
          <div className="st-menu-item" onClick={exportFile}>
            <Icon name="download" /> Export canvas (or selection)…
          </div>
          <div className="st-menu-item" onClick={() => pick((d) => useCanvasStore.getState().deserialize(d))}>
            <Icon name="file" /> Open canvas file…
          </div>
          <div
            className="st-menu-item"
            onClick={() =>
              pick((d) => useCanvasStore.getState().importGraph(d, rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 })))
            }
          >
            <Icon name="upload" /> Merge canvas file into this graph…
          </div>
        </div>
      )}
    </div>
  );
}

function SaveState() {
  const doc = useDoc((s) => s.doc);
  const saveState = useDoc((s) => s.saveState);
  const saveError = useDoc((s) => s.saveError);
  const version = useDoc((s) => s.version);
  const live = useDoc((s) => s.live);
  if (!doc) {
    return (
      <span className="st-save" title="The Scratch canvas is saved in this browser only">
        <span className="st-dot st-dot-faint" /> Saved locally
      </span>
    );
  }
  const label = { saved: 'Saved', pending: 'Unsaved changes', saving: 'Saving…', error: 'Save failed' }[saveState];
  return (
    <span className={`st-save st-save-${saveState}`} title={saveError || `Graph version ${version}`}>
      <span className={`st-dot ${live ? 'st-dot-live' : 'st-dot-off'}`} title={live ? 'Live — agent edits appear as they happen' : 'Offline — reconnecting'} />
      {label}
      <span className="st-save-ver">v{version}</span>
    </span>
  );
}

function DocCrumbs() {
  const mode = useDoc((s) => s.mode);
  const doc = useDoc((s) => s.doc);
  const asset = useDoc((s) => s.asset);
  const projectName = useDoc((s) => s.projectName);
  const categories = useDoc((s) => s.categories);
  if (mode !== 'asset' || !doc || !asset) {
    return (
      <div className="st-crumbs">
        <button className="st-crumb st-crumb-dim" onClick={() => navigate({ name: 'home' })}>
          Projects
        </button>
        <Icon name="chevronRight" size={12} className="st-crumb-sep" />
        <span className="st-crumb st-crumb-static">Scratch canvas</span>
        <span className="st-chip">local</span>
      </div>
    );
  }
  const graphs = Object.values(asset.graphs);
  const cat = categories.find((c) => c.id === asset.kind);
  const toProject = (category: string) => navigate({ name: 'project', pid: doc.projectId, category, selected: doc.assetId });
  return (
    <div className="st-crumbs">
      <button className="st-crumb st-crumb-dim" onClick={() => toProject('all')}>
        {projectName}
      </button>
      <Icon name="chevronRight" size={12} className="st-crumb-sep" />
      <button className="st-crumb st-crumb-dim" onClick={() => toProject(cat ? cat.id : 'uncategorized')}>
        {cat?.name ?? 'Uncategorized'}
      </button>
      <Icon name="chevronRight" size={12} className="st-crumb-sep" />
      <button className="st-crumb" onClick={() => useUI.getState().openLibrary('asset')} title="Asset details and outputs">
        {asset.name}
      </button>
      <span className={`st-status st-status-${asset.status}`}>{STATUS_LABEL[asset.status]}</span>
      {graphs.length > 1 && (
        <div className="st-graph-tabs">
          {graphs.map((g) => (
            <button
              key={g.id}
              className={`st-graph-tab${g.id === doc.graphId ? ' active' : ''}`}
              onClick={() => g.id !== doc.graphId && navigate({ name: 'graph', pid: doc.projectId, aid: doc.assetId, gid: g.id })}
            >
              {g.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Back to the tracker page this asset lives on (with it selected). */
function BackButton() {
  const mode = useDoc((s) => s.mode);
  const doc = useDoc((s) => s.doc);
  const asset = useDoc((s) => s.asset);
  const categories = useDoc((s) => s.categories);
  function back() {
    if (mode === 'asset' && doc) {
      const category = asset && categories.some((c) => c.id === asset.kind) ? asset.kind : 'all';
      navigate({ name: 'project', pid: doc.projectId, category, selected: doc.assetId });
    } else navigate({ name: 'home' });
  }
  return (
    <button className="st-icon-btn st-back" onClick={back} title="Back to the asset list">
      <Icon name="chevronRight" size={18} className="st-flip" />
    </button>
  );
}

function RunButton() {
  const doc = useDoc((s) => s.doc);
  const running = useDoc((s) => s.runs.some((r) => r.status === 'running' || r.status === 'queued'));
  const hasGenerate = useCanvasStore((s) => s.nodes.some((n) => ['generate', 'comfy', 'agent', 'tripo', 'material'].includes(n.type ?? '')));
  if (!doc) {
    return (
      <button className="st-btn st-btn-primary" disabled title="Open or import an asset to run graphs on the server">
        <Icon name="play" fill size={14} /> Run
      </button>
    );
  }
  return (
    <button
      className="st-btn st-btn-primary"
      disabled={!hasGenerate}
      title={hasGenerate ? 'Run every Generate / ComfyUI / Agent / Tripo / Material node on the server (unchanged ones reuse cached results)' : 'Add a Generate, Tripo or Material node to run'}
      onClick={() => runOnServer()}
    >
      <Icon name="play" fill size={14} /> {running ? 'Running…' : 'Run'}
    </button>
  );
}

/** Three nodes tied by one looping wire — a knot (nodus). */
export function BrandMark() {
  return (
    <svg className="st-brand-mark" width="22" height="22" viewBox="0 0 24 24" aria-hidden>
      <defs>
        <linearGradient id="st-brand-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8b7bff" />
          <stop offset="0.55" stopColor="#4a9eff" />
          <stop offset="1" stopColor="#2dd4bf" />
        </linearGradient>
      </defs>
      <path d="M5 6.5C11 1.5 21 6 15.5 11.5S4 18.5 9 21.5 21 20 19 15" fill="none" stroke="url(#st-brand-g)" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="5" cy="6.5" r="2.6" fill="#8b7bff" />
      <circle cx="12.6" cy="13.9" r="2.6" fill="#4a9eff" />
      <circle cx="19" cy="15" r="2.6" fill="#2dd4bf" />
    </svg>
  );
}

function DockToggle() {
  const mode = useDoc((s) => s.mode);
  const open = useUI((s) => s.libraryOpen);
  if (mode !== 'asset') return null;
  return (
    <button className={`st-icon-btn${open ? ' active' : ''}`} onClick={() => useUI.getState().toggleLibrary()} title="Asset details, runs and outputs">
      <Icon name="library" size={17} />
    </button>
  );
}

export function TopBar() {
  const promptsOpen = useUI((s) => s.promptsOpen);
  const galleryOpen = useUI((s) => s.galleryOpen);
  const logOpen = useLogStore((s) => s.visible);
  return (
    <header className="st-topbar">
      <div className="st-topbar-left">
        <BackButton />
        <button className="st-brand st-brand-btn" onClick={() => navigate({ name: 'home' })} title="Nodus Operandi — all projects">
          <BrandMark />
        </button>
        <div className="st-divider" />
        <DocCrumbs />
        <SaveState />
      </div>
      <div className="st-topbar-right">
        <DockToggle />
        <AddNodeMenu />
        <FileMenu />
        <div className="st-divider" />
        <button className={`st-icon-btn${promptsOpen ? ' active' : ''}`} onClick={() => useUI.getState().togglePrompts()} title="Prompt library">
          <Icon name="prompt" />
        </button>
        <button className={`st-icon-btn${galleryOpen ? ' active' : ''}`} onClick={() => useUI.getState().toggleGallery()} title="ComfyUI gallery">
          <Icon name="gallery" />
        </button>
        <button className={`st-icon-btn${logOpen ? ' active' : ''}`} onClick={() => useLogStore.getState().toggle()} title="Log">
          <Icon name="log" />
        </button>
        <button className="st-icon-btn" onClick={() => useUI.getState().setSettingsOpen(true)} title="Settings">
          <Icon name="settings" />
        </button>
        <StatusDot onClick={() => useUI.getState().setSettingsOpen(true)} />
        <RunButton />
      </div>
    </header>
  );
}
