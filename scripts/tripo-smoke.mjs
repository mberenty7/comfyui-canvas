#!/usr/bin/env node
// End-to-end check of the direct Tripo node (image → 3D through Tripo's own API),
// against a fake Tripo (scripts/mock-tripo.mjs, started here on :8190 unless one
// is already running). Needs the canvas server and the mock ComfyUI:
//   npm run mock:comfy &   COMFY_URL=http://localhost:8189 npm start &
//   npm run test:tripo [canvasUrl]
// Your Tripo settings (key, base URL) are restored afterwards: the server never
// returns keys, so a key saved in config.json is read from that file (this script
// runs next to the server). If TRIPO_API_KEY is set for the server, it wins over
// anything set here, so the checks that need a specific (fake) key are skipped.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://localhost:3002';
const MOCK_PORT = Number(process.env.MOCK_TRIPO_PORT || 8190);
const MOCK = `http://localhost:${MOCK_PORT}`;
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
const mock = async (p, body) => (await fetch(MOCK + p, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined })).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('Tripo node smoke test');

// Start the fake Tripo unless one is already up.
let mockProc = null;
try {
  await mock('/_mock/reset', {});
} catch {
  mockProc = spawn(process.execPath, [path.join(REPO, 'scripts/mock-tripo.mjs'), String(MOCK_PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    try {
      await mock('/_mock/reset', {});
      break;
    } catch {
      /* not up yet */
    }
  }
}

const saved = await (await fetch(`${BASE}/api/config`)).json();
const setConfig = (c) => fetch(`${BASE}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c) });
const keyStatus = saved.secrets?.tripoApiKey || { set: false, source: null };
const envKey = keyStatus.source === 'env';
let fileKey = null;
if (keyStatus.source === 'file') {
  try {
    fileKey = JSON.parse(fs.readFileSync(path.join(REPO, 'config.json'), 'utf8')).tripoApiKey || null;
  } catch {
    /* not readable */
  }
  if (!fileKey) {
    console.log('A Tripo key is saved on this server but config.json is not readable from here, so it could not be restored afterwards. Run this next to the server.');
    process.exit(1);
  }
}
// null clears a key (keys are write-only); '' keeps it.
const restore = { tripoApiKey: fileKey ?? null, tripoBaseUrl: saved.tripoBaseUrl ?? '', tripoPollMs: saved.tripoPollMs ?? '', tripoTimeoutSec: saved.tripoTimeoutSec ?? '' };
if (envKey) console.log('  (TRIPO_API_KEY is set for the server: key-specific error checks are skipped)');
await setConfig({ tripoApiKey: 'tsk_test', tripoBaseUrl: `${MOCK}/v3`, tripoPollMs: 150, tripoTimeoutSec: 60 });

const project = must(await call('POST', '/api/projects', { name: 'Tripo test' }));
const P = `/api/projects/${project.id}`;
try {
  const asset = must(await call('POST', `${P}/assets`, { name: 'Barrel', kind: 'prop' }));
  const A = `${P}/assets/${asset.id}`;
  const G = `${A}/graphs/main`;

  // 0. Catalog + key check.
  const cat = must(await call('GET', '/api/catalog'));
  const decl = cat.nodeTypes.find((t) => t.type === 'tripo');
  check('catalog declares tripo (3D): image in, model + preview out', decl?.category === '3D' && decl.inputs[0].handle === 'image' && decl.outputs.map((o) => `${o.handle}:${o.provides}`).join() === 'model:model,preview:image', decl);
  check('catalog lists Tripo options with defaults and limits', ['model', 'texture', 'pbr', 'texture_quality', 'face_limit', 'quad', 'smart_low_poly', 'orientation', 'model_seed'].every((n) => decl.settings.some((s) => s.name === n)) && decl.settings.find((s) => s.name === 'model').options.includes('v3.1-20260211'), decl.settings.map((s) => s.name));
  const bal = await call('GET', '/api/tripo/balance');
  check('key check: GET /api/tripo/balance', bal.ok && bal.data.balance === 10000, bal);

  // 1. Build prompt → workflow → generate → tripo (+ a viewer on the mesh).
  const built = must(await call('POST', `${G}/ops`, {
    ops: [
      { op: 'addNode', ref: 'p', type: 'prompt', data: { positive: 'a wooden barrel, game prop, white background' } },
      { op: 'addNode', ref: 'w', type: 'workflow', data: { templateId: 'txt2img' } },
      { op: 'addNode', ref: 'g', type: 'generate', data: { count: 1, seedMode: 'fixed', baseSeed: 7 } },
      { op: 'addNode', ref: 't', type: 'tripo', data: { label: 'Barrel 3D', texture_quality: 'detailed', face_limit: 20000 } },
      { op: 'addNode', ref: 'v', type: 'viewer' },
      { op: 'connect', source: '$p', target: '$w', targetHandle: 'prompt' },
      { op: 'connect', source: '$w', target: '$g' },
      { op: 'connect', source: '$g', target: '$t' },
      { op: 'connect', source: '$t', sourceHandle: 'model', target: '$v' },
    ],
  }));
  const { g, t } = built.refs;
  const node = must(await call('GET', `${G}/nodes/${t}`));
  check('new tripo node gets fixed random seeds (reproducible recipe)', Number.isInteger(node.data.model_seed) && node.data.model_seed >= 0 && Number.isInteger(node.data.texture_seed), node.data);
  const text = await (await fetch(`${BASE}${G}?view=text`)).text();
  console.log(text.replace(/^/gm, '      '));
  check('text view shows the tripo node and its wires', /tripo\(image=n_\w+, label="Barrel 3D", texture_quality="detailed", face_limit=20000/.test(text) && /viewer\(model=n_\w+\.model\)/.test(text), text);

  const wfImg = must(await call('POST', `${G}/ops`, { ops: [{ op: 'addNode', ref: 'w2', type: 'workflow', data: { templateId: 'img2img' } }] })).refs.w2;
  const meshToImage = await call('POST', `${G}/edges`, { source: t, sourceHandle: 'model', target: wfImg, targetHandle: 'image' });
  check('socket types enforced (tripo.model → image input refused)', !meshToImage.ok && meshToImage.error.code === 'TYPE_MISMATCH', meshToImage);
  const previewToImage = await call('POST', `${G}/edges`, { source: t, sourceHandle: 'preview', target: wfImg, targetHandle: 'image' });
  check('tripo.preview feeds an image input', previewToImage.ok, previewToImage);
  must(await call('POST', `${G}/ops`, { ops: [{ op: 'deleteNode', id: wfImg }] }));

  const badSetting = await call('PATCH', `${G}/nodes/${t}`, { data: { texture_quality: 'ultra' } });
  check('settings validated (bad enum refused with options)', !badSetting.ok && badSetting.error.code === 'BAD_SETTING', badSetting);

  // 2. Dry run: the exact Tripo request, nothing spent.
  const dry = must(await call('POST', `${G}/run`, { nodes: [t], dryRun: true }));
  const req = dry.nodes[t].tripoRequest;
  check('dry run shows the Tripo request without creating a task', req?.url.endsWith('/v3/generation/image-to-model') && req.body.model === 'v3.1-20260211' && req.body.texture_quality === 'detailed' && req.body.face_limit === 20000 && !('texture' in req.body) && (await mock('/_mock/tasks')).length === 0, req);

  // 3. Real run (against the mock).
  const run = must(await call('POST', `${G}/run`, {}));
  check('run succeeded (generate + tripo)', run.status === 'succeeded' && run.nodes[g].status === 'done' && run.nodes[t].status === 'done', run.nodes);
  const outs = run.outputDetails.filter((o) => o.provenance.nodeId === t);
  const meshOut = outs.find((o) => o.kind === 'mesh');
  const prevOut = outs.find((o) => o.kind === 'image');
  check('tripo produced a .glb mesh and a preview image', meshOut?.file.endsWith('.glb') && prevOut?.provenance.socket === 'preview' && meshOut.provenance.socket === 'model', outs);
  const tasks = await mock('/_mock/tasks');
  const pv = meshOut?.provenance || {};
  check('provenance: task id, model, options, seeds, input fingerprint, credits', pv.kind === 'tripo' && pv.taskId === tasks[0]?.task_id && pv.model === 'v3.1-20260211' && pv.options.face_limit === 20000 && pv.seed === node.data.model_seed && /^file:/.test(pv.inputs?.image) && pv.credits === 40 && pv.currency === 'CNY' && pv.filesExpireAt, pv);
  check('task sent an uploaded file_token as input, with the seeds', /^file_/.test(tasks[0]?.body.input) && tasks[0].body.model_seed === node.data.model_seed && tasks[0].body.texture_seed === node.data.texture_seed, tasks[0]);
  check('run cost reports Tripo credits', run.cost.credits === 40 && run.cost.tripo?.credits === 40 && run.cost.tripo.amount === 2.8, run.cost);
  check('run record keeps the task id on the node', run.nodes[t].tripo?.taskId === tasks[0]?.task_id && run.nodes[t].tripo.status === 'success', run.nodes[t].tripo);
  const glbRes = await fetch(BASE + meshOut.url);
  const glbBytes = Buffer.from(await glbRes.arrayBuffer());
  check('mesh is served and is a binary glTF', glbRes.ok && glbBytes.subarray(0, 4).toString() === 'glTF', glbRes.status);
  const sheet = await fetch(`${BASE}${A}/contact-sheet?run=${run.id}`);
  check('contact sheet includes the tripo outputs', sheet.ok && JSON.parse(sheet.headers.get('x-legend')).some((l) => l.id === meshOut.id && l.kind === 'mesh'), sheet.headers.get('x-legend'));

  // 4. Rerun: cached, no new task.
  const run2 = must(await call('POST', `${G}/run`, {}));
  check('rerun is cached (no new Tripo task, no cost)', run2.nodes[t].status === 'cached' && (await mock('/_mock/tasks')).length === 1 && !run2.cost.tripo, { node: run2.nodes[t], cost: run2.cost });

  // 5. Change an option → only tripo re-runs.
  must(await call('PATCH', `${G}/nodes/${t}`, { data: { quad: true, face_limit: 8000 } }));
  const run3 = must(await call('POST', `${G}/run`, {}));
  const t3 = (await mock('/_mock/tasks'))[1];
  check('changed option → new task, generate stays cached', run3.nodes[g].status === 'cached' && run3.nodes[t].status === 'done' && t3?.body.quad === true && t3.body.face_limit === 8000, { nodes: run3.nodes, t3 });
  check('quad output saved as .fbx', run3.outputDetails.some((o) => o.provenance.nodeId === t && o.file.endsWith('.fbx')), run3.outputDetails.map((o) => o.file));

  // 6. test_node with an uploaded image.
  const outputImage = run.outputDetails.find((o) => o.provenance.nodeId === g);
  const tn = must(await call('POST', `${G}/run`, { nodes: [t], inputs: { image: { outputId: outputImage.id } }, force: [t] }));
  check('test_node: tripo alone on a given image', tn.status === 'succeeded' && !tn.nodes[g] && tn.nodes[t].status === 'done', tn.nodes);

  // 7. Errors.
  must(await call('PATCH', `${G}/nodes/${t}`, { data: { quad: false, face_limit: 0, generate_parts: true } }));
  const nTasks = (await mock('/_mock/tasks')).length;
  const combo = must(await call('POST', `${G}/run`, { nodes: [t] }));
  check('bad option combination refused before paying', combo.nodes[t].error?.code === 'TRIPO_BAD_OPTIONS' && /generate_parts/.test(combo.nodes[t].error.message) && (await mock('/_mock/tasks')).length === nTasks, combo.nodes[t]);
  must(await call('PATCH', `${G}/nodes/${t}`, { data: { generate_parts: false } }));

  if (!envKey) {
  await setConfig({ tripoApiKey: null });
  const noKey = must(await call('POST', `${G}/run`, { nodes: [t], force: [t] }));
  check('no key → TRIPO_NO_KEY with how to set it', noKey.status === 'failed' && noKey.nodes[t].error?.code === 'TRIPO_NO_KEY' && /tripoApiKey/.test(noKey.nodes[t].error.message), noKey.nodes[t]);
  const noKeyBal = await call('GET', '/api/tripo/balance');
  check('balance check without a key says so', !noKeyBal.ok && noKeyBal.error.code === 'TRIPO_NO_KEY', noKeyBal);

  await setConfig({ tripoApiKey: 'tsk_bad' });
  const auth = must(await call('POST', `${G}/run`, { nodes: [t], force: [t] }));
  check('rejected key → TRIPO_AUTH', auth.nodes[t].error?.code === 'TRIPO_AUTH', auth.nodes[t]);

  await setConfig({ tripoApiKey: 'tsk_broke' });
  const broke = must(await call('POST', `${G}/run`, { nodes: [t], force: [t] }));
  check('insufficient balance → TRIPO_INSUFFICIENT_BALANCE with the balance', broke.nodes[t].error?.code === 'TRIPO_INSUFFICIENT_BALANCE' && /balance 3 credits/.test(broke.nodes[t].error.message) && broke.nodes[t].error.details?.tripoCode === 2010, broke.nodes[t]);

  await setConfig({ tripoApiKey: 'tsk_busy' });
  const busy = must(await call('POST', `${G}/run`, { nodes: [t], force: [t] }));
  check('concurrency limit → retried with Retry-After, then TRIPO_RATE_LIMITED', busy.nodes[t].error?.code === 'TRIPO_RATE_LIMITED' && busy.nodes[t].ms >= 2500, busy.nodes[t]);
  await setConfig({ tripoApiKey: 'tsk_test' });
  }

  await mock('/_mock/fail-next', { error_code: 2007, error_message: 'could not reconstruct the object' });
  const failed = must(await call('POST', `${G}/run`, { nodes: [t], force: [t] }));
  check('failed task → TRIPO_TASK_FAILED with Tripo’s reason', failed.nodes[t].error?.code === 'TRIPO_TASK_FAILED' && /could not reconstruct/.test(failed.nodes[t].error.message), failed.nodes[t]);

  must(await call('POST', `${G}/ops`, { ops: [{ op: 'addNode', ref: 'lone', type: 'tripo' }] }));
  const lone = (await call('GET', G)).data.nodes.find((n) => n.type === 'tripo' && n.id !== t).id;
  const noImg = must(await call('POST', `${G}/run`, { nodes: [lone] }));
  check('no image connected → MISSING_INPUT', noImg.nodes[lone].error?.code === 'MISSING_INPUT', noImg.nodes[lone]);
  must(await call('POST', `${G}/ops`, { ops: [{ op: 'deleteNode', id: lone }] }));

  // 8. Cancel mid-task, then rerun: the paid task is picked up, not created again.
  await mock('/_mock/delay', { ms: 4000 });
  must(await call('PATCH', `${G}/nodes/${t}`, { data: { texture: false, pbr: false } }));
  const before = (await mock('/_mock/tasks')).length;
  const slow = await call('POST', `${G}/run`, { nodes: [t], wait: false });
  const rid = slow.data.id;
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    const r = must(await call('GET', `${A}/runs/${rid}`));
    if (r.nodes[t]?.tripo?.taskId) break;
  }
  must(await call('POST', `${A}/runs/${rid}/cancel`));
  let cancelled;
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    cancelled = must(await call('GET', `${A}/runs/${rid}`));
    if (cancelled.status !== 'running') break;
  }
  check('cancel stops waiting and says the task keeps running on Tripo', cancelled.status === 'cancelled' && /run the node again/.test(cancelled.nodes[t].error?.message || ''), cancelled.nodes[t]);
  const resumed = must(await call('POST', `${G}/run`, { nodes: [t] }));
  check('rerun resumes the same paid task (no second task)', resumed.status === 'succeeded' && resumed.nodes[t].tripo?.resumed && (await mock('/_mock/tasks')).length === before + 1 && resumed.nodes[t].tripo.taskId === cancelled.nodes[t].tripo.taskId, { node: resumed.nodes[t], tasks: (await mock('/_mock/tasks')).length - before });
  const untextured = (await mock('/_mock/tasks')).at(-1).body;
  check('texture/pbr off sent explicitly', untextured.texture === false && untextured.pbr === false, untextured);
  await mock('/_mock/delay', { ms: 600 });
} finally {
  await setConfig(restore);
  await call('DELETE', P);
  if (mockProc) mockProc.kill();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
