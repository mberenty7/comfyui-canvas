#!/usr/bin/env node
// End-to-end check of headless graph runs, and a worked example of an agent
// building a two-stage graph, running it, and inspecting what it made.
//
//   node scripts/mock-comfy.mjs 8189 &              # fake ComfyUI (no GPU needed)
//   COMFY_URL=http://localhost:8189 npm start &
//   node scripts/agent-run-smoke.mjs [canvasUrl] [comfyUrl]

const BASE = process.argv[2] || 'http://localhost:3002';
const COMFY = process.argv[3] || 'http://localhost:8189';
let failures = 0;

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, ...(await res.json()) };
}
const must = (r) => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.data;
};
function check(label, cond, extra) {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}`, extra !== undefined ? JSON.stringify(extra, null, 2).slice(0, 3000) : '');
  }
}
const statuses = (run) => Object.fromEntries(Object.entries(run.nodes).map(([id, n]) => [id, n.status]));
// Only count what this test submits (the mock may have served earlier runs).
let baseline = 0;
const mockPrompts = async () => (await (await fetch(`${COMFY}/_mock/prompts`)).json()).slice(baseline);

console.log(`Run smoke test: canvas ${BASE}, ComfyUI ${COMFY}`);
baseline = (await (await fetch(`${COMFY}/_mock/prompts`)).json()).length;
const project = must(await call('POST', '/api/projects', { name: 'Run smoke test' }));
const P = `/api/projects/${project.id}`;
try {
  const asset = must(await call('POST', `${P}/assets`, { name: 'Crate texture', kind: 'texture' }));
  const A = `${P}/assets/${asset.id}`;
  const G = `${A}/graphs/main`;

  // Stage 1: txt2img ×2. Stage 2: img2img on stage 1's image.
  const { refs } = must(await call('POST', `${G}/ops`, {
    ops: [
      { op: 'addNode', ref: 'p1', type: 'prompt', data: { positive: 'weathered wooden crate, top-down, seamless', negative: 'blurry' } },
      { op: 'addNode', ref: 'w1', type: 'workflow', data: { templateId: 'txt2img', paramValues: { steps: 20 } } },
      { op: 'addNode', ref: 'g1', type: 'generate', data: { count: 2, seedMode: 'increment', baseSeed: 7, outputName: 'crate' } },
      { op: 'addNode', ref: 'p2', type: 'prompt', data: { positive: 'same crate, painted red' } },
      { op: 'addNode', ref: 'w2', type: 'workflow', data: { templateId: 'img2img' } },
      { op: 'addNode', ref: 'g2', type: 'generate', data: { count: 1, seedMode: 'fixed', baseSeed: 1, outputName: 'crate_red' } },
      { op: 'connect', source: '$p1', target: '$w1', targetHandle: 'prompt' },
      { op: 'connect', source: '$w1', target: '$g1' },
      { op: 'connect', source: '$p2', target: '$w2', targetHandle: 'prompt' },
      { op: 'connect', source: '$g1', target: '$w2', targetHandle: 'image' },
      { op: 'connect', source: '$w2', target: '$g2' },
    ],
  }));

  // Dry run: see exactly what would be sent to ComfyUI.
  const dry = must(await call('POST', `${G}/run`, { nodes: [refs.g1], dryRun: true }));
  const dryWf = dry.nodes[refs.g1].workflows?.[0] || {};
  const texts = Object.values(dryWf).filter((n) => n.class_type === 'CLIPTextEncode').map((n) => n.inputs.text);
  check('dry run builds the ComfyUI workflow with the prompt filled in', texts.includes('weathered wooden crate, top-down, seamless') && texts.includes('blurry'), dryWf);
  check('dry run submits nothing', (await mockPrompts()).length === 0);

  // Real run of the whole graph.
  const run1 = must(await call('POST', `${G}/run`, {}));
  check('run succeeded', run1.status === 'succeeded', run1);
  check('3 outputs (2 + 1)', run1.outputs.length === 3, run1.outputs);
  const img = run1.outputDetails[0];
  const bytes = Buffer.from(await (await fetch(BASE + img.url)).arrayBuffer());
  check('output file is served as a PNG', bytes.subarray(1, 4).toString() === 'PNG');
  check('output carries provenance', img.provenance.prompt?.positive?.includes('wooden crate') && img.provenance.seed === 7 && img.provenance.template === 'txt2img', img.provenance);
  check('output has a local path an agent can open', typeof img.path === 'string' && img.path.endsWith('.png'));

  const sent = await mockPrompts();
  const img2img = sent.find((wf) => Object.values(wf).some((n) => n.class_type === 'LoadImage'));
  const loadName = img2img && Object.values(img2img).find((n) => n.class_type === 'LoadImage').inputs.image;
  check('stage-1 image was uploaded and wired into img2img', sent.length === 3 && /^cc_[0-9a-f]+\.png$/.test(loadName || ''), { count: sent.length, loadName });

  // Same graph again: everything comes from cache, nothing is sent to ComfyUI.
  const run2 = must(await call('POST', `${G}/run`, {}));
  check('re-run is fully cached', statuses(run2)[refs.g1] === 'cached' && statuses(run2)[refs.g2] === 'cached', statuses(run2));
  check('cached run sent nothing new', (await mockPrompts()).length === 3);

  // Force stage 1: identical pixels come back, so stage 2 stays cached (content-keyed).
  const run3 = must(await call('POST', `${G}/run`, { force: [refs.g1] }));
  check('forced node re-ran; downstream stayed cached because its input pixels are unchanged', statuses(run3)[refs.g1] === 'done' && statuses(run3)[refs.g2] === 'cached', statuses(run3));

  // Change the stage-1 prompt: both stages recompute.
  must(await call('PATCH', `${G}/nodes/${refs.p1}`, { data: { positive: 'mossy stone crate' } }));
  const run4 = must(await call('POST', `${G}/run`, {}));
  check('prompt edit re-runs both stages', statuses(run4)[refs.g1] === 'done' && statuses(run4)[refs.g2] === 'done', statuses(run4));
  check('run records the graph version it ran', run4.graphVersion > run1.graphVersion);

  // Run only up to stage 1.
  const run5 = must(await call('POST', `${G}/run`, { nodes: [refs.g1] }));
  check('targeted run only touches upstream nodes', !run5.nodes[refs.g2] && run5.nodes[refs.g1].status === 'cached', statuses(run5));

  // Review: approve an output, then filter.
  must(await call('PATCH', `${A}/outputs/${img.id}`, { approved: true, note: 'good base' }));
  const approved = must(await call('GET', `${A}/outputs?approved=true`));
  check('approved outputs filter', approved.length === 1 && approved[0].id === img.id);

  const history = must(await call('GET', `${A}/runs`));
  check('run history lists the runs', history.length === 6, history.map((r) => r.status));

  // Errors an agent can act on.
  const g2 = must(await call('POST', `${A}/graphs`, { id: 'empty' }));
  const noTargets = await call('POST', `${A}/graphs/${g2.id}/run`, {});
  check('empty graph → NO_TARGETS', noTargets.status === 400 && noTargets.error.code === 'NO_TARGETS', noTargets);

  must(await call('DELETE', `${G}/edges/${(await call('GET', G)).data.edges.find((e) => e.target === refs.g1).id}`));
  const unwired = must(await call('POST', `${G}/run`, { nodes: [refs.g1] }));
  check('unwired Generate fails with a clear message', unwired.status === 'failed' && unwired.nodes[refs.g1].error.code === 'MISSING_INPUT', unwired.nodes[refs.g1]);
} finally {
  must(await call('DELETE', P));
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
