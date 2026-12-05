#!/usr/bin/env node
// End-to-end check of generic nodes (comfy + agent) — and a worked example of
// an agent composing its own nodes. Needs the mock ComfyUI; uses the mock agent
// (scripts/mock-agent.mjs) in place of Claude Code, and restores your agent
// config afterwards.
//   npm run mock:comfy &   COMFY_URL=http://localhost:8189 npm start &
//   node scripts/generic-nodes-smoke.mjs [canvasUrl]

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://localhost:3002';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const call = async (method, p, body) => {
  const res = await fetch(BASE + p, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, ...(await res.json()) };
};
const must = (r) => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}${r.error.details ? ` ${JSON.stringify(r.error.details)}` : ''}`);
  return r.data;
};
const check = (label, cond, extra) => {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}`, extra !== undefined ? JSON.stringify(extra, null, 1).slice(0, 2500) : '');
  }
};
const st = (run) => Object.fromEntries(Object.entries(run.nodes).map(([id, n]) => [id, n.status]));

console.log('Generic nodes smoke test');
const savedConfig = await (await fetch(`${BASE}/api/config`)).json();
const setAgent = (agent) => fetch(`${BASE}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent }) });
await setAgent({ command: process.execPath, args: [path.join(REPO, 'scripts/mock-agent.mjs')], mcpServers: {} });

const project = must(await call('POST', '/api/projects', { name: 'Generic nodes test' }));
const P = `/api/projects/${project.id}`;
try {
  const asset = must(await call('POST', `${P}/assets`, { name: 'Crate', kind: 'prop' }));
  const A = `${P}/assets/${asset.id}`;
  const G = `${A}/graphs/main`;

  // 1. An agent turns a ComfyUI workflow into a node.
  const tpl = must(await call('GET', '/api/templates/txt2img'));
  const draft = must(await call('POST', '/api/comfy/infer-node', { workflow: tpl.workflow, label: 'SDXL txt2img' }));
  check('infer-node drafts sockets and settings from a workflow', draft.data.inputs.some((i) => i.name === 'prompt') && draft.data.settings.some((s) => s.type === 'seed') && draft.data.outputs[0].type === 'image', draft);
  const insp = must(await call('POST', '/api/comfy/inspect', { workflow: tpl.workflow }));
  check('inspect: workflow runs on this ComfyUI, lists checkpoints', insp.missingClasses.length === 0 && insp.checkpoints.length > 0, insp);
  const insp2 = must(await call('POST', '/api/comfy/inspect', { workflow: { 1: { class_type: 'SomeCustomNode', inputs: {} } } }));
  check('inspect flags node classes ComfyUI does not have', insp2.missingClasses[0] === 'SomeCustomNode', insp2);
  const ui = await call('POST', '/api/comfy/infer-node', { workflow: { nodes: [], links: [] } });
  check('UI-format workflow refused with a how-to', !ui.ok && ui.error.code === 'UI_FORMAT', ui);

  // 2. Compose: prompt → comfy node (2 variations) → agent node (image → 3D).
  const built = must(await call('POST', `${G}/ops`, {
    ops: [
      { op: 'addNode', ref: 'p', type: 'prompt', data: { positive: 'weathered wooden crate, product shot' } },
      { op: 'addNode', ref: 'c', type: 'comfy', data: { ...draft.data, count: 2, values: { steps: 20 } } },
      {
        op: 'addNode',
        ref: 'a',
        type: 'agent',
        data: {
          label: 'Image to 3D',
          prompt: 'Model this crate in Blender as a low-poly game prop. Match proportions and colour.',
          tools: [],
          inputs: [{ name: 'reference', type: 'image' }],
          outputs: [{ name: 'model', type: 'mesh' }, { name: 'preview', type: 'image' }],
          limits: { maxRevisions: 3, timeLimitSec: 120 },
        },
      },
      { op: 'connect', source: '$p', target: '$c', targetHandle: 'prompt' },
      { op: 'connect', source: '$c', sourceHandle: 'images', target: '$a', targetHandle: 'reference' },
    ],
  }));
  const { c, a } = built.refs;
  const text = await (await fetch(`${BASE}${G}?view=text`)).text();
  console.log(text.replace(/^/gm, '      '));
  check('text view shows node signatures', text.includes('comfy<SDXL txt2img>(prompt:text') && text.includes('agent<Image to 3D>(reference:image) -> (model:mesh, preview:image)'), text);

  const bad = await call('POST', `${G}/edges`, { source: a, sourceHandle: 'model', target: c, targetHandle: 'prompt' });
  check('socket types enforced (mesh → text refused)', !bad.ok && bad.error.code === 'TYPE_MISMATCH', bad);

  // 3. Run the whole chain.
  const run = must(await call('POST', `${G}/run`, {}));
  check('run succeeded', run.status === 'succeeded', run);
  const an = run.nodes[a];
  check('agent: limit enforced (3 revisions kept, 4th refused)', an.agent?.revisions === 3 && an.agent.finished === true, an);
  const outs = run.outputDetails;
  check('comfy produced 2 images', outs.filter((o) => o.provenance.nodeId === c).length === 2);
  check('every revision saved as outputs with notes + scores', outs.filter((o) => o.provenance.kind === 'agent' && o.provenance.revision).length === 6 && outs.some((o) => o.provenance.note?.includes('attempt 3')), outs.map((o) => o.provenance));
  check('finishing with already-submitted files adds no duplicates', outs.filter((o) => o.provenance.nodeId === a).length === 6, outs.filter((o) => o.provenance.nodeId === a).length);
  check('a mesh output exists', outs.some((o) => o.kind === 'mesh' && o.provenance.nodeId === a));

  // 4. Rerun: both nodes come from cache.
  const run2 = must(await call('POST', `${G}/run`, {}));
  check('rerun is cached (no new ComfyUI call, no new agent)', st(run2)[c] === 'cached' && st(run2)[a] === 'cached', st(run2));

  // 5. test_node: run the agent alone on a different image.
  const otherImg = outs.find((o) => o.provenance.nodeId === c && o.provenance.seed !== run.outputDetails[0].provenance.seed) || outs[1];
  const t = must(await call('POST', `${G}/run`, { nodes: [a], inputs: { reference: { outputId: otherImg.id } } }));
  check('test a node with sample inputs (upstream skipped)', t.status === 'succeeded' && !t.nodes[c] && t.nodes[a].status === 'done', st(t));

  // 6. Errors an agent can act on.
  must(await call('PATCH', `${G}/nodes/${a}`, { data: { tools: ['blender'] } }));
  const noTool = must(await call('POST', `${G}/run`, { nodes: [a], force: [a] }));
  check('unconfigured tool server → clear error', noTool.nodes[a].error?.code === 'UNKNOWN_TOOL', noTool.nodes[a]);
  must(await call('PATCH', `${G}/nodes/${a}`, { data: { tools: [] } }));

  const lim = await call('PATCH', `${G}/nodes/${a}`, { data: { limits: { maxRevisions: 99 } } });
  check('limits validated', !lim.ok && lim.error.code === 'BAD_VALUE', lim);

  // 7. Time limit: a slow agent is stopped and its best revision kept.
  await setAgent({ command: process.execPath, args: [path.join(REPO, 'scripts/mock-agent.mjs')], extraArgs: ['--mock-delay', '9000'], mcpServers: {} });
  must(await call('PATCH', `${G}/nodes/${a}`, { data: { limits: { maxRevisions: 20, timeLimitSec: 20 } } }));
  const t0 = Date.now();
  const slow = must(await call('POST', `${G}/run`, { nodes: [a], force: [a] }));
  const secs = Math.round((Date.now() - t0) / 1000);
  check(`time limit stops the agent (${secs}s) and keeps its best revision`, slow.nodes[a].agent?.timedOut === true && slow.nodes[a].status === 'done' && secs < 60, slow.nodes[a]);

  // 8. An agent that hangs is stopped at the deadline (+20 s grace); its revision is kept.
  await setAgent({ command: process.execPath, args: [path.join(REPO, 'scripts/mock-agent.mjs')], extraArgs: ['--mock-hang'], mcpServers: {} });
  const t1 = Date.now();
  const hung = must(await call('POST', `${G}/run`, { nodes: [a], force: [a] }));
  const secs1 = Math.round((Date.now() - t1) / 1000);
  check(`hung agent force-stopped (${secs1}s), first revision used`, hung.nodes[a].agent?.timedOut === true && hung.nodes[a].agent.revisions === 1 && hung.nodes[a].status === 'done' && secs1 < 70, hung.nodes[a]);
} finally {
  await setAgent(savedConfig.agent || {});
  must(await call('DELETE', P));
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
