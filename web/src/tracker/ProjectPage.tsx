import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../icons';
import { ASSET_STATUSES, STATUS_LABEL, assetsApi, thumbUrl, type Asset, type AssetStatus, type AssetSummary, type Category, type Project, type RunRecord } from '../assetsApi';
import { navigate, type Route } from '../route';
import { importCanvasAsAsset, notify, scratchFile, useDoc } from '../sync';
import { AssetDetails, StatusSelect, Thumb, cancelRun, timeAgo, type AssetPatch } from '../panels/assetParts';
import type { CanvasFileV2 } from '../types';

type View = 'list' | 'grid';
type SortKey = 'name' | 'kind' | 'status' | 'outputs' | 'updated';

const singular = (name: string) => (/s$/i.test(name) && name.length > 3 ? name.slice(0, -1) : name);
const slug = (name: string) => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

function readPref<T extends string>(key: string, fallback: T): T {
  try {
    return (localStorage.getItem(key) as T) || fallback;
  } catch {
    return fallback;
  }
}

// ── Detail panel (single click) ───────────────

function AssetDrawer({ project, aid, onClose }: { project: Project; aid: string; onClose: () => void }) {
  const nonce = useDoc((s) => s.libraryNonce);
  const runNonce = useDoc((s) => s.runNonce);
  const [asset, setAsset] = useState<Asset | null>(null);
  const [runs, setRuns] = useState<RunRecord[]>([]);

  const reload = useCallback(() => {
    assetsApi.getAsset(project.id, aid).then(setAsset, () => setAsset(null));
  }, [project.id, aid]);
  useEffect(reload, [reload, nonce]);
  useEffect(() => {
    assetsApi.listRuns(project.id, aid).then(setRuns, () => setRuns([]));
  }, [project.id, aid, runNonce]);

  if (!asset || asset.id !== aid) return <aside className="tr-drawer"><div className="st-hint">Loading…</div></aside>;
  const imgs = asset.outputs.filter((o) => o.kind === 'image');
  const hero = [...imgs].reverse().find((o) => o.approved) || imgs[imgs.length - 1];
  const open = (gid = 'main') => navigate({ name: 'graph', pid: project.id, aid, gid });

  async function update(patch: AssetPatch) {
    const a = await assetsApi.updateAsset(project.id, aid, patch);
    setAsset((cur) => (cur ? { ...cur, ...a } : a));
  }

  return (
    <aside className="tr-drawer">
      <div className="tr-drawer-hero">
        {hero ? <img src={thumbUrl(hero.url, 512)} alt="" /> : <Thumb src={null} name={asset.name} kind={asset.kind} size="100%" className="tr-drawer-ph" />}
        <button className="st-icon-btn tr-drawer-close" onClick={onClose} title="Close (Esc)">
          <Icon name="x" />
        </button>
        <button className="st-btn st-btn-primary tr-drawer-open" onClick={() => open()} title="Open the graph editor (double-click or Enter)">
          <Icon name="graph" /> Open graph
        </button>
      </div>
      <div className="tr-drawer-body">
        <AssetDetails
          asset={asset}
          categories={project.categories}
          runs={runs}
          onUpdate={(p) => void update(p)}
          onReview={async (o, patch) => {
            await assetsApi.reviewOutput(project.id, aid, o.id, patch);
            reload();
          }}
          onOpenGraph={open}
          onAddGraph={async (name) => {
            const g = await assetsApi.createGraph(project.id, aid, name);
            open(g.id);
          }}
          onCancelRun={(rid) => void cancelRun(project.id, aid, rid)}
        />
      </div>
    </aside>
  );
}

// ── Sidebar ───────────────────────────────────

