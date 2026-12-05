#!/usr/bin/env node
// End-to-end check of the agent API, and a worked example of using it.
// Usage: node scripts/agent-api-smoke.mjs [baseUrl]   (default http://localhost:3002)
// Creates a throwaway project, builds a small graph, checks the error paths,
// then deletes the project.

const BASE = process.argv[2] || process.env.NODUS_URL || process.env.CANVAS_URL || 'http://localhost:3002';
let failures = 0;

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, ...json };
}

function check(label, cond, extra) {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}`, extra !== undefined ? JSON.stringify(extra, null, 2) : '');
  }
}

const must = (r) => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.data;
};

console.log(`Agent API smoke test against ${BASE}`);

const cat = must(await call('GET', '/api/catalog'));
check('catalog lists node types', cat.nodeTypes.some((t) => t.type === 'workflow'));

const project = must(await call('POST', '/api/projects', { name: 'Smoke test' }));
const P = `/api/projects/${project.id}`;
try {
  const asset = must(await call('POST', `${P}/assets`, { name: 'Hero sword', kind: 'prop', tags: ['weapon'] }));
  check('asset has tracker fields', asset.status === 'draft' && asset.kind === 'prop' && asset.graphs.main);
  const A = `${P}/assets/${asset.id}`;
  const G = `${A}/graphs/main`;

  // Build a graph in one atomic batch, wiring by ref.
  const built = must(await call('POST', `${G}/ops`, {
    ops: [
      { op: 'addNode', ref: 'p', type: 'prompt', data: { positive: 'an ornate sword, studio lighting' } },
      { op: 'addNode', ref: 'w', type: 'workflow', data: { templateId: 'txt2img' } },
      { op: 'addNode', ref: 'gen', type: 'generate', data: { count: 2, seedMode: 'fixed', baseSeed: 42 } },
      { op: 'connect', source: '$p', target: '$w', targetHandle: 'prompt' },
      { op: 'connect', source: '$w', target: '$gen' },
    ],
  }));
  check('batch built 3 nodes + 2 edges', built.results.length === 5 && built.version === 2, built);

  const graph = must(await call('GET', G));
  const wf = graph.nodes.find((n) => n.type === 'workflow');
  check('workflow input shows its wire', wf.inputs.find((i) => i.handle === 'prompt')?.connectedFrom[0] === built.refs.p, wf.inputs);

  const text = await (await fetch(`${BASE}${G}?view=text`)).text();
  console.log(text.replace(/^/gm, '      '));
  check('text view lists nodes upstream-first', text.indexOf(built.refs.p) < text.indexOf(`${built.refs.w} =`) && text.includes(`workflow=${built.refs.w}`), text);

  // Single-node edits.
  const patched = await call('PATCH', `${G}/nodes/${built.refs.gen}`, { data: { count: 4 } });
  check('patch a setting', patched.ok && patched.data.node.data.count === 4, patched);

  const bad = await call('PATCH', `${G}/nodes/${built.refs.gen}`, { data: { count: 999 } });
  check('out-of-range setting refused', !bad.ok && bad.error.code === 'BAD_SETTING', bad);

  const internal = await call('PATCH', `${G}/nodes/${built.refs.gen}`, { data: { connectedWorkflow: {} } });
  check('internal field refused', !internal.ok && internal.error.code === 'INTERNAL_FIELD', internal);

  const mismatch = await call('POST', `${G}/edges`, { source: built.refs.p, target: built.refs.gen });
  check('prompt → generate refused (TYPE_MISMATCH)', !mismatch.ok && mismatch.error.code === 'TYPE_MISMATCH', mismatch);

  const stale = await call('POST', `${G}/nodes`, { type: 'note', expectedVersion: 1 });
  check('stale expectedVersion refused (409)', stale.status === 409 && stale.error.code === 'STALE', stale);

  const atomic = await call('POST', `${G}/ops`, {
    ops: [
      { op: 'addNode', type: 'note' },
      { op: 'addNode', type: 'nope' },
    ],
  });
  const after = must(await call('GET', `${G}?view=raw`));
  check('failed batch changes nothing', !atomic.ok && after.nodes.length === 3, atomic);

  // Re-wiring an occupied input replaces the old wire.
  const p2 = must(await call('POST', `${G}/nodes`, { type: 'prompt', data: { positive: 'a rusty sword' } }));
  const rewire = must(await call('POST', `${G}/edges`, { source: p2.node.id, target: built.refs.w, targetHandle: 'prompt' }));
  check('rewire replaces old edge', rewire.replaced.length === 1, rewire);

  const del = must(await call('DELETE', `${G}/nodes/${built.refs.w}`));
  check('deleting a node removes its edges', del.deletedEdges === 2, del);

  const tracked = must(await call('PATCH', A, { status: 'review', tags: ['weapon', 'hero'] }));
  check('asset status updated', tracked.status === 'review');
  const filtered = must(await call('GET', `${P}?status=review&tag=hero`));
  check('project filters by status/tag', filtered.assets.length === 1);
} finally {
  must(await call('DELETE', P));
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
