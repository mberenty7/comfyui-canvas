#!/usr/bin/env node
// Drives the MCP server (mcp/server.mjs) the way Claude would: over stdio with
// a real MCP client. Needs the mock ComfyUI (npm run mock:comfy). The canvas
// server is started automatically by the MCP server if it isn't running.
//
//   npm run mock:comfy &
//   COMFY_URL=http://localhost:8189 node scripts/mcp-smoke.mjs

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.MCP_SMOKE_OUT || null; // folder to save the images the agent saw
let failures = 0;
const check = (label, cond, extra) => {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}`, extra !== undefined ? String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 2000) : '');
  }
};

const connect = async (env = {}) => {
  const c = new Client({ name: 'mcp-smoke', version: '1.0.0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(REPO, 'mcp/server.mjs')], env: { ...process.env, ...env }, stderr: 'inherit' }));
  return c;
};
const client = await connect();
// A second MCP server whose tools stop waiting after 2 s, to check the
// "still running → get_run" path without making every other check slow.
let shortClient = null;

const call = async (name, args = {}, c = client) => {
  const r = await c.callTool({ name, arguments: args });
  const texts = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const images = r.content.filter((c) => c.type === 'image');
  return { isError: r.isError, text: texts, images };
};
const save = (name, image) => {
  if (!OUT) return;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), Buffer.from(image.data, 'base64'));
};

console.log('MCP smoke test');
const { tools } = await client.listTools();
check('lists the tools', ['get_catalog', 'edit_graph', 'run_graph', 'view_outputs', 'review_output'].every((t) => tools.some((x) => x.name === t)), tools.map((t) => t.name));

const cat = await call('get_catalog');
check('catalog lists node types and templates', cat.text.includes('generate [Generate]') && cat.text.includes('img2img'), cat.text.slice(0, 500));

const proj = JSON.parse((await call('create_project', { name: 'MCP smoke' })).text);
const asset = JSON.parse((await call('create_asset', { projectId: proj.id, name: 'Potion icon', kind: 'icon', tags: ['ui'] })).text);
const ids = { projectId: proj.id, assetId: asset.id };
try {
  const bad = await call('edit_graph', { ...ids, ops: [{ op: 'addNode', type: 'prompt' }, { op: 'addNode', type: 'nope' }] });
  check('bad edit is an error that names the op and lists valid types', bad.isError && bad.text.includes('ops[1]') && bad.text.includes('UNKNOWN_NODE_TYPE'), bad.text);

  const built = await call('edit_graph', {
    ...ids,
    ops: [
      { op: 'addNode', ref: 'p', type: 'prompt', data: { positive: 'glowing red potion bottle icon, flat style' } },
      { op: 'addNode', ref: 'w', type: 'workflow', data: { templateId: 'txt2img' } },
      { op: 'addNode', ref: 'g', type: 'generate', data: { count: 4, seedMode: 'increment', baseSeed: 10, outputName: 'potion' } },
      { op: 'connect', source: '$p', target: '$w', targetHandle: 'prompt' },
      { op: 'connect', source: '$w', target: '$g' },
    ],
  });
  check('edit returns results and the graph as text', !built.isError && built.text.includes('graph now v2') && built.text.includes('= generate('), built.text);

  const dry = await call('run_graph', { ...ids, dryRun: true });
  check('dry run shows the ComfyUI workflow', dry.text.includes('CLIPTextEncode') && dry.images.length === 0, dry.text.slice(0, 800));

  const run = await call('run_graph', ids);
  check('run returns summary + contact sheet image', run.text.includes('succeeded') && run.images.length === 1 && run.text.includes('#4 = o_'), run.text);
  if (run.images[0]) save('run-contact-sheet.jpg', run.images[0]);
  const outIds = [...run.text.matchAll(/#\d+ = (o_[0-9a-f]+)/g)].map((m) => m[1]);

  const full = await call('view_outputs', { ...ids, outputIds: [outIds[1]], full: true });
  check('full view returns the image with its provenance', full.images.length === 1 && full.text.includes('potion bottle'), full.text);

  const rev = await call('review_output', { ...ids, outputId: outIds[1], approved: true, note: 'best silhouette' });
  check('review approves an output', rev.text.includes('approved'), rev.text);

  const sheet = await call('view_outputs', { ...ids, approved: true });
  check('approved contact sheet shows the starred output', sheet.images.length === 1 && sheet.text.includes('★approved'), sheet.text);
  if (sheet.images[0]) save('approved-sheet.jpg', sheet.images[0]);

  const again = await call('run_graph', ids);
  check('re-run is cached', again.text.includes('generate: cached'), again.text);

  // A slow render (longer than the tool's wait): run_graph hands back the run id,
  // get_run wait:true picks it up — what happens with real ComfyUI batches.
  // Uses a server with a 2 s tool wait; each of the 4 images takes 1.5 s here.
  const COMFY = process.env.COMFY_URL || 'http://localhost:8189';
  shortClient = await connect({ NODUS_TOOL_WAIT: '2' });
  const shortCall = (name, args) => call(name, args, shortClient);
  await fetch(`${COMFY}/_mock/delay`, { method: 'POST', body: JSON.stringify({ ms: 1500 }) });
  try {
    const slow = await shortCall('run_graph', { ...ids, force: true });
    const rid = slow.text.match(/run (r_[0-9a-f]+)/)?.[1];
    check('a run longer than the tool wait returns early with the run id', slow.text.includes('Still running') && rid, slow.text);
    let waited;
    for (let i = 0; i < 30; i++) {
      waited = await shortCall('get_run', { ...ids, runId: rid, wait: true });
      if (!waited.text.includes('Still running')) break;
    }
    check('get_run wait:true finishes and shows the contact sheet', waited.text.includes('succeeded') && waited.images.length === 1, waited.text);
  } finally {
    await fetch(`${COMFY}/_mock/delay`, { method: 'POST', body: JSON.stringify({ ms: 200 }) });
  }

  const runs = await call('get_run', ids);
  check('get_run lists runs', runs.text.split('\n').length >= 3, runs.text);

  const tracker = await call('update_asset', { ...ids, status: 'review' });
  const list = await call('get_project', { projectId: proj.id, status: 'review' });
  check('tracker status visible in project view', tracker.text.includes('review') && list.text.includes('Potion icon'), list.text);

  // Authoring a node: workflow file → comfy node → test it alone.
  const draft = await call('make_comfy_node', { path: path.join(REPO, 'templates/txt2img/workflow.json'), label: 'My SDXL' });
  check('make_comfy_node drafts a node and checks it against ComfyUI', !draft.isError && draft.text.includes('inputs: prompt:text') && draft.text.includes('✓ every node class exists'), draft.text.slice(0, 600));
  const data = JSON.parse(draft.text.split('data (pass as addNode data):\n')[1]);
  const added = await call('edit_graph', { ...ids, ops: [{ op: 'addNode', ref: 'c', type: 'comfy', data }, { op: 'connect', source: (/^(n_[0-9a-f]+) = prompt/m.exec(built.text) || [])[1], target: '$c', targetHandle: 'prompt' }] });
  check('custom comfy node added and wired', !added.isError && added.text.includes('comfy<My SDXL>'), added.text);
  const cid = /addNode \$c → (n_[0-9a-f]+)/.exec(added.text)?.[1];
  const tested = await call('test_node', { ...ids, nodeId: cid });
  check('test_node runs just that node and shows the result', tested.text.includes('succeeded') && tested.images.length === 1, tested.text);
  const setup = await call('agent_setup');
  check('agent_setup explains agent nodes', setup.text.includes('Agent node data') && setup.text.includes('command:'), setup.text);

  const recipe = await call('read_graph', { ...ids });
  check('read_graph returns the recipe', recipe.text.includes('workflow<txt2img>(prompt='), recipe.text);
} finally {
  await fetch(`${process.env.NODUS_URL || process.env.CANVAS_URL || 'http://localhost:3002'}/api/projects/${proj.id}`, { method: 'DELETE' });
  await client.close();
  if (shortClient) await shortClient.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
