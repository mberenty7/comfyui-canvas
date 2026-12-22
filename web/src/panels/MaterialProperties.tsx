import { useCanvasStore } from '../store';
import { runOnServer, useDoc } from '../sync';
import { useNodeOutputs } from '../tripo';
import { MATERIAL_OUTPUTS, loadMaterials, useMaterialList, useMaterials, type MaterialNodeData, type MaterialSlider } from '../material';

type Change = (id: string, patch: Record<string, unknown>) => void;

const VIEW_LABEL: Record<string, string> = { lit: 'Lit', color: 'Color', normal: 'Normal', height: 'Height', roughness: 'Rough' };

function Slider({ s, value, onSet }: { s: MaterialSlider; value: number | undefined; onSet: (v: number | undefined) => void }) {
  const v = value ?? s.default;
  const changed = value !== undefined && value !== s.default;
  return (
    <div className="mt-slider">
      <div className="mt-slider-head">
        <span>{s.label}</span>
        <span className="mt-slider-val">
          {changed && (
            <button className="tp-link" title={`Back to ${s.default}`} onClick={() => onSet(undefined)}>
              reset
            </button>
          )}
          {Number(v.toFixed(4))}
        </span>
      </div>
      <input type="range" aria-label={s.label} min={s.min} max={s.max} step={s.step} value={v} onChange={(e) => onSet(Number(e.target.value))} />
    </div>
  );
}

