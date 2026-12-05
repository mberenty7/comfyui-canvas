import { useEffect, useRef, useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { useCanvasStore } from '../store';
import { useLogStore } from '../logStore';
import { useUI } from '../ui';
import { AddNodeMenu } from './AddNodeMenu';
import { StatusDot } from './StatusDot';
import { Icon } from '../icons';
import { useDoc, openAsset, runOnServer } from '../sync';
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
  const doc = useDoc((s) => s.doc);
  const asset = useDoc((s) => s.asset);
  const projectName = useDoc((s) => s.projectName);
  if (!doc || !asset) {
    return (
      <div className="st-crumbs">
        <button className="st-crumb" onClick={() => useUI.getState().openLibrary('library')}>
          Scratch canvas
        </button>
        <span className="st-chip">local</span>
      </div>
    );
  }
  const graphs = Object.values(asset.graphs);
  return (
    <div className="st-crumbs">
      <button className="st-crumb st-crumb-dim" onClick={() => useUI.getState().openLibrary('library')} title="Open the library">
        {projectName}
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
              onClick={() => g.id !== doc.graphId && openAsset({ projectId: doc.projectId, assetId: doc.assetId, graphId: g.id })}
            >
              {g.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function RunButton() {
  const doc = useDoc((s) => s.doc);
  const running = useDoc((s) => s.runs.some((r) => r.status === 'running' || r.status === 'queued'));
  const hasGenerate = useCanvasStore((s) => s.nodes.some((n) => n.type === 'generate'));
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
      title={hasGenerate ? 'Run every Generate node on the server (unchanged ones reuse cached results)' : 'Add a Generate node to run'}
      onClick={() => runOnServer()}
    >
      <Icon name="play" fill size={14} /> {running ? 'Running…' : 'Run'}
    </button>
  );
}

export function TopBar() {
  const libraryOpen = useUI((s) => s.libraryOpen);
  const promptsOpen = useUI((s) => s.promptsOpen);
  const galleryOpen = useUI((s) => s.galleryOpen);
  const logOpen = useLogStore((s) => s.visible);
  return (
    <header className="st-topbar">
      <div className="st-topbar-left">
        <button className={`st-icon-btn${libraryOpen ? ' active' : ''}`} onClick={() => useUI.getState().toggleLibrary()} title="Library — projects and assets">
          <Icon name="library" size={18} />
        </button>
        <div className="st-brand" title="ComfyUI Canvas">
          <span className="st-brand-mark" />
          Canvas
        </div>
        <div className="st-divider" />
        <DocCrumbs />
        <SaveState />
      </div>
      <div className="st-topbar-right">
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
