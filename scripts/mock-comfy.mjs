#!/usr/bin/env node
// A tiny fake ComfyUI for testing graph runs without a GPU.
// Usage: node scripts/mock-comfy.mjs [port]   (default 8189)
// Then point the canvas at it: POST /api/config {"comfyUrl":"http://localhost:8189"}
//
// Each SaveImage node returns a 64×64 PNG whose colour is derived from the
// submitted workflow, so different prompts/seeds give visibly different images.
// Like real ComfyUI, a LoadImage that names a file never uploaded is rejected.
// GET /_mock/prompts lists every workflow submitted (for test assertions).

import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const PORT = Number(process.argv[2] || process.env.MOCK_COMFY_PORT || 8189);
const uploads = new Map(); // name → Buffer
const outputs = new Map(); // filename → Buffer
const prompts = new Map(); // id → { workflow, outputs, doneAt }
let counter = 0;
let delayMs = 200; // how long each prompt "renders"; POST /_mock/delay {ms} to change

// ── Minimal PNG encoder ────────────────────────
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, [r, g, b]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      const stripe = (x + y) % 16 < 3 ? 0.6 : 1; // a diagonal stripe so it's clearly an image
      raw[o] = r * stripe;
      raw[o + 1] = g * stripe;
      raw[o + 2] = b * stripe;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/system_stats') return json(res, 200, { system: { comfyui_version: 'mock' }, devices: [] });

    if (url.pathname === '/upload/image' && req.method === 'POST') {
      const body = await readBody(req);
      const head = body.subarray(0, 1024).toString('latin1');
      const name = head.match(/filename="([^"]+)"/)?.[1] || `upload_${++counter}.png`;
      const start = body.indexOf('\r\n\r\n') + 4;
      const boundary = head.split('\r\n')[0];
      const end = body.lastIndexOf(Buffer.from(`\r\n${boundary}`));
      uploads.set(name, body.subarray(start, end));
      return json(res, 200, { name, subfolder: '', type: 'input' });
    }

    if (url.pathname === '/prompt' && req.method === 'POST') {
      const { prompt: wf } = JSON.parse((await readBody(req)).toString());
      const nodeErrors = {};
      for (const [id, node] of Object.entries(wf || {})) {
        if (node.class_type === 'LoadImage' && !uploads.has(node.inputs.image)) {
          nodeErrors[id] = { errors: [{ message: `Invalid image file: ${node.inputs.image}` }], class_type: 'LoadImage' };
        }
      }
      if (Object.keys(nodeErrors).length) return json(res, 400, { error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' }, node_errors: nodeErrors });
      const id = crypto.randomUUID();
      // Deterministic like a fixed-seed model: same work → same pixels (the
      // output filename prefix doesn't count).
      const hash = crypto
        .createHash('sha1')
        .update(JSON.stringify(wf, (k, v) => (k === 'filename_prefix' ? undefined : v)))
        .digest();
      const out = {};
      for (const [nid, node] of Object.entries(wf)) {
        if (node.class_type !== 'SaveImage') continue;
        const filename = `${node.inputs.filename_prefix || 'ComfyUI'}_${String(++counter).padStart(5, '0')}_.png`;
        outputs.set(filename, png(64, 64, [hash[0], hash[1], hash[2]]));
        out[nid] = { images: [{ filename, subfolder: '', type: 'output' }] };
      }
      prompts.set(id, { workflow: wf, outputs: out, doneAt: Date.now() + delayMs });
      return json(res, 200, { prompt_id: id, number: counter, node_errors: {} });
    }

    if (url.pathname.startsWith('/history/')) {
      const id = url.pathname.slice('/history/'.length);
      const p = prompts.get(id);
      if (!p || Date.now() < p.doneAt) return json(res, 200, {});
      return json(res, 200, { [id]: { outputs: p.outputs, status: { status_str: 'success', completed: true } } });
    }

    if (url.pathname === '/view') {
      const name = url.searchParams.get('filename');
      const buf = url.searchParams.get('type') === 'input' ? uploads.get(name) : outputs.get(name);
      if (!buf) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(buf);
    }

    if (url.pathname === '/object_info') {
      const classes = ['CheckpointLoaderSimple', 'CLIPTextEncode', 'KSampler', 'KSamplerAdvanced', 'VAEDecode', 'VAEEncode', 'EmptyLatentImage', 'SaveImage', 'PreviewImage', 'LoadImage', 'ImageBatch', 'ImageToMask', 'FeatherMask', 'VAEEncodeForInpaint', 'LoraLoader'];
      const info = Object.fromEntries(classes.map((c) => [c, { input: { required: {} } }]));
      info.CheckpointLoaderSimple.input.required.ckpt_name = [['juggernautXL_ragnarok.safetensors', 'sd_xl_base_1.0.safetensors']];
      info.KSampler.input.required.sampler_name = [['euler', 'dpmpp_2m']];
      info.KSampler.input.required.scheduler = [['normal', 'karras']];
      return json(res, 200, info);
    }
    if (url.pathname === '/_mock/delay' && req.method === 'POST') {
      delayMs = Number(JSON.parse((await readBody(req)).toString()).ms) || 0;
      return json(res, 200, { delayMs });
    }
    if (url.pathname === '/_mock/prompts') return json(res, 200, [...prompts.values()].map((p) => p.workflow));
    json(res, 404, { error: `mock has no ${url.pathname}` });
  })
  .listen(PORT, () => console.log(`Mock ComfyUI on http://localhost:${PORT}`));