function Sidebar({ project, route, counts }: { project: Project; route: Extract<Route, { name: 'project' }>; counts: Record<string, number> }) {
  const [adding, setAdding] = useState<string | null>(null);
  const go = (category: string) => navigate({ name: 'project', pid: project.id, category, selected: null });

  async function addCategory() {
    const name = adding?.trim();
    setAdding(null);
    if (!name) return;
    const id = slug(name);
    if (!id || project.categories.some((c) => c.id === id)) return notify('That category already exists', 'warn');
    await assetsApi.setCategories(project.id, [...project.categories, { id, name }]);
    go(id);
  }

  async function removeCategory(c: Category) {
    await assetsApi.setCategories(project.id, project.categories.filter((x) => x.id !== c.id));
    if (route.category === c.id) go('all');
  }

  const item = (id: string, label: string, icon: Parameters<typeof Icon>[0]['name'], removable?: Category) => (
    <div key={id} className={`tr-nav-item${route.category === id ? ' active' : ''}`} onClick={() => go(id)}>
      <Icon name={icon} size={15} />
      <span className="st-grow">{label}</span>
      {removable && !counts[id] && (
        <button
          className="tr-nav-remove"
          title="Remove empty category"
          onClick={(e) => {
            e.stopPropagation();
            void removeCategory(removable);
          }}
        >
          <Icon name="x" size={11} />
        </button>
      )}
      <span className="tr-nav-count">{counts[id] ?? 0}</span>
    </div>
  );

  return (
    <nav className="tr-sidebar">
      <div className="tr-sidebar-title">{project.name}</div>
      {item('all', 'All assets', 'library')}
      <div className="tr-nav-head">Asset types</div>
      {project.categories.map((c) => item(c.id, c.name, 'tag', c))}
      {(counts.uncategorized ?? 0) > 0 && item('uncategorized', 'Uncategorized', 'file')}
      {adding === null ? (
        <button className="tr-nav-add" onClick={() => setAdding('')}>
          <Icon name="plus" size={13} /> Add type
        </button>
      ) : (
        <form
          className="tr-nav-form"
          onSubmit={(e) => {
            e.preventDefault();
            void addCategory();
          }}
        >
          <input autoFocus className="st-input" placeholder="e.g. Vehicles" value={adding} onChange={(e) => setAdding(e.target.value)} onBlur={() => void addCategory()} />
        </form>
      )}
    </nav>
  );
}

// ── List & grid ───────────────────────────────

