#!/usr/bin/env node
// Stand-in for `claude -p` used to test agent nodes without Claude or Blender.
// Point Nodus at it:  POST /api/config {"agent":{"command":"node","args":["scripts/mock-agent.mjs"]}}
// It reads the task from stdin, connects to the job's MCP server from
// --mcp-config, then works like an agent: get_job → submit revisions (one more
// than allowed, to prove the limit is enforced) → finish.
//   --mock-delay <ms>   pause between revisions (to test the time limit)
//   --mock-no-finish    never call finish (to test the best-revision fallback)
//   --mock-hang         hang after the first revision (to test the hard stop)

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const args = process.argv.slice(2);
const cfgPath = args[args.indexOf('--mcp-config') + 1];
const delay = args.includes('--mock-delay') ? Number(args[args.indexOf('--mock-delay') + 1]) : 0;
const noFinish = args.includes('--mock-no-finish');
const hang = args.includes('--mock-hang'); // stop responding after the first revision
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
process.on('SIGINT', () => {
  say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted' });
  process.exit(130);
});

const prompt = await new Promise((r) => {
  let s = '';
  process.stdin.on('data', (c) => (s += c));
  process.stdin.on('end', () => r(s));
});
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const job = cfg.mcpServers.nodus_job;
say({ type: 'system', subtype: 'init', mcp_servers: Object.keys(cfg.mcpServers).map((name) => ({ name, status: 'connected' })), tools: [] });

const client = new Client({ name: 'mock-agent', version: '1' });
await client.connect(new StdioClientTransport({ command: job.command, args: job.args, env: { ...process.env, ...job.env } }));
const call = async (name, a = {}) => {
  const r = await client.callTool({ name, arguments: a });
  const t = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  say({ type: 'assistant', message: { content: [{ type: 'text', text: `${name}: ${t.slice(0, 200)}` }] } });
  return { error: r.isError, text: t, images: r.content.filter((c) => c.type === 'image').length };
};

// Tiny solid-colour PNG writer.
function png(w, h, [r, g, b]) {
  const crc = (buf) => {
    let c = ~0;
    for (const x of buf) {
      c ^= x;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const brief = await call('get_job');
const workDir = /WORK FOLDER \(save files here\): (.+)/.exec(brief.text)?.[1]?.trim();
const max = Number(/of (\d+) revisions left/.exec(brief.text)?.[1] || 3);
const wantsMesh = /\(mesh\)/.test(brief.text.split('OUTPUTS')[1] || '');
let lastImg = null;
let lastMesh = null;
for (let n = 1; n <= max + 1; n++) {
  if (delay) await new Promise((r) => setTimeout(r, delay));
  const img = path.join(workDir, `render_${n}.png`);
  fs.writeFileSync(img, png(48, 48, [40 * n, 200 - 30 * n, 120]));
  const files = [img];
  if (wantsMesh) {
    const glb = path.join(workDir, `model_${n}.glb`);
    fs.writeFileSync(glb, Buffer.concat([Buffer.from('glTF'), Buffer.alloc(16)]));
    files.push(glb);
  }
  const r = await call('submit_revision', { files, note: `attempt ${n}: adjusted proportions`, score: Math.min(10, 4 + n) });
  if (r.error) break; // the limit was enforced
  lastImg = img;
  if (wantsMesh) lastMesh = files[1];
  if (hang) await new Promise(() => {}); // only SIGINT/SIGTERM from Nodus ends this
}
if (!noFinish) {
  const outputs = {};
  for (const m of (brief.text.split('OUTPUTS to provide in finish:')[1] || '').split('\n')) {
    const mm = /^- (\w+) \((\w+)\)/.exec(m.trim());
    if (!mm) continue;
    outputs[mm[1]] = mm[2] === 'mesh' ? lastMesh : mm[2] === 'image' || mm[2] === 'any' ? lastImg : `done after reading: ${prompt.split('\n')[3] || ''}`.slice(0, 80);
  }
  await call('finish', { outputs, note: 'mock agent finished' });
}
say({ type: 'result', subtype: 'success', total_cost_usd: 0, result: 'ok' });
await client.close();
process.exit(0);
