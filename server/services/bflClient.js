// Black Forest Labs (Flux API) client, used by headless runs of `backend: "bfl"`
// templates. Mirrors the /api/bfl/* routes in server.js.

const https = require('https');

function bflRequest(apiKey, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const url = new URL('https://api.bfl.ai' + urlPath);
    const data = body ? JSON.stringify(body) : null;
    const headers = { accept: 'application/json', 'x-key': apiKey };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = https.request({ hostname: url.hostname, port: 443, path: url.pathname + url.search, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        try {
          resolve({ status: res.statusCode, data: JSON.parse(text) });
        } catch {
          resolve({ status: res.statusCode, data: text });
        }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function download(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

/** Submit, poll and download one BFL generation. Returns { buffer, requestId, endpoint }. */
async function runBfl({ apiKey, endpoint, prompt, params, image, timeoutMs = 300000, isCancelled = () => false }) {
  if (!apiKey) throw new Error('BFL API key not configured (Settings, or POST /api/config {"bflApiKey": …}).');
  const body = { prompt };
  for (const [k, v] of Object.entries(params)) {
    if (k === 'model' || v === undefined || v === null || v === '') continue;
    const n = Number(v);
    body[k] = Number.isNaN(n) ? v : n;
  }
  if (image) body.image = image;
  const sub = await bflRequest(apiKey, 'POST', endpoint, body);
  if (sub.status !== 200 || !sub.data?.id) throw new Error(`BFL submit failed: ${JSON.stringify(sub.data?.detail || sub.data)}`);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isCancelled()) throw new Error('cancelled');
    await new Promise((r) => setTimeout(r, 2000));
    const r = await bflRequest(apiKey, 'GET', `/v1/get_result?id=${sub.data.id}`);
    const st = r.data?.status;
    if (st === 'Ready' && r.data.result?.sample) return { buffer: await download(r.data.result.sample), requestId: sub.data.id, endpoint };
    if (st === 'Error' || st === 'Request Moderated') throw new Error(`BFL: ${st} — ${r.data.result?.message || 'generation failed'}`);
  }
  throw new Error('BFL generation timed out');
}

module.exports = { runBfl };