/** Properties for the Material node: pick a material, tune it live, then make the maps. */
export function MaterialProperties({ id, data, onChange }: { id: string; data: Record<string, unknown>; onChange: Change }) {
  const d = data as unknown as MaterialNodeData;
  const list = useMaterialList();
  const listError = useMaterials((s) => s.listError);
  const live = useMaterials((s) => s.previews[id]);
  const view = useMaterials((s) => s.views[id] ?? 'lit');
  const doc = useDoc((s) => s.doc);
  const status = useCanvasStore((s) => s.genStatus[id]);
  const outputs = useNodeOutputs(id);
  const running = status?.state === 'running';
  const def = list?.materials.find((m) => m.id === d.material);
  const values = d.values ?? {};

  const setValue = (name: string, v: number | undefined) => {
    // Read the newest values: a fast drag can fire again before React re-renders.
    const now = ((useCanvasStore.getState().nodes.find((n) => n.id === id)?.data.values as Record<string, number>) ?? {});
    const { [name]: _old, ...rest } = now;
    onChange(id, { values: v === undefined ? rest : { ...rest, [name]: v } });
  };

  // The latest set of maps, and whether the settings moved on since.
  const latestRun = outputs[0]?.provenance.runId;
  const maps = outputs.filter((o) => o.provenance.runId === latestRun);
  const made = maps[0]?.provenance as { material?: string; values?: Record<string, number>; seed?: number; size?: string; displacement?: number } | undefined;
  const stale = !!made && !!def && (made.material !== d.material || made.seed !== (d.seed ?? 0) || made.size !== d.size || def.sliders.some((s) => made.values?.[s.name] !== (values[s.name] ?? s.default)));

  return (
    <>
      <div className="prop-section">
        <label className="prop-section-label">Material</label>
        <select
          className="prop-input"
          aria-label="Material"
          value={d.material}
          onChange={(e) => onChange(id, { material: e.target.value, values: {} })}
        >
          {!def && <option value={d.material}>{d.material || 'Loading…'}</option>}
          {list?.materials.map((m) => (
            <option key={m.id} value={m.id} disabled={!!m.error}>
              {m.label}
              {m.error ? ' (doesn’t load)' : ''}
            </option>
          ))}
        </select>
        <div className="gp-hint">Tiling PBR textures made by code. No ComfyUI and no credits.</div>
      </div>

      {(listError || (list && !list.ready)) && (
        <div className="prop-section tp-warn">
          {listError ?? list?.help}{' '}
          <button className="tp-link" onClick={() => void loadMaterials()}>
            Check again
          </button>
        </div>
      )}

      <div className="prop-section">
        {live?.url && <img className="tp-preview" src={live.url} alt="Material preview" />}
        <div className="mt-views" role="group" aria-label="Preview">
          {(list?.views ?? ['lit']).map((v) => (
            <button key={v} className={v === view ? 'active' : ''} aria-pressed={v === view} onClick={() => useMaterials.setState((s) => ({ views: { ...s.views, [id]: v } }))}>
              {VIEW_LABEL[v] ?? v}
            </button>
          ))}
        </div>
        {live?.error && <div className="tp-warn">{live.error}</div>}
        {view !== 'lit' && <div className="gp-hint">Shown tiled 2×2, so repeats are easy to spot.</div>}
      </div>

      {def && (
        <div className="prop-section">
          <div className="mt-slider-head">
            <label className="prop-section-label">Look</label>
            {Object.keys(values).length > 0 && (
              <button className="tp-link" onClick={() => onChange(id, { values: {} })}>
                Reset all
              </button>
            )}
          </div>
          {def.sliders.map((s) => (
            <Slider key={s.name} s={s} value={values[s.name]} onSet={(v) => setValue(s.name, v)} />
          ))}
        </div>
      )}

      <div className="prop-section">
        <div className="tp-row">
          <span className="tp-label" title="A different layout with the same look. 0 is the original.">Variation</span>
          <input
            type="number"
            className="prop-input"
            aria-label="Variation"
            min={0}
            value={d.seed ?? 0}
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              if (Number.isFinite(n) && n >= 0) onChange(id, { seed: n });
            }}
          />
          <button className="prop-btn tp-dice" title="Try another variation" onClick={() => onChange(id, { seed: 1 + Math.floor(Math.random() * 99999) })}>
            🎲
          </button>
        </div>
        <div className="tp-row">
          <span className="tp-label">Map size</span>
          <select className="prop-input" aria-label="Map size" value={d.size} onChange={(e) => onChange(id, { size: e.target.value })}>
            {(list?.sizes ?? [d.size]).map((s) => (
              <option key={s} value={s}>
                {s} px
              </option>
            ))}
          </select>
        </div>
        {d.size === '4096' && <div className="gp-hint">4096 can take a couple of minutes.</div>}
      </div>

      <div className="prop-section">
        <button
          className="generate-btn"
          disabled={running || !doc || !list?.ready || !def}
          title={doc ? 'Make the full-size maps on the server' : 'Open an asset first'}
          onClick={() => runOnServer([id])}
        >
          {running ? '⏳ Making maps…' : '▶ Make maps'}
        </button>
        {status && (
          <div className="prop-value" style={{ color: status.state === 'error' ? '#f44336' : '#888', marginTop: 6 }}>
            {status.text}
          </div>
        )}
      </div>

      {maps.length > 0 && (
        <div className="prop-section">
          <label className="prop-section-label">Latest maps</label>
          {stale && <div className="tp-warn">The settings have changed since these were made.</div>}
          <div className="mt-maps">
            {MATERIAL_OUTPUTS.map(({ handle, label, help }) => {
              const o = maps.find((x) => x.provenance.socket === handle);
              return (
                o && (
                  <a key={handle} href={o.url} download={o.file} title={`${help}. Click to download.`}>
                    <img src={o.url} alt="" loading="lazy" />
                    {label}
                  </a>
                )
              );
            })}
          </div>
          {typeof made?.displacement === 'number' && <div className="gp-hint">Displacement: {made.displacement} × the width of one tile.</div>}
        </div>
      )}

      <div className="prop-section">
        <label className="prop-section-label">Label</label>
        <input type="text" className="prop-input" aria-label="Label" value={String(d.label ?? '')} placeholder={def?.label ?? 'e.g. Alley wall'} onChange={(e) => onChange(id, { label: e.target.value })} />
      </div>
    </>
  );
}
