#!/usr/bin/env node
// A fake Tripo v3 API for testing the direct Tripo node without a key or credits.
// Usage: node scripts/mock-tripo.mjs [port]   (default 8190)
// Then: POST /api/config {"tripoBaseUrl": "http://localhost:8190/v3", "tripoApiKey": "tsk_test"}
//
// Follows the shapes in Tripo's v3 docs (developers.tripo3d.com, 2026-12):
//   POST /v3/files                       multipart "file" → { code: 0, data: { file_token } }
//   POST /v3/generation/image-to-model   { input, model, …options } → { code: 0, data: { task_id } }
//   GET  /v3/tasks/:id                   queued → running (progress) → success, with output
//                                        { model_url, rendered_image_url }, credits_consumed, cost_amount, currency
//   GET  /v3/account/balance
// Errors use Tripo's envelope { code, message, suggestion } and HTTP statuses.
//
// Special API keys:  tsk_bad → 401 (1002) · tsk_broke → 403 insufficient balance (2010) on task creation
//                    tsk_busy → 429 concurrency limit (2000) on task creation, with Retry-After: 1
// Test controls:     GET  /_mock/tasks          every task created (with its request body)
//                    POST /_mock/fail-next      { error_code?, error_message? } next task fails
//                    POST /_mock/delay          { ms } how long a task takes (default 600)
//                    POST /_mock/reset

import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const PORT = Number(process.argv[2] || process.env.MOCK_TRIPO_PORT || 8190);
const MODELS = ['P1-20260311', 'P2-20260801', 'v3.0-20250812', 'v3.1-20260211', 'v3.5-20261108'];
let files = new Map(); // file_token → { bytes, mime }
let tasks = new Map(); // task_id → task
let failNext = null;
let delayMs = 600;
let n = 0;

