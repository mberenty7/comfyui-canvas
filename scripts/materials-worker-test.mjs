#!/usr/bin/env node
// Checks how Nodus copes with a misbehaving material worker, without Python:
// a fake worker sends an unreadable reply, hangs, or crashes. Every request must
// end with a clear error instead of waiting forever, and the next one must work.
//   npm run test:materials-worker
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nodus-fake-worker-'));
// A stand-in for materials/worker.py. Nodus runs `<python> -u <worker.py>`, so point
// MATERIALS_PYTHON at Node and pass this script as the first argument via a wrapper.
const fake = path.join(tmp, 'fake.cjs');
fs.writeFileSync(fake, `
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const r = JSON.parse(line);
  const say = (s) => process.stdout.write(s + '\\n');
  if (r.op === 'describe') return say(JSON.stringify({ id: r.id, ok: true, materials: [{ id: 'm', label: 'M', sliders: [] }] }));
  if (r.material === 'nan') return say('{"id": ' + r.id + ', "ok": true, "image": NaN}');   // what Python's json.dumps writes for NaN
  if (r.material === 'hang') return;                                                     // never answers
  if (r.material === 'crash') process.exit(3);
  say(JSON.stringify({ id: r.id, ok: true, image: Buffer.from('ok').toString('base64') }));
});`);
const root = path.join(tmp, 'root');
fs.mkdirSync(path.join(root, 'materials', 'recipes'), { recursive: true });
fs.mkdirSync(path.join(root, 'materials', 'matlib'), { recursive: true });
fs.writeFileSync(path.join(root, 'materials', 'worker.py'), '# fake');
for (const id of ['m', 'nan', 'hang', 'crash']) fs.writeFileSync(path.join(root, 'materials', 'recipes', `${id}.py`), '#');
fs.writeFileSync(path.join(root, 'materials', 'manifest.json'), JSON.stringify({ materials: ['m', 'nan', 'hang', 'crash'].map((id) => ({ id, label: id, sliders: [] })) }));
// MATERIALS_PYTHON is run as `<it> -u <worker.py>`; this wrapper ignores those and runs the fake.
const wrapper = path.join(tmp, process.platform === 'win32' ? 'py.cmd' : 'py.sh');
fs.writeFileSync(wrapper, process.platform === 'win32' ? `@"${process.execPath}" "${fake}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fake}"\n`, { mode: 0o755 });
process.env.MATERIALS_PYTHON = wrapper;
process.env.MATERIALS_TIMEOUT_MS = '1500';

const { getMaterials } = require('../server/services/materials.js');
const m = getMaterials(root);
let failures = 0;
const check = (label, cond, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? '✓' : '✗'} ${label}`, cond || extra === undefined ? '' : extra);
};
const outcome = (p) => p.then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code, message: e.message }));
const timed = async (p) => {
  const t = Date.now();
  const r = await outcome(p);
  return { ...r, ms: Date.now() - t };
};

console.log('Material worker failure handling');
if (process.platform === 'win32') console.log('  (skipped: the fake-worker wrapper needs a POSIX shell)');
else {
  const nan = await timed(m.preview({ material: 'nan' }));
  check('unreadable reply (NaN) fails clearly instead of hanging', !nan.ok && nan.code === 'MATERIAL_FAILED' && nan.ms < 1000, nan);
  check('the worker still answers afterwards', (await outcome(m.preview({ material: 'm' }))).ok);
  const hang = await timed(m.preview({ material: 'hang' }));
  check('a request that never gets an answer times out', !hang.ok && hang.code === 'MATERIAL_TIMEOUT' && hang.ms < 4000, hang);
  check('a fresh worker answers after the timeout', (await outcome(m.preview({ material: 'm' }))).ok);
  const crash = await timed(m.preview({ material: 'crash' }));
  check('a crashed worker fails the request', !crash.ok && crash.code === 'MATERIALS_WORKER', crash);
  let cancel = false;
  const job = timed(m.cook({ material: 'hang', values: {}, seed: 0, size: '512', dir: tmp }, { isCancelled: () => cancel }));
  setTimeout(() => (cancel = true), 200);
  const c = await job;
  check('cancelling a cook stops it right away', !c.ok && c.code === 'CANCELLED' && c.ms < 1200, c);
}
m.stop();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed` : '\nAll good');
process.exit(failures ? 1 : 0);