function AssetTable({
  assets,
  categories,
  showType,
  selected,
  sort,
  onSort,
  onSelect,
  onOpen,
  onStatus,
}: {
  assets: AssetSummary[];
  categories: Category[];
  showType: boolean;
  selected: string | null;
  sort: { key: SortKey; dir: 1 | -1 };
  onSort: (k: SortKey) => void;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onStatus: (a: AssetSummary, s: AssetStatus) => void;
}) {
  const head = (k: SortKey | null, label: string, cls = '') => (
    <th className={`${cls}${k ? ' tr-sortable' : ''}${k && sort.key === k ? ' sorted' : ''}`} onClick={() => k && onSort(k)}>
      {label}
      {k && sort.key === k && <Icon name="chevronDown" size={11} className={sort.dir === 1 ? 'tr-sort-up' : ''} />}
    </th>
  );
  const catName = (id: string) => categories.find((c) => c.id === id)?.name ?? (id || '—');
  return (
    <table className="tr-table">
      <thead>
        <tr>
          {head(null, '', 'tr-col-thumb')}
          {head('name', 'Asset')}
          {showType && head('kind', 'Type', 'tr-col-type')}
          {head('status', 'Status', 'tr-col-status')}
          {head(null, 'Tags', 'tr-col-tags')}
          {head('outputs', 'Outputs', 'tr-col-num')}
          {head(null, 'Graphs', 'tr-col-num')}
          {head('updated', 'Updated', 'tr-col-date')}
        </tr>
      </thead>
      <tbody>
        {assets.map((a) => (
          <tr key={a.id} data-id={a.id} className={selected === a.id ? 'selected' : ''} onClick={() => onSelect(a.id)} onDoubleClick={() => onOpen(a.id)}>
            <td className="tr-col-thumb">
              <Thumb src={a.thumb} name={a.name} kind={a.kind} size={40} />
            </td>
            <td>
              <div className="tr-cell-name">{a.name}</div>
              {a.description && <div className="tr-cell-desc">{a.description}</div>}
            </td>
            {showType && <td className="tr-col-type">{catName(a.kind)}</td>}
            <td className="tr-col-status">
              <StatusSelect value={a.status} onChange={(s) => onStatus(a, s)} />
            </td>
            <td className="tr-col-tags">
              {a.tags.slice(0, 3).map((t) => (
                <span key={t} className="tr-tag">
                  #{t}
                </span>
              ))}
              {a.tags.length > 3 && <span className="tr-tag">+{a.tags.length - 3}</span>}
            </td>
            <td className="tr-col-num">
              {a.approvedCount > 0 && (
                <span className="tr-approved" title={`${a.approvedCount} approved`}>
                  <Icon name="star" size={11} fill /> {a.approvedCount}
                </span>
              )}
              <span className="st-dim">{a.outputCount}</span>
            </td>
            <td className="tr-col-num st-dim">{a.graphs.length}</td>
            <td className="tr-col-date st-dim">{timeAgo(a.updatedAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

type ThumbSize = 's' | 'm' | 'l';

function AssetCard({ a, categories, showType, selected, onSelect, onOpen, onStatus }: { a: AssetSummary; categories: Category[]; showType: boolean; selected: boolean; onSelect: (id: string) => void; onOpen: (id: string) => void; onStatus: (a: AssetSummary, s: AssetStatus) => void }) {
  const type = categories.find((c) => c.id === a.kind)?.name ?? (a.kind || 'Uncategorized');
  return (
    <div data-id={a.id} className={`tr-card${selected ? ' selected' : ''}`} onClick={() => onSelect(a.id)} onDoubleClick={() => onOpen(a.id)} title={a.description || undefined}>
      <div className="tr-card-img">
        <Thumb src={a.thumb} name={a.name} kind={a.kind} size="100%" />
        <div className="tr-card-badges">
          <StatusSelect value={a.status} onChange={(s) => onStatus(a, s)} />
          {a.approvedCount > 0 && (
            <span className="tr-approved tr-badge" title={`${a.approvedCount} approved output${a.approvedCount === 1 ? '' : 's'}`}>
              <Icon name="star" size={11} fill /> {a.approvedCount}
            </span>
          )}
        </div>
        <button
          className="tr-card-open"
          title="Open graph"
          onClick={(e) => {
            e.stopPropagation();
            onOpen(a.id);
          }}
        >
          <Icon name="graph" size={14} /> Open
        </button>
      </div>
      <div className="tr-card-name">{a.name}</div>
      <div className="tr-card-meta">
        {showType && <>{type} · </>}
        {a.outputCount} output{a.outputCount === 1 ? '' : 's'}
        {a.graphs.length > 1 && <> · {a.graphs.length} graphs</>} · {timeAgo(a.updatedAt)}
      </div>
      {a.tags.length > 0 && (
        <div className="tr-card-tags">
          {a.tags.slice(0, 3).map((t) => (
            <span key={t} className="tr-tag">
              #{t}
            </span>
          ))}
          {a.tags.length > 3 && <span className="tr-tag">+{a.tags.length - 3}</span>}
        </div>
      )}
    </div>
  );
}

function AssetGrid({ assets, size, ...card }: { assets: AssetSummary[]; size: ThumbSize; categories: Category[]; showType: boolean; selected: string | null; onSelect: (id: string) => void; onOpen: (id: string) => void; onStatus: (a: AssetSummary, s: AssetStatus) => void }) {
  return (
    <div className={`tr-grid tr-grid-${size}`}>
      {assets.map((a) => (
        <AssetCard key={a.id} a={a} {...card} selected={card.selected === a.id} />
      ))}
    </div>
  );
}

// ── Page ──────────────────────────────────────

export function ProjectPage({ project, route }: { project: Project; route: Extract<Route, { name: 'project' }> }) {
  const [view, setView] = useState<View>(() => readPref('tr-view-v2', 'grid'));
  const [thumbSize, setThumbSize] = useState<ThumbSize>(() => readPref('tr-thumb', 'm'));
  const pickView = (v: View) => {
    setView(v);
    localStorage.setItem('tr-view-v2', v);
  };
  const pickSize = (z: ThumbSize) => {
    setThumbSize(z);
    localStorage.setItem('tr-thumb', z);
  };
  const [query, setQuery] = useState('');
  const [statuses, setStatuses] = useState<Set<AssetStatus>>(new Set());
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'updated', dir: -1 });
  const [creating, setCreating] = useState<{ name: string; kind: string } | null>(null);
  const [scratchName, setScratchName] = useState<string | null>(null);
  const [assets, setAssets] = useState(project.assets);
  useEffect(() => setAssets(project.assets), [project]);

  const catIds = useMemo(() => new Set(project.categories.map((c) => c.id)), [project.categories]);
  const category = project.categories.find((c) => c.id === route.category) ?? null;
  const title = route.category === 'all' ? 'All assets' : route.category === 'uncategorized' ? 'Uncategorized' : category?.name ?? route.category;
  const inCategory = useCallback(
    (a: AssetSummary) => (route.category === 'all' ? true : route.category === 'uncategorized' ? !catIds.has(a.kind) : a.kind === route.category),
    [route.category, catIds],
  );

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: assets.length, uncategorized: 0 };
    for (const a of assets) {
      if (catIds.has(a.kind)) c[a.kind] = (c[a.kind] ?? 0) + 1;
      else c.uncategorized++;
    }
    return c;
  }, [assets, catIds]);

  const pageAssets = useMemo(() => assets.filter(inCategory), [assets, inCategory]);
  const statusCounts = useMemo(() => {
    const c: Partial<Record<AssetStatus, number>> = {};
    for (const a of pageAssets) c[a.status] = (c[a.status] ?? 0) + 1;
    return c;
  }, [pageAssets]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rank = (s: AssetStatus) => ASSET_STATUSES.indexOf(s);
    const list = pageAssets.filter(
      (a) => (!statuses.size || statuses.has(a.status)) && (!q || a.name.toLowerCase().includes(q) || a.tags.some((t) => t.toLowerCase().includes(q)) || a.description.toLowerCase().includes(q)),
    );
    const cmp: Record<SortKey, (a: AssetSummary, b: AssetSummary) => number> = {
      name: (a, b) => a.name.localeCompare(b.name),
      kind: (a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name),
      status: (a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name),
      outputs: (a, b) => a.outputCount - b.outputCount,
      updated: (a, b) => (a.updatedAt < b.updatedAt ? -1 : 1),
    };
    return [...list].sort((a, b) => cmp[sort.key](a, b) * sort.dir);
  }, [pageAssets, query, statuses, sort]);

  // "All assets" in grid view: one section per asset type, in the project's order.
  const groups = useMemo(() => {
    if (route.category !== 'all' || view !== 'grid') return null;
    const out = project.categories.map((c) => ({ id: c.id, name: c.name, items: visible.filter((a) => a.kind === c.id) }));
    out.push({ id: 'uncategorized', name: 'Uncategorized', items: visible.filter((a) => !catIds.has(a.kind)) });
    return out.filter((g) => g.items.length);
  }, [route.category, view, project.categories, visible, catIds]);
  const navList = useMemo(() => (groups ? groups.flatMap((g) => g.items) : visible), [groups, visible]);

  const select = useCallback((aid: string | null) => navigate({ ...route, selected: aid }, { replace: true }), [route]);
  const open = useCallback((aid: string) => navigate({ name: 'graph', pid: project.id, aid, gid: 'main' }), [project.id]);

  // Keyboard: ↑/↓ move the selection, Enter opens the graph, Esc closes the panel.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
      if (e.key === 'Escape' && route.selected) select(null);
      else if (e.key === 'Enter' && route.selected) open(route.selected);
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const i = navList.findIndex((a) => a.id === route.selected);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const next = navList[Math.max(0, Math.min(navList.length - 1, i + step))];
        if (next) {
          select(next.id);
          document.querySelector(`[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [route.selected, navList, select, open]);

  async function createAsset(andOpen: boolean) {
    if (!creating?.name.trim()) return;
    const a = await assetsApi.createAsset(project.id, { name: creating.name.trim(), kind: creating.kind });
    setCreating(null);
    if (andOpen) open(a.id);
    else select(a.id);
  }

  async function setStatus(a: AssetSummary, status: AssetStatus) {
    setAssets((list) => list.map((x) => (x.id === a.id ? { ...x, status } : x)));
    await assetsApi.updateAsset(project.id, a.id, { status }).catch((e) => notify((e as Error).message, 'error'));
  }

  const kindForNew = category?.id ?? '';
  async function importScratch() {
    const file = scratchFile();
    if (!file || !scratchName?.trim()) return setScratchName(null);
    const a = await importCanvasAsAsset(project.id, scratchName.trim(), file, kindForNew);
    setScratchName(null);
    notify(`Saved Scratch as “${a.name}”`, 'success');
    select(a.id);
  }
  function importFiles() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.multiple = true;
    input.onchange = async () => {
      let ok = 0;
      for (const f of [...(input.files ?? [])]) {
        try {
          await importCanvasAsAsset(project.id, f.name.replace(/\.json$/i, '').replace(/[-_]+/g, ' '), JSON.parse(await f.text()) as CanvasFileV2, kindForNew);
          ok++;
        } catch (e) {
          notify(`${f.name}: ${(e as Error).message}`, 'error');
        }
      }
      if (ok) notify(`Imported ${ok} canvas${ok === 1 ? '' : 'es'} as assets`, 'success');
    };
    input.click();
  }

  const newLabel = category ? `New ${singular(category.name)}` : 'New asset';

  return (
    <div className="tr-body">
      <Sidebar project={project} route={route} counts={counts} />
      <main className="tr-main">
        <div className="tr-head">
          <div>
            <h1>
              {title} <span className="tr-head-count">{pageAssets.length}</span>
            </h1>
            <div className="tr-status-summary">
              {ASSET_STATUSES.map((s) => (
                <button
                  key={s}
                  className={`st-filter st-filter-${s}${statuses.has(s) ? ' active' : ''}`}
                  onClick={() =>
                    setStatuses((cur) => {
                      const next = new Set(cur);
                      if (next.has(s)) next.delete(s);
                      else next.add(s);
                      return next;
                    })
                  }
                >
                  {STATUS_LABEL[s]} <span className="st-filter-count">{statusCounts[s] ?? 0}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="st-row">
            {scratchName === null ? (
              <div className="st-row">
                <button className="st-btn st-btn-ghost" onClick={() => setScratchName('')} title="Copy your Scratch canvas into a new asset here">
                  <Icon name="upload" /> Scratch → asset
                </button>
                <button className="st-btn st-btn-ghost" onClick={importFiles} title="Each canvas .json file becomes an asset">
                  <Icon name="file" /> Import
                </button>
              </div>
            ) : (
              <form
                className="st-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void importScratch();
                }}
              >
                <input autoFocus className="st-input" placeholder="Name for the new asset" value={scratchName} onChange={(e) => setScratchName(e.target.value)} />
                <button className="st-btn st-btn-primary" type="submit">
                  Save
                </button>
                <button className="st-icon-btn" type="button" onClick={() => setScratchName(null)}>
                  <Icon name="x" />
                </button>
              </form>
            )}
            <button className="st-btn st-btn-primary" onClick={() => setCreating({ name: '', kind: kindForNew })}>
              <Icon name="plus" /> {newLabel}
            </button>
          </div>
        </div>

        <div className="tr-toolbar">
          <div className="st-search tr-search">
            <Icon name="search" size={14} />
            <input placeholder={`Search ${title.toLowerCase()}`} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <span className="st-grow" />
          <select className="st-select" value={`${sort.key}:${sort.dir}`} onChange={(e) => {
            const [key, dir] = e.target.value.split(':');
            setSort({ key: key as SortKey, dir: Number(dir) as 1 | -1 });
          }}>
            <option value="updated:-1">Recently updated</option>
            <option value="name:1">Name A–Z</option>
            <option value="status:1">Status</option>
            <option value="kind:1">Type</option>
            <option value="outputs:-1">Most outputs</option>
          </select>
          {view === 'grid' && (
            <div className="st-seg tr-size-toggle" title="Thumbnail size">
              {(['s', 'm', 'l'] as const).map((z) => (
                <button key={z} className={thumbSize === z ? 'active' : ''} onClick={() => pickSize(z)}>
                  {z.toUpperCase()}
                </button>
              ))}
            </div>
          )}
          <div className="st-seg tr-view-toggle">
            <button className={view === 'grid' ? 'active' : ''} onClick={() => pickView('grid')} title="Thumbnails">
              <Icon name="gallery" size={14} />
            </button>
            <button className={view === 'list' ? 'active' : ''} onClick={() => pickView('list')} title="List">
              <Icon name="prompt" size={14} />
            </button>
          </div>
        </div>

        {creating && (
          <form
            className="st-card tr-create"
            onSubmit={(e) => {
              e.preventDefault();
              void createAsset(false);
            }}
          >
            <input autoFocus className="st-input st-grow" placeholder={`${singular(category?.name ?? 'Asset')} name, e.g. Hero sword`} value={creating.name} onChange={(e) => setCreating({ ...creating, name: e.target.value })} />
            <select className="st-select" value={creating.kind} onChange={(e) => setCreating({ ...creating, kind: e.target.value })}>
              <option value="">Uncategorized</option>
              {project.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {singular(c.name)}
                </option>
              ))}
            </select>
            <button className="st-btn" type="submit" disabled={!creating.name.trim()}>
              Create
            </button>
            <button className="st-btn st-btn-primary" type="button" disabled={!creating.name.trim()} onClick={() => void createAsset(true)}>
              Create & open graph
            </button>
            <button className="st-icon-btn" type="button" onClick={() => setCreating(null)}>
              <Icon name="x" />
            </button>
          </form>
        )}

        <div className="tr-content" onClick={(e) => e.target === e.currentTarget && select(null)}>
          {visible.length === 0 ? (
            <div className="st-empty">
              <Icon name="library" size={26} />
              <h4>{pageAssets.length ? 'Nothing matches' : `No ${title.toLowerCase()} yet`}</h4>
              {!pageAssets.length && (
                <button className="st-btn st-btn-primary" onClick={() => setCreating({ name: '', kind: kindForNew })}>
                  <Icon name="plus" /> {newLabel}
                </button>
              )}
            </div>
          ) : view === 'list' ? (
            <AssetTable
              assets={visible}
              categories={project.categories}
              showType={!category}
              selected={route.selected}
              sort={sort}
              onSort={(key) => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : key === 'updated' || key === 'outputs' ? -1 : 1 }))}
              onSelect={select}
              onOpen={open}
              onStatus={setStatus}
            />
          ) : (
            groups ? (
              groups.map((g) => (
                <section key={g.id} className="tr-group">
                  <div className="tr-group-head">
                    <h2>
                      {g.name} <span>{g.items.length}</span>
                    </h2>
                    <button className="st-btn st-btn-ghost st-btn-sm" onClick={() => navigate({ name: 'project', pid: project.id, category: g.id, selected: null })}>
                      View all <Icon name="chevronRight" size={12} />
                    </button>
                  </div>
                  <AssetGrid assets={g.items} size={thumbSize} categories={project.categories} showType={false} selected={route.selected} onSelect={select} onOpen={open} onStatus={setStatus} />
                </section>
              ))
            ) : (
              <AssetGrid assets={visible} size={thumbSize} categories={project.categories} showType={!category} selected={route.selected} onSelect={select} onOpen={open} onStatus={setStatus} />
            )
          )}
          <div className="tr-footnote">Click to inspect · double-click or Enter to open the graph · ↑↓ to move</div>
        </div>
      </main>
      {route.selected && assets.some((a) => a.id === route.selected) && <AssetDrawer project={project} aid={route.selected} onClose={() => select(null)} />}
    </div>
  );
}
