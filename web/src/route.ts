// Hash routes, so every page has a URL and browser back/forward work.
//   #/                              projects home
//   #/p/<pid>[/c/<category>][?a=<aid>]   project page (category: all | uncategorized | id), optional selection
//   #/p/<pid>/a/<aid>/g/<gid>       an asset's graph in the editor
//   #/scratch                       the local Scratch canvas

import { create } from 'zustand';

export type Route =
  | { name: 'home' }
  | { name: 'project'; pid: string; category: string; selected: string | null }
  | { name: 'graph'; pid: string; aid: string; gid: string }
  | { name: 'scratch' };

export function parseHash(hash: string): Route {
  const [path, query = ''] = hash.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const q = new URLSearchParams(query);
  if (parts[0] === 'scratch') return { name: 'scratch' };
  if (parts[0] === 'p' && parts[1]) {
    if (parts[2] === 'a' && parts[3]) return { name: 'graph', pid: parts[1], aid: parts[3], gid: parts[5] || 'main' };
    return { name: 'project', pid: parts[1], category: parts[2] === 'c' && parts[3] ? parts[3] : 'all', selected: q.get('a') };
  }
  return { name: 'home' };
}

export function hrefFor(r: Route): string {
  switch (r.name) {
    case 'home':
      return '#/';
    case 'scratch':
      return '#/scratch';
    case 'graph':
      return `#/p/${r.pid}/a/${r.aid}/g/${r.gid}`;
    case 'project':
      return `#/p/${r.pid}/c/${r.category}${r.selected ? `?a=${r.selected}` : ''}`;
  }
}

export const useRoute = create<{ route: Route }>(() => ({ route: parseHash(location.hash) }));

window.addEventListener('hashchange', () => useRoute.setState({ route: parseHash(location.hash) }));

export function navigate(r: Route, { replace = false } = {}) {
  const href = hrefFor(r);
  if (replace) {
    history.replaceState(null, '', href);
    useRoute.setState({ route: r });
  } else if (location.hash !== href) location.hash = href;
  else useRoute.setState({ route: r });
}
