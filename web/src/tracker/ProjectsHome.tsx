import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { ASSET_STATUSES, STATUS_LABEL, assetsApi, thumbUrl, type ProjectSummary } from '../assetsApi';
import { navigate } from '../route';
import { notify, useDoc } from '../sync';
import { timeAgo } from '../panels/assetParts';

function StatusBar({ counts, total }: { counts: ProjectSummary['statusCounts']; total: number }) {
  if (!total) return <div className="tr-statusbar tr-statusbar-empty" />;
  return (
    <div className="tr-statusbar" title={ASSET_STATUSES.filter((s) => counts[s]).map((s) => `${STATUS_LABEL[s]}: ${counts[s]}`).join(' · ')}>
      {ASSET_STATUSES.map((s) => (counts[s] ? <span key={s} style={{ flex: counts[s], background: `var(--s-${s})` }} /> : null))}
    </div>
  );
}

/** Projects home: one card per project with a mosaic of asset thumbnails and a status breakdown. */
export function ProjectsHome() {
  const nonce = useDoc((s) => s.libraryNonce);
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [creating, setCreating] = useState<string | null>(null);

  useEffect(() => {
    assetsApi.listProjects().then(setProjects, (e) => notify(`Couldn't load projects: ${(e as Error).message}`, 'error'));
  }, [nonce]);

  async function create() {
    if (!creating?.trim()) return;
    const p = await assetsApi.createProject(creating.trim());
    setCreating(null);
    navigate({ name: 'project', pid: p.id, category: 'all', selected: null });
  }

  return (
    <main className="tr-home">
      <div className="tr-home-head">
        <div>
          <h1>Projects</h1>
          <p>Each project holds assets — characters, props, textures — and every asset keeps the graphs that make it.</p>
        </div>
        {creating === null ? (
          <button className="st-btn st-btn-primary" onClick={() => setCreating('')}>
            <Icon name="plus" /> New project
          </button>
        ) : (
          <form
            className="st-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <input autoFocus className="st-input" style={{ width: 240 }} placeholder="Project name" value={creating} onChange={(e) => setCreating(e.target.value)} />
            <button className="st-btn st-btn-primary" type="submit" disabled={!creating.trim()}>
              Create
            </button>
            <button className="st-icon-btn" type="button" onClick={() => setCreating(null)}>
              <Icon name="x" />
            </button>
          </form>
        )}
      </div>

      <div className="tr-project-grid">
        {(projects ?? []).map((p) => (
          <button key={p.id} className="tr-project-card" onClick={() => navigate({ name: 'project', pid: p.id, category: 'all', selected: null })}>
            <div className={`tr-mosaic tr-mosaic-${Math.min(4, p.thumbs.length)}`}>
              {p.thumbs.length ? p.thumbs.map((t) => <img key={t} src={thumbUrl(t, 256)} alt="" loading="lazy" />) : <span>{p.name.trim()[0]?.toUpperCase()}</span>}
            </div>
            <div className="tr-project-info">
              <div className="tr-project-name">{p.name}</div>
              <div className="tr-project-meta">
                {p.assetCount} asset{p.assetCount === 1 ? '' : 's'} · updated {timeAgo(p.updatedAt)}
              </div>
              <StatusBar counts={p.statusCounts} total={p.assetCount} />
            </div>
          </button>
        ))}
        <button className="tr-project-card tr-scratch-card" onClick={() => navigate({ name: 'scratch' })}>
          <div className="tr-mosaic tr-mosaic-0">
            <Icon name="canvas" size={30} />
          </div>
          <div className="tr-project-info">
            <div className="tr-project-name">Scratch canvas</div>
            <div className="tr-project-meta">Your local sandbox, saved in this browser. Turn it into an asset from any project.</div>
          </div>
        </button>
      </div>
      {projects && projects.length === 0 && <div className="st-hint tr-home-hint">No projects yet — create one to start tracking assets.</div>}
    </main>
  );
}
