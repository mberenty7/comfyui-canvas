import { thumbUrl } from '../assetsApi';
import { useEffect, useState } from 'react';
import { useCanvasStore } from '../store';
import { useDoc, runOnServer } from '../sync';
import { useViewer3D } from '../viewer3d';
import { useCatalogDecl, useNodeOutputs, type CatalogSetting } from '../tripo';
import { useUI } from '../ui';

type Change = (id: string, patch: Record<string, unknown>) => void;

/** How the catalog's flat setting list is grouped in the panel. */
const GROUPS: { title: string; names: string[]; open?: boolean }[] = [
  { title: 'Model', names: ['model'], open: true },
  { title: 'Texture', names: ['texture', 'pbr', 'texture_quality', 'texture_version', 'delight', 'texture_alignment'], open: true },
  { title: 'Geometry', names: ['geometry_quality', 'face_limit', 'quad', 'smart_low_poly', 'generate_parts', 'export_uv', 'compress', 'auto_size'] },
  { title: 'Orientation & input', names: ['orientation', 'export_orientation', 'enable_image_autofix', 'upscale'] },
  { title: 'Seeds', names: ['model_seed', 'texture_seed'] },
];

function SettingControl({ s, value, onSet }: { s: CatalogSetting; value: unknown; onSet: (v: unknown) => void }) {
  const v = value ?? s.default;
  if (s.type === 'boolean') {
    return (
      <label className="tp-check" title={s.help}>
        <input type="checkbox" checked={!!v} onChange={(e) => onSet(e.target.checked)} /> {s.name.replace(/_/g, ' ')}
      </label>
    );
  }
  const label = (
    <span className="tp-label" title={s.help}>
      {s.name.replace(/_/g, ' ')}
    </span>
  );
  if (s.type === 'enum') {
    return (
      <div className="tp-row">
        {label}
        <select className="prop-input" value={String(v)} title={s.help} onChange={(e) => onSet(e.target.value)}>
          {(s.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      </div>
    );
  }
  if (s.type === 'integer' || s.type === 'number') {
    const isSeed = /_seed$/.test(s.name);
    return (
      <div className="tp-row">
        {label}
        <input
          type="number"
          className="prop-input"
          min={s.min}
          max={s.max}
          value={Number(v ?? 0)}
          title={s.help}
          onChange={(e) => {
            const n = s.type === 'integer' ? parseInt(e.target.value, 10) : Number(e.target.value);
            if (Number.isFinite(n) && (s.min === undefined || n >= s.min) && (s.max === undefined || n <= s.max)) onSet(n);
          }}
        />
        {isSeed && (
          <button className="prop-btn tp-dice" title="New random seed" onClick={() => onSet(Math.floor(Math.random() * 999999))}>
            🎲
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="tp-row">
      {label}
      <input type="text" className="prop-input" value={String(v ?? '')} title={s.help} onChange={(e) => onSet(e.target.value)} />
    </div>
  );
}

/** Properties for the Tripo node: options from the catalog, run, results. */
export function TripoProperties({ id, data, onChange }: { id: string; data: Record<string, unknown>; onChange: Change }) {
  const decl = useCatalogDecl('tripo');
  const doc = useDoc((s) => s.doc);
  const status = useCanvasStore((s) => s.genStatus[id]);
  const connected = useCanvasStore((s) => s.edges.some((e) => e.target === id && e.targetHandle === 'image'));
  const outputs = useNodeOutputs(id);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const running = status?.state === 'running';

  useEffect(() => {
    fetch('/api/config')
      .then((r) => r.json())
      .then((c: { secrets?: Record<string, { set: boolean }> }) => setHasKey(!!c.secrets?.tripoApiKey?.set)) // keys are write-only
      .catch(() => setHasKey(null));
  }, []);

  const mesh = outputs.find((o) => o.kind === 'mesh');
  const preview = outputs.find((o) => o.kind === 'image');
  // The paid task behind the latest model (kept in the output's provenance).
  const t = mesh?.provenance as { taskId?: string; credits?: number | null; costAmount?: string | null; currency?: string | null; filesExpireAt?: string | null } | undefined;
  const byName = new Map((decl?.settings ?? []).map((s) => [s.name, s]));

  return (
    <>
      <div className="prop-section">
        <label className="prop-section-label">Label</label>
        <input type="text" className="prop-input" value={String(data.label ?? '')} placeholder="e.g. Barrel 3D" onChange={(e) => onChange(id, { label: e.target.value })} />
        <div className="gp-hint">Image → 3D through Tripo’s own API (no ComfyUI needed). Each run is one paid Tripo task; unchanged settings + image reuse the cached result.</div>
      </div>
      <div className="prop-section">
        <label className="prop-section-label">📷 Image input</label>
        <div className="workflow-input-slot" style={{ color: connected ? '#4caf50' : '#888' }}>
          {connected ? '✅ Connected' : 'Connect an image (Image, Reference, Generate…)'}
        </div>
      </div>
      {hasKey === false && (
        <div className="prop-section">
          <div className="tp-warn">
            No Tripo API key yet.{' '}
            <button className="tp-link" onClick={() => useUI.getState().setSettingsOpen(true)}>
              Add it in Settings
            </button>
          </div>
        </div>
      )}
      {!decl && <div className="prop-section gp-hint">Loading options…</div>}
      {decl &&
        GROUPS.map((g) => (
          <details key={g.title} className="prop-section tp-group" open={g.open}>
            <summary className="prop-section-label">{g.title}</summary>
            {g.names
              .map((n) => byName.get(n))
              .filter((s): s is CatalogSetting => !!s)
              .map((s) => (
                <SettingControl key={s.name} s={s} value={data[s.name]} onSet={(v) => onChange(id, { [s.name]: v })} />
              ))}
          </details>
        ))}
      {status && (
        <div className="prop-section">
          <div className="prop-value" style={{ color: status.state === 'error' ? '#f44336' : '#888' }}>{status.text}</div>
        </div>
      )}
      <div className="prop-section">
        <button className="generate-btn" disabled={running || !doc} title={doc ? 'Run this node on the server' : 'Open or import an asset to run on the server'} onClick={() => runOnServer([id])}>
          {running ? '⏳ Running…' : '▶ Make 3D model'}
        </button>
      </div>
      {(mesh || preview) && (
        <div className="prop-section">
          <label className="prop-section-label">Latest result</label>
          {preview && <img className="tp-preview" src={thumbUrl(preview.url, 512)} alt="Tripo preview" />}
          {mesh && (
            <button className="generate-btn" style={{ background: '#e94560', marginTop: 6 }} onClick={() => useViewer3D.getState().openViewer(mesh.url, mesh.file)}>
              👁 Open 3D model
            </button>
          )}
          {t?.taskId && (
            <div className="gp-hint">
              Task {t.taskId}
              {typeof t.credits === 'number' ? ` · ${t.credits} credits` : ''}
              {t.costAmount ? ` (${t.costAmount} ${t.currency || ''})` : ''}
              {t.filesExpireAt ? ` · Tripo keeps files until ${t.filesExpireAt.slice(0, 10)}` : ''}
            </div>
          )}
        </div>
      )}
    </>
  );
}
