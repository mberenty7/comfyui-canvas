import { useEffect, useState } from 'react';
import { useComfyStatus, type ComfyConfig } from '../comfyStatus';

const EMPTY: ComfyConfig = { comfyUrl: '', outputDir: '', comfyApiKey: '', bflApiKey: '', tripoApiKey: '' };

/** Settings panel — ComfyUI URL (with Test), output dir, and API keys. */
export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [cfg, setCfg] = useState<ComfyConfig>(EMPTY);
  const [testResult, setTestResult] = useState<{ text: string; color: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [tripoCheck, setTripoCheck] = useState<{ text: string; color: string } | null>(null);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const recheck = useComfyStatus((s) => s.check);

  useEffect(() => {
    fetch('/api/config')
      .then((r) => r.json())
      .then((c: Partial<ComfyConfig>) => setCfg({ ...EMPTY, ...c }))
      .catch(() => undefined);
  }, []);

  function set<K extends keyof ComfyConfig>(key: K, value: ComfyConfig[K]) {
    setCfg((c) => ({ ...c, [key]: value }));
  }

  async function postConfig(partial: Partial<ComfyConfig>) {
    await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
  }

  async function testConnection() {
    const url = cfg.comfyUrl.trim();
    if (!url) {
      setTestResult({ text: '❌ Enter a URL first', color: '#ff4444' });
      return;
    }
    setTesting(true);
    setTestResult({ text: 'Testing…', color: '#888' });
    try {
      await postConfig({ comfyUrl: url }); // route checks the saved URL
      const raw = await (await fetch('/api/comfy/status')).json();
      const data = raw && typeof raw === 'object' && 'ok' in raw ? raw.data || {} : raw;
      if (data?.connected) {
        setTestResult({ text: `✅ Connected! ComfyUI v${data.system?.comfyui_version || 'unknown'}`, color: '#44ff44' });
      } else {
        setTestResult({ text: `❌ Cannot reach ComfyUI at ${url}`, color: '#ff4444' });
      }
    } catch (e) {
      setTestResult({ text: `❌ Connection failed: ${(e as Error).message}`, color: '#ff4444' });
    } finally {
      setTesting(false);
      recheck();
    }
  }

  async function checkTripo() {
    setTripoCheck({ text: 'Checking…', color: '#888' });
    try {
      if (cfg.tripoApiKey.trim()) await postConfig({ tripoApiKey: cfg.tripoApiKey.trim() }); // else check the saved key
      const r = await (await fetch('/api/tripo/balance')).json();
      if (r.ok) setTripoCheck({ text: `✅ Key works — balance ${r.data.balance} credits${r.data.balance_amount ? ` (${r.data.balance_amount} ${r.data.currency || ''})` : ''}`, color: '#44ff44' });
      else setTripoCheck({ text: `❌ ${r.error?.message || 'Check failed'}`, color: '#ff4444' });
    } catch (e) {
      setTripoCheck({ text: `❌ ${(e as Error).message}`, color: '#ff4444' });
    }
  }

  // Keys are write-only: send one only when typed (or null to remove it).
  async function save() {
    const patch: Record<string, unknown> = { comfyUrl: cfg.comfyUrl, outputDir: cfg.outputDir };
    for (const k of ['comfyApiKey', 'bflApiKey', 'tripoApiKey'] as const) {
      if (removed.has(k)) patch[k] = null;
      else if (cfg[k].trim()) patch[k] = cfg[k].trim();
    }
    await postConfig(patch as Partial<ComfyConfig>);
    await recheck();
    onClose();
  }

  return (
    <div className="cv-modal-overlay" onClick={onClose}>
      <div className="cv-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Settings</h3>

        <div className="prop-section">
          <label className="prop-section-label">ComfyUI URL</label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="text"
              className="prop-input"
              style={{ flex: 1 }}
              placeholder="http://localhost:8188"
              value={cfg.comfyUrl}
              onChange={(e) => set('comfyUrl', e.target.value)}
            />
            <button className="prop-btn" style={{ padding: '4px 10px', fontSize: 11, whiteSpace: 'nowrap' }} disabled={testing} onClick={testConnection}>
              🔌 Test
            </button>
          </div>
          {testResult && <span style={{ fontSize: 11, marginTop: 4, display: 'block', color: testResult.color }}>{testResult.text}</span>}
        </div>

        <div className="prop-section">
          <label className="prop-section-label">Output Directory</label>
          <input
            type="text"
            className="prop-input"
            placeholder="Path on canvas server to save copies + metadata"
            value={cfg.outputDir}
            onChange={(e) => set('outputDir', e.target.value)}
          />
        </div>

        <div className="prop-section">
          <label className="prop-section-label">Comfy API Key</label>
          <KeyField
            name="comfyApiKey"
            env="COMFY_API_KEY"
            hint="For partner nodes (Nano Banana, Flux, etc.)"
            value={cfg.comfyApiKey}
            status={cfg.secrets?.comfyApiKey}
            removed={removed.has('comfyApiKey')}
            onChange={(v) => set('comfyApiKey', v)}
            onRemove={(r) => setRemoved((s) => (r ? new Set(s).add('comfyApiKey') : new Set([...s].filter((x) => x !== 'comfyApiKey'))))}
          />
          <p style={{ fontSize: 11, color: '#666', marginTop: 4 }}>
            Get your key at{' '}
            <a href="https://platform.comfy.org/login" target="_blank" rel="noreferrer" style={{ color: '#4a9eff' }}>
              platform.comfy.org
            </a>
          </p>
        </div>

        <div className="prop-section">
          <label className="prop-section-label">BFL API Key (Flux)</label>
          <KeyField
            name="bflApiKey"
            env="BFL_API_KEY"
            hint="For Flux txt2img, inpaint via BFL API"
            value={cfg.bflApiKey}
            status={cfg.secrets?.bflApiKey}
            removed={removed.has('bflApiKey')}
            onChange={(v) => set('bflApiKey', v)}
            onRemove={(r) => setRemoved((s) => (r ? new Set(s).add('bflApiKey') : new Set([...s].filter((x) => x !== 'bflApiKey'))))}
          />
          <p style={{ fontSize: 11, color: '#666', marginTop: 4 }}>
            Get your key at{' '}
            <a href="https://api.bfl.ai" target="_blank" rel="noreferrer" style={{ color: '#00d4aa' }}>
              api.bfl.ai
            </a>
          </p>
        </div>

        <div className="prop-section">
          <label className="prop-section-label">Tripo API Key (image → 3D)</label>
          <KeyField
            name="tripoApiKey"
            env="TRIPO_API_KEY"
            hint="tsk_… — for the Tripo node (direct API, no ComfyUI)"
            value={cfg.tripoApiKey}
            status={cfg.secrets?.tripoApiKey}
            removed={removed.has('tripoApiKey')}
            onChange={(v) => set('tripoApiKey', v)}
            onRemove={(r) => setRemoved((s) => (r ? new Set(s).add('tripoApiKey') : new Set([...s].filter((x) => x !== 'tripoApiKey'))))}
          />
          <button
            className="prop-btn"
            style={{ padding: '4px 10px', fontSize: 11, marginTop: 6 }}
            disabled={!cfg.tripoApiKey.trim() && !cfg.secrets?.tripoApiKey?.set}
            onClick={checkTripo}
          >
            💳 Check key &amp; balance
          </button>
          {tripoCheck && <span style={{ fontSize: 11, marginTop: 4, display: 'block', color: tripoCheck.color }}>{tripoCheck.text}</span>}
          <p style={{ fontSize: 11, color: '#666', marginTop: 4 }}>
            Get your key at{' '}
            <a href="https://developers.tripo3d.com/en/keys" target="_blank" rel="noreferrer" style={{ color: '#00b894' }}>
              developers.tripo3d.com
            </a>{' '}
            (shown only once when created)
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="generate-btn" style={{ flex: 1 }} onClick={save}>Save</button>
          <button className="prop-btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/**
 * A write-only API key field. The saved key is never shown (the server doesn't
 * send it); typing replaces it, Remove clears it, and keys set by an environment
 * variable can't be changed here.
 */
function KeyField({
  name,
  env,
  hint,
  value,
  status,
  removed,
  onChange,
  onRemove,
}: {
  name: string;
  env: string;
  hint: string;
  value: string;
  status?: { set: boolean; source: 'env' | 'file' | null };
  removed: boolean;
  onChange: (v: string) => void;
  onRemove: (removed: boolean) => void;
}) {
  if (status?.source === 'env') {
    return <p style={{ fontSize: 12, color: '#3ecf8e', margin: '4px 0' }}>✓ Set by the {env} environment variable</p>;
  }
  const saved = status?.set && !removed;
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
      <input
        type="password"
        name={name}
        autoComplete="off"
        className="prop-input"
        style={{ flex: 1 }}
        placeholder={saved ? '•••••••• saved — type to replace' : removed ? 'will be removed on Save' : hint}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {status?.set && (
        <button className="prop-btn" style={{ padding: '4px 10px', fontSize: 11 }} onClick={() => onRemove(!removed)}>
          {removed ? 'Keep' : 'Remove'}
        </button>
      )}
    </div>
  );
}
