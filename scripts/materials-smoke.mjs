#!/usr/bin/env node
// Checks the Material node end to end: list → preview → build a graph → run →
// cache → maps. Needs the server running and `npm run setup:materials` done once.
//   npm start &   npm run test:materials [canvasUrl]
import fs from 'node:fs';

const BASE = process.argv[2] || 'http://localhost:3002';
let failures = 0;
const check = (label, cond, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}`, cond || extra === undefined ? '' : JSON.stringify(extra).slice(0, 1500));
};
const call = async (method, p, body) => (await fetch(BASE + p, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })).json();
const must = (r) => {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.data;
};
const preview = (b) => fetch(`${BASE}/api/materials/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
/** Width, height, bit depth from a PNG header. */
const png = (file) => {
  const b = fs.readFileSync(file);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), depth: b[24] };
};

console.log('Material node smoke test');
const list = must(await call('GET', '/api/materials'));
check('Python is set up', list.ready, list.help);
if (!list.ready) process.exit(1);
check('materials listed with sliders', list.materials.length >= 2 && list.materials.every((m) => !m.error && m.sliders.length), list.materials);

const a = await preview({ material: 'aged_brick', quality: 1 });
const b = await preview({ material: 'aged_brick', values: { moss: 1 }, quality: 1 });
const [ab, bb] = [Buffer.from(await a.arrayBuffer()), Buffer.from(await b.arrayBuffer())];
check('previews are images and sliders change them', a.headers.get('content-type') === 'image/jpeg' && !ab.equals(bb));
check('unknown material refused', (await preview({ material: '../worker' })).status === 400);

const m3 = must(await call('POST', '/api/materials/maps', { material: 'heather_knit', size: 512 }));
check('3D view gets four maps and cloth shading', ['color', 'normal', 'orm', 'height'].every((k) => Buffer.from(m3.maps[k], 'base64').readUInt16BE(0) === 0xffd8) && m3.displacement > 0 && m3.shading.kind === 'fabric' && !m3.maps.opacity, m3.shading);
const m4 = must(await call('POST', '/api/materials/maps', { material: 'burlap', size: 512 }));
check('open weave comes with an opacity map', !!m4.maps.opacity);

