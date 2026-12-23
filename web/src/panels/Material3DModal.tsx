import { useEffect, useRef, useState } from 'react';
import { useCanvasStore } from '../store';
import { fetchMaps, setMaterialValue, useMaterials, type MaterialNodeData, type MaterialSlider } from '../material';
import { Slider } from './MaterialProperties';

type Scene = ReturnType<typeof import('../vendor/materialScene')['createMaterialScene']>;
const SHAPES = [['cloth', 'Cloth'], ['sphere', 'Sphere'], ['flat', 'Flat']] as const;
const viewSlider = (name: string, label: string, def: number, min: number, max: number, step: number): MaterialSlider => ({ name, label, default: def, min, max, step });

/** Full-window 3D view of one Material node, with its sliders beside it. three.js loads on first open. */
export function Material3DModal() {
  const id = useMaterials((s) => s.open3D);
  const exists = useCanvasStore((s) => !!id && s.nodes.some((n) => n.id === id));
  return id && exists ? <View key={id} id={id} /> : null;
}

function View({ id }: { id: string }) {
  const d = useCanvasStore((s) => s.nodes.find((n) => n.id === id)?.data) as unknown as MaterialNodeData;
  const update = useCanvasStore((s) => s.updateNodeData);
  const def = useMaterials((s) => s.list?.materials.find((m) => m.id === d.material));
  const host = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [scene, setScene] = useState<Scene | null>(null);
  const [note, setNote] = useState('Starting the 3D view…');
  const [failed, setFailed] = useState(false);
  const own = def?.shading;
  const [shape, setShape] = useState<string>(own?.shape ?? 'sphere');
  const [look, setLook] = useState({ repeat: own?.repeat ?? 2, light: 40, height: 1, sheen: own?.sheen ?? 0.8, cloth: own?.kind === 'fabric' });
  const close = () => useMaterials.setState({ open3D: null });

  useEffect(() => {
    let made: Scene | null = null;
    let gone = false;
    closeRef.current?.focus();
    import('../vendor/materialScene')
      .then((m) => {
        if (gone || !host.current) return;
        made = m.createMaterialScene(host.current);
        setScene(made);
      })
      .catch((e) => {
        setFailed(true);
        setNote(`The 3D view could not start: ${(e as Error).message}`);
      });
    // Capture phase, so Delete and other canvas shortcuts don't reach the graph behind this window.
    const keys = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      e.stopPropagation();
    };
    window.addEventListener('keydown', keys, true);
    return () => {
      gone = true;
      window.removeEventListener('keydown', keys, true);
      made?.dispose();
    };
  }, []);

  useEffect(() => scene?.setShape(shape), [scene, shape]);
  useEffect(() => scene?.set(look), [scene, look]);

  // Newest settings win: small maps first so a drag feels quick, then sharp ones once it settles.
  const wanted = JSON.stringify({ material: d.material, values: d.values ?? {}, seed: d.seed ?? 0 });
  const latest = useRef('');
  const busy = useRef(false);
  useEffect(() => {
    latest.current = wanted;
    if (!scene || busy.current) return;
    busy.current = true;
    void (async () => {
      let shown = '';
      try {
        while (shown !== latest.current) {
          const now = latest.current;
          setNote('Updating…');
          for (const size of [512, 1024, 2048]) {
            const r = await fetchMaps({ ...JSON.parse(now), size });
            if (now !== latest.current && size > 512) break;
            const url = (k: keyof typeof r.maps) => r.maps[k] && `data:image/jpeg;base64,${r.maps[k]}`;
            await scene.setMaps({ color: url('color'), normal: url('normal'), orm: url('orm'), height: url('height'), opacity: url('opacity') }, r);
            if (now !== latest.current) break;
            if (size < 2048) setNote('Sharpening…');
          }
          shown = now;
        }
        setFailed(false);
        setNote('');
      } catch (e) {
        setFailed(true);
        setNote((e as Error).message);
      } finally {
        busy.current = false;
      }
    })();
  }, [scene, wanted]);

  const setView = (k: 'repeat' | 'light' | 'height' | 'sheen', fallback: number) => (v: number | undefined) => setLook((l) => ({ ...l, [k]: v ?? fallback }));
  return (
    <div className="m3-window" role="dialog" aria-modal="true" aria-label="Material in 3D">
      <div className="m3-view">
        {/* three.js owns this element; React must never put children in it */}
        <div className="m3-canvas" ref={host} />
        {note ? <div className={`m3-note${failed ? ' tp-warn' : ''}`} role="status">{note}</div> : null}
      </div>
      <div className="m3-side">
        <div className="m3-head">
          <strong>{d.label || def?.label || d.material}</strong>
          <button ref={closeRef} className="prop-btn" onClick={close}>
            Close
          </button>
        </div>
        <div className="prop-section">
          <label className="prop-section-label">View</label>
          <div className="mt-views" role="group" aria-label="Shape">
            {SHAPES.map(([k, label]) => (
              <button key={k} className={k === shape ? 'active' : ''} aria-pressed={k === shape} onClick={() => setShape(k)}>
                {label}
              </button>
            ))}
          </div>
          <Slider s={viewSlider('repeat', 'Tiles across', own?.repeat ?? 2, 1, 8, 1)} value={look.repeat} onSet={setView('repeat', own?.repeat ?? 2)} />
          <Slider s={viewSlider('light', 'Light direction', 40, -180, 180, 1)} value={look.light} onSet={setView('light', 40)} />
          <Slider s={viewSlider('height', 'Bump strength', 1, 0, 2, 0.05)} value={look.height} onSet={setView('height', 1)} />
          <label className="m3-check">
            <input type="checkbox" checked={look.cloth} onChange={(e) => setLook((l) => ({ ...l, cloth: e.target.checked }))} /> Cloth shading
          </label>
          {look.cloth && <Slider s={viewSlider('sheen', 'Fuzz glow', own?.sheen ?? 0.8, 0, 1, 0.05)} value={look.sheen} onSet={setView('sheen', own?.sheen ?? 0.8)} />}
          <div className="gp-hint">These only change this view, not the maps.</div>
        </div>
        <div className="prop-section">
          <label className="prop-section-label">Look</label>
          {def?.sliders.map((s) => (
            <Slider key={s.name} s={s} value={d.values?.[s.name]} onSet={(v) => setMaterialValue(id, s.name, v, update)} />
          ))}
        </div>
      </div>
    </div>
  );
}