// ── Tiny PNG + GLB makers ───────────────────────
const crcTable = Array.from({ length: 256 }, (_, k) => {
  let c = k;
  for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
      const shade = 0.6 + 0.4 * (1 - Math.hypot(x - w / 2, y - h / 2) / (w / 1.4)); // a soft "render"
      raw[o] = Math.min(255, r * shade);
      raw[o + 1] = Math.min(255, g * shade);
      raw[o + 2] = Math.min(255, b * shade);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** A coloured tetrahedron as a binary glTF. */
function glb([r, g, b]) {
  const P = [[0, 1, 0], [-0.8, -0.5, 0.5], [0.8, -0.5, 0.5], [0, -0.5, -0.9]];
  const faces = [[0, 1, 2], [0, 2, 3], [0, 3, 1], [1, 3, 2]];
  const pos = new Float32Array(faces.flat().flatMap((i) => P[i]));
  const bin = Buffer.from(pos.buffer);
  const json = {
    asset: { version: '2.0', generator: 'nodus mock-tripo' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'tripo_mock' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [r / 255, g / 255, b / 255, 1], metallicFactor: 0, roughnessFactor: 0.8 }, doubleSided: true }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3', min: [-0.8, -0.5, -0.9], max: [0.8, 1, 0.5] }],
  };
  let js = Buffer.from(JSON.stringify(json));
  if (js.length % 4) js = Buffer.concat([js, Buffer.alloc(4 - (js.length % 4), 0x20)]);
  const head = Buffer.alloc(12);
  head.write('glTF', 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const ch = (len, type) => {
    const b2 = Buffer.alloc(8);
    b2.writeUInt32LE(len, 0);
    b2.writeUInt32LE(type, 4);
    return b2;
  };
  return Buffer.concat([head, ch(js.length, 0x4e4f534a), js, ch(bin.length, 0x004e4942), bin]);
}
const colorOf = (s) => {
  const h = crypto.createHash('sha1').update(s).digest();
  return [60 + (h[0] % 196), 60 + (h[1] % 196), 60 + (h[2] % 196)];
};

// ── Helpers ─────────────────────────────────────
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const ok = (res, data) => send(res, 200, { code: 0, data });
const err = (res, status, code, message, suggestion, headers) => send(res, status, { code, status: 'error', message, ...(suggestion ? { suggestion } : {}), request_id: `req_${crypto.randomBytes(4).toString('hex')}` }, headers);
const readBody = (req) =>
  new Promise((resolve) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
function multipartFile(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!m) return null;
  const boundary = Buffer.from(`--${m[1] || m[2]}`);
  let at = buf.indexOf(boundary);
  while (at >= 0) {
    const next = buf.indexOf(boundary, at + boundary.length);
    if (next < 0) break;
    const part = buf.subarray(at + boundary.length + 2, next - 2);
    const sep = part.indexOf('\r\n\r\n');
    const head = part.subarray(0, sep).toString();
    if (/name="file"/.test(head)) return { head, bytes: part.subarray(sep + 4), mime: (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || '' };
    at = next;
  }
  return null;
}
const isImage = (b) => (b[0] === 0x89 && b[1] === 0x50) || (b[0] === 0xff && b[1] === 0xd8) || b.subarray(8, 12).toString() === 'WEBP';

function taskView(t, host) {
  const age = Date.now() - t.createdAt;
  let status = 'queued';
  let progress = 0;
  if (age > delayMs * 0.2) {
    status = 'running';
    progress = Math.min(99, Math.round(((age - delayMs * 0.2) / (delayMs * 0.8)) * 100));
  }
  if (age >= delayMs) {
    status = t.fail ? 'failed' : 'success';
    progress = 100;
  }
  const v = { task_id: t.id, type: 'image_to_model', status, progress, created_at: new Date(t.createdAt).toISOString() };
  if (status === 'failed') Object.assign(v, { error_code: t.fail.error_code ?? 2007, error_message: t.fail.error_message || 'Mock failure: generation failed' });
  if (status === 'success') {
    const ext = t.body.quad ? 'fbx' : 'glb';
    v.output = { model_url: `http://${host}/_files/${t.id}.${ext}?sig=${t.sig}&expires=1767225600`, rendered_image_url: `http://${host}/_files/${t.id}.png?sig=${t.sig}&expires=1767225600` };
    Object.assign(v, { credits_consumed: t.credits, cost_amount: (t.credits * 0.07).toFixed(2), currency: 'CNY', files_expired: false, files_expire_at: new Date(t.createdAt + 8 * 86400000).toISOString().slice(0, 10) + 'T00:00:00Z' });
  }
  return v;
}

// ── Server ──────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    // Test controls
    if (p === '/_mock/tasks') return send(res, 200, [...tasks.values()].map((t) => ({ task_id: t.id, body: t.body, createdAt: t.createdAt })));
    if (p === '/_mock/fail-next') {
      failNext = JSON.parse((await readBody(req)).toString() || '{}');
      return send(res, 200, { ok: true });
    }
    if (p === '/_mock/delay') {
      delayMs = Number(JSON.parse((await readBody(req)).toString() || '{}').ms) || 600;
      return send(res, 200, { ok: true, delayMs });
    }
    if (p === '/_mock/reset') {
      files = new Map();
      tasks = new Map();
      failNext = null;
      delayMs = 600;
      return send(res, 200, { ok: true });
    }
    // Signed output files (no auth, like a CDN)
    const fm = p.match(/^\/_files\/([^/]+)\.(glb|fbx|png)$/);
    if (fm) {
      const t = tasks.get(fm[1]);
      if (!t || url.searchParams.get('sig') !== t.sig) return send(res, 403, { message: 'signature does not match' });
      const color = colorOf(t.id);
      if (fm[2] === 'png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(png(96, 96, color));
      }
      res.writeHead(200, { 'content-type': fm[2] === 'glb' ? 'model/gltf-binary' : 'application/octet-stream' });
      return res.end(fm[2] === 'glb' ? glb(color) : Buffer.from('Kaydara FBX Binary  \0mock'));
    }

    if (!p.startsWith('/v3/')) return err(res, 404, 4001, `Endpoint not found: ${p}`);
    const auth = req.headers.authorization || '';
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!key) return err(res, 401, 2, 'Authentication missing', 'Send Authorization: Bearer <api key>');
    if (key === 'tsk_bad') return err(res, 401, 1002, 'Authentication failed', 'Check your API key');

    if (req.method === 'POST' && p === '/v3/files') {
      const f = multipartFile(await readBody(req), req.headers['content-type']);
      if (!f) return err(res, 400, 1003, 'Malformed request: expected multipart field "file"');
      if (!f.bytes.length) return err(res, 400, 2003, 'The input file is empty');
      if (!isImage(f.bytes)) return err(res, 400, 2004, 'Unsupported file type', 'Upload a PNG, JPEG or WebP image');
      const token = `file_${crypto.randomBytes(6).toString('hex')}`;
      files.set(token, { bytes: f.bytes, mime: f.mime });
      return ok(res, { file_token: token });
    }

    if (req.method === 'POST' && p === '/v3/generation/image-to-model') {
      let body;
      try {
        body = JSON.parse((await readBody(req)).toString());
      } catch {
        return err(res, 400, 1003, 'Malformed request body');
      }
      if (key === 'tsk_busy') return err(res, 429, 2000, 'Concurrency limit exceeded', 'Wait for running tasks to finish', { 'retry-after': '1' });
      if (!body.model || !MODELS.includes(body.model)) return err(res, 400, 1004, `Invalid parameter: model. Allowed values: ${MODELS.join(', ')}`);
      if (typeof body.input !== 'string' || !(files.has(body.input) || /^https?:\/\//.test(body.input) || tasks.has(body.input))) return err(res, 400, 1004, 'Invalid parameter: input (unknown file_token)');
      if (body.generate_parts && (body.texture !== false || body.pbr !== false)) return err(res, 400, 1004, 'generate_parts requires texture=false and pbr=false');
      if (key === 'tsk_broke') return err(res, 403, 2010, 'Insufficient balance', 'Please top up your balance');
      const id = crypto.randomUUID();
      const credits = (body.texture === false ? 20 : 30) + (body.texture_quality === 'detailed' ? 10 : 0) + (body.geometry_quality === 'detailed' ? 15 : 0);
      tasks.set(id, { id, body, createdAt: Date.now(), sig: crypto.randomBytes(6).toString('hex'), credits, fail: failNext });
      failNext = null;
      return ok(res, { task_id: id });
    }

    const tm = p.match(/^\/v3\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && tm) {
      const t = tasks.get(decodeURIComponent(tm[1]));
      if (!t) return err(res, 404, 2001, 'Task not found');
      return ok(res, taskView(t, req.headers.host));
    }

    if (req.method === 'GET' && p === '/v3/account/balance') {
      return key === 'tsk_broke' ? ok(res, { balance: 3, frozen: 0, currency: 'CNY', balance_amount: '0.21', frozen_amount: '0.00' }) : ok(res, { balance: 10000, frozen: 0, currency: 'CNY', balance_amount: '700.00', frozen_amount: '0.00' });
    }
    return err(res, 404, 4001, `Endpoint not found: ${req.method} ${p}`);
  } catch (e) {
    return err(res, 500, 1000, `Mock error: ${e.message}`);
  }
});

server.listen(PORT, () => console.log(`mock Tripo on http://localhost:${PORT}/v3`));