const project = must(await call('POST', '/api/projects', { name: 'material smoke test' }));
try {
  const asset = must(await call('POST', `/api/projects/${project.id}/assets`, { name: 'brick', kind: 'texture' }));
  const A = `/api/projects/${project.id}/assets/${asset.id}`;
  const G = `${A}/graphs/main`;
  must(await call('POST', `${G}/ops`, { ops: [{ op: 'addNode', ref: 'm', type: 'material', data: { material: 'aged_brick', values: { moss: 0.6 }, size: '512' } }] }));
  const node = async () => must(await call('GET', `${G}?view=raw`)).nodes[0];
  const id = (await node()).id;
  const patch = (data) => call('PATCH', `${G}/nodes/${id}`, { data });
  must(await patch({ values: { wear: 0.9 } }));
  check('slider edits merge', JSON.stringify((await node()).data.values) === '{"moss":0.6,"wear":0.9}', await node());
  must(await patch({ values: { wear: null } }));
  check('null resets a slider', JSON.stringify((await node()).data.values) === '{"moss":0.6}');
  const bad = await patch({ values: { glitter: 1 } });
  check('unknown slider refused, with the valid ones listed', !bad.ok && bad.error.details.sliders.length === 9, bad);
  check('out-of-range value refused', !(await patch({ values: { moss: 5 } })).ok);

  const r1 = must(await call('POST', `${G}/run`, {}));
  check('run succeeds', r1.status === 'succeeded', r1);
  const out = Object.fromEntries(r1.outputDetails.map((o) => [o.provenance.socket, o]));
  check('six named maps', ['basecolor', 'normal', 'height', 'orm', 'opacity', 'preview'].every((k) => out[k]?.file.includes(k)), Object.keys(out));
  check('height is a 512px 16-bit PNG', JSON.stringify(png(out.height.path)) === '{"w":512,"h":512,"depth":16}', png(out.height.path));
  check('provenance records sliders and displacement', out.orm.provenance.values.moss === 0.6 && out.orm.provenance.displacement > 0, out.orm.provenance);
  const th = await fetch(`${BASE}${out.normal.url}?w=256`);
  const thumb = Buffer.from(await th.arrayBuffer());
  check(`thumbnails are small WebP (${(thumb.length / 1024).toFixed(0)} KB vs ${(fs.statSync(out.normal.path).size / 1024).toFixed(0)} KB)`, th.headers.get('content-type') === 'image/webp' && thumb.length < fs.statSync(out.normal.path).size / 4, th.headers.get('content-type'));
  check('output files may be kept by the browser', /immutable/.test((await fetch(`${BASE}${out.normal.url}`)).headers.get('cache-control') || ''));
  const r2 = must(await call('POST', `${G}/run`, {}));
  check('same settings reuse the result', r2.nodes[id].status === 'cached', r2.nodes);
  must(await patch({ material: 'fluvial_rock' }));
  check('changing material resets sliders', JSON.stringify((await node()).data.values) === '{}');

  // Big cooks run in their own worker: previews stay quick meanwhile, and Cancel stops them.
  must(await patch({ size: '4096', seed: 4242 }));
  const big = must(await call('POST', `${G}/run`, { wait: false }));
  await new Promise((r) => setTimeout(r, 1500));
  const t0 = Date.now();
  const during = await preview({ material: 'aged_brick', values: { moss: 0.3 }, quality: 1 });
  const previewMs = Date.now() - t0;
  const stillCooking = must(await call('GET', `${A}/runs/${big.id}`)).status === 'running';
  check(`preview answers while a 4096 px cook runs (${(previewMs / 1000).toFixed(1)}s)`, during.ok && stillCooking && previewMs < 20000, { previewMs, stillCooking });
  const t1 = Date.now();
  must(await call('POST', `${A}/runs/${big.id}/cancel`));
  let rec;
  for (let i = 0; i < 40; i++) {
    rec = must(await call('GET', `${A}/runs/${big.id}`));
    if (rec.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check(`Cancel stops the cook (${((Date.now() - t1) / 1000).toFixed(1)}s)`, rec.status === 'cancelled' && Date.now() - t1 < 10000, rec.status);
  must(await patch({ size: '512', seed: 0 }));

  // A 16-bit height map going into ComfyUI is sent as 8-bit (LoadImage would clip 16-bit).
  const COMFY = process.argv[3] || 'http://localhost:8189';
  const mock = await fetch(`${COMFY}/_mock/prompts`).then((r) => (r.ok ? r.json() : null), () => null);
  if (!mock) console.log('  – skipped the ComfyUI upload check (needs npm run mock:comfy and COMFY_URL pointing at it)');
  else {
    const before = mock.length;
    const ops = must(await call('POST', `${G}/ops`, { ops: [
      { op: 'addNode', ref: 'p', type: 'prompt', data: { positive: 'stone wall' } },
      { op: 'addNode', ref: 'w', type: 'workflow', data: { templateId: 'img2img' } },
      { op: 'addNode', ref: 'g', type: 'generate', data: { count: 1, seedMode: 'fixed', baseSeed: 1 } },
      { op: 'connect', source: '$p', target: '$w', targetHandle: 'prompt' },
      { op: 'connect', source: id, sourceHandle: 'height', target: '$w', targetHandle: 'image' },
      { op: 'connect', source: '$w', target: '$g' },
    ] }));
    const r3 = must(await call('POST', `${G}/run`, { nodes: [ops.refs.g] }));
    const sent = (await (await fetch(`${COMFY}/_mock/prompts`)).json()).slice(before).pop();
    const loader = sent && Object.values(sent).find((n) => n.class_type === 'LoadImage');
    const up = loader && Buffer.from(await (await fetch(`${COMFY}/view?type=input&filename=${encodeURIComponent(loader.inputs.image)}`)).arrayBuffer());
    check('height map reaches ComfyUI as an 8-bit image', r3.status === 'succeeded' && up && up[24] === 8, { status: r3.status, depth: up?.[24] });
  }
} finally {
  await call('DELETE', `/api/projects/${project.id}`);
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll good');
process.exit(failures ? 1 : 0);
