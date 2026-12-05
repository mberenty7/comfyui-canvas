import { useEffect, useState } from 'react';
import { useUI } from '../ui';
import { Icon } from '../icons';
import { StatusDot } from '../panels/StatusDot';
import { SettingsModal } from '../panels/SettingsModal';
import { BrandMark } from '../panels/TopBar';
import { navigate, type Route } from '../route';
import { useDoc } from '../sync';
import { assetsApi, type Project } from '../assetsApi';
import { ProjectsHome } from './ProjectsHome';
import { ProjectPage } from './ProjectPage';

function TrackerBar({ route, project }: { route: Route; project: Project | null }) {
  const live = useDoc((s) => s.live);
  const cat = route.name === 'project' ? route.category : null;
  const catName = cat === 'all' ? 'All assets' : cat === 'uncategorized' ? 'Uncategorized' : project?.categories.find((c) => c.id === cat)?.name;
  return (
    <header className="st-topbar">
      <div className="st-topbar-left">
        <button className="st-brand st-brand-btn" onClick={() => navigate({ name: 'home' })} title="All projects">
          <BrandMark />
          <span>
            Nodus <span className="st-brand-light">Operandi</span>
          </span>
        </button>
        <div className="st-divider" />
        <div className="st-crumbs">
          <button className={`st-crumb${route.name === 'home' ? '' : ' st-crumb-dim'}`} onClick={() => navigate({ name: 'home' })}>
            Projects
          </button>
          {route.name === 'project' && project && (
            <>
              <Icon name="chevronRight" size={12} className="st-crumb-sep" />
              <button className="st-crumb st-crumb-dim" onClick={() => navigate({ name: 'project', pid: project.id, category: 'all', selected: null })}>
                {project.name}
              </button>
              {catName && (
                <>
                  <Icon name="chevronRight" size={12} className="st-crumb-sep" />
                  <span className="st-crumb st-crumb-static">{catName}</span>
                </>
              )}
            </>
          )}
        </div>
      </div>
      <div className="st-topbar-right">
        <span className="st-save" title={live ? 'Live — changes by agents and other tabs appear as they happen' : 'Offline — reconnecting'}>
          <span className={`st-dot ${live ? 'st-dot-live' : 'st-dot-off'}`} /> {live ? 'Live' : 'Offline'}
        </span>
        <div className="st-divider" />
        <button className="st-icon-btn" onClick={() => navigate({ name: 'scratch' })} title="Scratch canvas (local sandbox)">
          <Icon name="canvas" />
        </button>
        <button className="st-icon-btn" onClick={() => useUI.getState().setSettingsOpen(true)} title="Settings">
          <Icon name="settings" />
        </button>
        <StatusDot onClick={() => useUI.getState().setSettingsOpen(true)} />
      </div>
    </header>
  );
}

/** Tracker pages (everything except the graph editor). */
export function TrackerShell({ route }: { route: Route }) {
  const settingsOpen = useUI((s) => s.settingsOpen);
  const nonce = useDoc((s) => s.libraryNonce);
  const pid = route.name === 'project' ? route.pid : null;
  const [project, setProject] = useState<Project | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!pid) {
      setProject(null);
      return;
    }
    let stale = false;
    assetsApi.getProject(pid).then(
      (p) => {
        if (!stale) {
          setProject(p);
          setMissing(false);
        }
      },
      () => !stale && setMissing(true),
    );
    return () => {
      stale = true;
    };
  }, [pid, nonce]);

  return (
    <div className="tr-app">
      <TrackerBar route={route} project={project && project.id === pid ? project : null} />
      {route.name === 'home' && <ProjectsHome />}
      {route.name === 'project' &&
        (missing ? (
          <div className="st-empty">
            <h4>Project not found</h4>
            <button className="st-btn" onClick={() => navigate({ name: 'home' })}>
              Back to projects
            </button>
          </div>
        ) : project && project.id === pid ? (
          <ProjectPage project={project} route={route} />
        ) : (
          <div className="st-hint tr-loading">Loading…</div>
        ))}
      {settingsOpen && <SettingsModal onClose={() => useUI.getState().setSettingsOpen(false)} />}
    </div>
  );
}
