#!/usr/bin/env node
// Sets up Python for the Material node: makes materials/.venv, installs its few
// packages there (nothing else on the computer changes), and makes a test texture.
//   npm run setup:materials            (safe to run again after an update)
//   PYTHON=C:\path\python.exe npm run setup:materials     to choose the Python
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'materials');
const win = process.platform === 'win32';
const venv = path.join(dir, '.venv');
const py = path.join(venv, win ? 'Scripts/python.exe' : 'bin/python');
const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit' }).status === 0;
const die = (m) => {
  console.error(`\nSTOP: ${m}`);
  process.exit(1);
};

if (!fs.existsSync(py)) {
  const options = process.env.PYTHON ? [[process.env.PYTHON]] : win ? [['py', '-3.13'], ['py', '-3.12'], ['py', '-3.11'], ['py', '-3.10'], ['py', '-3'], ['python']] : [['python3'], ['python']];
  const found = options.find(([c, ...a]) => spawnSync(c, [...a, '-c', 'import sys,venv; sys.exit(sys.version_info < (3, 10))'], { stdio: 'ignore' }).status === 0);
  if (!found) die('no Python 3.10 or newer found. Install one from https://www.python.org/downloads/ and run this again.');
  console.log(`Making materials/.venv with ${found.join(' ')}…`);
  if (!run(found[0], [...found.slice(1), '-m', 'venv', venv])) die('could not create materials/.venv');
}
console.log('Installing packages (into materials/.venv only)…');
if (!run(py, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', '-r', path.join(dir, 'requirements.txt')])) die('installing packages failed (see above).');

console.log('Preparing the material engine (a minute or so the first time)…');
const { getMaterials } = createRequire(import.meta.url)('../server/services/materials.js');
const m = getMaterials(root);
try {
  const { materials } = await m.list();
  for (const x of materials) {
    if (x.error) console.log(`  ✗ ${x.label}: ${x.error}`);
    else console.log(`  ✓ ${x.label} (${Math.round((await m.preview({ material: x.id })).length / 1024)} KB preview)`);
  }
  console.log('\nDONE - add a Material node in Nodus (restart Nodus if it is running).');
} catch (e) {
  die(e.message);
} finally {
  m.stop();
}
