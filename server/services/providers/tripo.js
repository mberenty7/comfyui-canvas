// Tripo 3D (https://developers.tripo3d.com) — direct API client for image → 3D.
//
// Built from Tripo's v3 OpenAPI docs (2026-12):
//   base URL            https://openapi.tripo3d.com/v3   (config.tripoBaseUrl overrides, e.g. a mock)
//   auth                Authorization: Bearer <key>
//   envelope            { code: 0, data } on success; { code, message, suggestion?, request_id? } on error
//   POST /files                         multipart field "file" → { file_token }
//   POST /generation/image-to-model     { input: <file_token | public URL | task_id>, model, …options } → { task_id }
//   GET  /tasks/{task_id}               { status, progress 0–100, output: { model_url, rendered_image_url },
//                                         credits_consumed, cost_amount, currency, files_expire_at, error_code, error_message }
//   GET  /account/balance               { balance, frozen, currency, balance_amount, frozen_amount }
// Statuses: queued → running → success | failed | cancelled. Legacy "banned"/"expired" are terminal
// failures; "unknown" is neither — keep polling. There is no cancel endpoint: a task we stop
// polling keeps running (and is charged) on Tripo's side.
//
// The API key is never logged or put in an error message.

const DEFAULT_BASE_URL = 'https://openapi.tripo3d.com/v3';

class TripoError extends Error {
  /** httpStatus: HTTP status (0 = network); code: Tripo's numeric error code, if any. */
  constructor(message, { httpStatus = 0, code = null, suggestion = '', requestId = null, retryAfterSec = null, kind } = {}) {
    super(message);
    this.httpStatus = httpStatus;
    this.tripoCode = code;
    this.suggestion = suggestion;
    this.requestId = requestId;
    this.retryAfterSec = retryAfterSec;
    this.kind = kind || classify(httpStatus, code);
  }
}

/** Map an HTTP status + Tripo error code to a coarse kind the run engine turns into a RunError. */
function classify(httpStatus, code) {
  if (httpStatus === 0) return 'unreachable';
  if (code === 2010) return 'insufficient_balance';
  if (httpStatus === 401 || code === 2 || code === 1002) return 'auth';
  if (code === 1007 || code === 2000 || httpStatus === 429) return 'rate_limited';
  if (code === 2003 || code === 2004) return 'invalid_image';
  if (code === 2008) return 'content_policy';
  if (code === 2015) return 'version_retired';
  if (code === 1003 || code === 1004 || code === 2002) return 'bad_request';
  if (code === 2001 || httpStatus === 404) return 'not_found';
  if (httpStatus === 403) return 'forbidden';
  if (httpStatus === 503 || code === 1008) return 'unavailable';
  if (httpStatus >= 500) return 'server_error';
  return 'error';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createTripoClient({ apiKey, baseUrl, fetchImpl = globalThis.fetch, requestTimeoutMs = 60000 } = {}) {
  if (!apiKey) throw new TripoError('No Tripo API key configured.', { kind: 'no_key' });
  const base = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');

  async function call(method, p, { json, form, retries = 3 } = {}) {
    for (let attempt = 0; ; attempt++) {
      let res;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), requestTimeoutMs);
      try {
        res = await fetchImpl(base + p, {
          method,
          headers: { Authorization: `Bearer ${apiKey}`, accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}) },
          body: json ? JSON.stringify(json) : form,
          signal: ac.signal,
        });
      } catch (e) {
        clearTimeout(timer);
        const why = e.name === 'AbortError' ? `no answer in ${Math.round(requestTimeoutMs / 1000)}s` : e.cause?.code || e.message;
        throw new TripoError(`Can't reach Tripo at ${base} (${why}).`, { httpStatus: 0 });
      }
      clearTimeout(timer);
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (res.ok && body && body.code === 0) return body.data;
      const code = body && typeof body.code === 'number' ? body.code : null;
      const retryAfterSec = Number(res.headers.get('retry-after')) || null;
      const err = new TripoError(body?.message || `HTTP ${res.status}${text && !body ? `: ${text.slice(0, 200)}` : ''}`, {
        httpStatus: res.status,
        code,
        suggestion: body?.suggestion || '',
        requestId: body?.request_id || null,
        retryAfterSec,
      });
      // Rate / concurrency limits and "temporarily unavailable" are safe to retry: the request was refused.
      if ((err.kind === 'rate_limited' || err.kind === 'unavailable') && attempt < retries) {
        await sleep(Math.min(30000, (retryAfterSec ? retryAfterSec * 1000 : 2000 * 2 ** attempt)));
        continue;
      }
      throw err;
    }
  }

  /** Upload image bytes → file_token. */
  async function uploadImage(buffer, filename = 'image.png', mime = 'image/png') {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), filename);
    const data = await call('POST', '/files', { form });
    if (!data?.file_token) throw new TripoError('Tripo upload returned no file_token.', { httpStatus: 200, kind: 'error' });
    return data.file_token;
  }

  /** Create an image-to-model task → task_id. Not retried on network errors (the task may exist). */
  async function createImageToModel(body) {
    const data = await call('POST', '/generation/image-to-model', { json: body });
    if (!data?.task_id) throw new TripoError('Tripo returned no task_id.', { httpStatus: 200, kind: 'error' });
    return data.task_id;
  }

  const getTask = (taskId) => call('GET', `/tasks/${encodeURIComponent(taskId)}`, { retries: 5 });
  const getBalance = () => call('GET', '/account/balance');

  /**
   * Poll a task until it ends. onProgress(task) after each poll. Resolves with the
   * successful task; throws TripoError kind task_failed / timeout / cancelled.
   */
  async function waitForTask(taskId, { pollMs = 2000, timeoutMs = 15 * 60 * 1000, isCancelled = () => false, onProgress = () => {} } = {}) {
    const start = Date.now();
    let transient = 0;
    for (;;) {
      if (isCancelled()) throw new TripoError('cancelled', { kind: 'cancelled' });
      let task;
      try {
        task = await getTask(taskId);
        transient = 0;
      } catch (e) {
        // A dropped connection or a 5xx while polling shouldn't lose a paid task.
        if (['unreachable', 'server_error', 'unavailable', 'rate_limited'].includes(e.kind) && ++transient <= 5 && Date.now() - start < timeoutMs) {
          await sleep(pollMs * 2 ** transient);
          continue;
        }
        throw e;
      }
      onProgress(task);
      const st = task?.status;
      if (st === 'success') return task;
      if (st === 'failed' || st === 'banned' || st === 'expired' || st === 'cancelled') {
        const why = task.error_message || (st === 'banned' ? 'the input was banned by content moderation' : st === 'expired' ? 'the task expired' : st === 'cancelled' ? 'the task was cancelled on Tripo' : 'generation failed');
        throw new TripoError(`Tripo task ${taskId} ${st}${task.error_code ? ` (error ${task.error_code})` : ''}: ${why}`, { code: task.error_code ?? null, kind: 'task_failed', httpStatus: 200 });
      }
      if (Date.now() - start > timeoutMs) {
        throw new TripoError(`Tripo task ${taskId} did not finish in ${Math.round(timeoutMs / 1000)}s (last status: ${st || 'unknown'}, ${task?.progress ?? 0}%).`, { kind: 'timeout' });
      }
      await sleep(pollMs);
    }
  }

  /** Download an output URL (signed, may be on a CDN host). */
  async function download(url) {
    let res;
    try {
      res = await fetchImpl(url);
    } catch (e) {
      throw new TripoError(`Couldn't download ${new URL(url).host} output (${e.cause?.code || e.message}).`, { httpStatus: 0 });
    }
    if (!res.ok) throw new TripoError(`Downloading a Tripo output failed: HTTP ${res.status}.`, { httpStatus: res.status, kind: 'download_failed' });
    return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || '' };
  }

  return { base, uploadImage, createImageToModel, getTask, waitForTask, getBalance, download };
}

// ── Options: what the node exposes, and how it becomes a request body ──

const H_MODELS = ['v3.1-20260211', 'v3.0-20250812', 'v3.5-20261108'];
const P_MODELS = ['P1-20260311', 'P2-20260801'];
const MODELS = [...H_MODELS, ...P_MODELS];

/** Tripo's documented defaults: a field equal to its default is left out of the request. */
const API_DEFAULTS = {
  texture: true,
  pbr: true,
  texture_quality: 'standard',
  geometry_quality: 'standard',
  quad: false,
  smart_low_poly: false,
  generate_parts: false,
  auto_size: false,
  export_uv: true,
  orientation: 'default',
  texture_alignment: 'original_image',
  enable_image_autofix: false,
  upscale: false,
};

/** Fields each model family accepts (P series lacks the H-only geometry options). */
const H_FIELDS = ['texture', 'pbr', 'texture_quality', 'texture_version', 'delight', 'geometry_quality', 'face_limit', 'quad', 'smart_low_poly', 'generate_parts', 'compress', 'auto_size', 'export_uv', 'export_orientation', 'orientation', 'texture_alignment', 'enable_image_autofix', 'model_seed', 'texture_seed', 'upscale'];
const P_FIELDS = ['texture', 'pbr', 'texture_quality', 'texture_version', 'delight', 'face_limit', 'quad', 'auto_size', 'export_uv', 'export_orientation', 'orientation', 'texture_alignment', 'enable_image_autofix', 'model_seed', 'texture_seed'];

/**
 * Node data → { body (without input), warnings } or throws { problems } via the returned `problems` list.
 * Checks the documented combinations up front so a bad combination fails before any credit is spent.
 */
function buildRequest(d) {
  const problems = [];
  const warnings = [];
  const model = d.model || H_MODELS[0];
  if (!MODELS.includes(model)) problems.push(`model must be one of ${MODELS.join(', ')}`);
  const isP = P_MODELS.includes(model);
  const is35 = model === 'v3.5-20261108';
  const allowed = new Set(isP ? P_FIELDS : H_FIELDS);
  const v = {
    texture: d.texture !== false,
    pbr: d.pbr !== false,
    texture_quality: d.texture_quality || 'standard',
    geometry_quality: d.geometry_quality || 'standard',
    quad: !!d.quad,
    smart_low_poly: !!d.smart_low_poly,
    generate_parts: !!d.generate_parts,
    auto_size: !!d.auto_size,
    export_uv: d.export_uv !== false,
    orientation: d.orientation || 'default',
    texture_alignment: d.texture_alignment || 'original_image',
    enable_image_autofix: !!d.enable_image_autofix,
    upscale: !!d.upscale,
  };
  if (v.pbr && !v.texture) {
    warnings.push('pbr is on, which makes Tripo texture the model anyway (texture=true)');
    v.texture = true;
  }
  if (v.generate_parts && !isP && (v.texture || v.pbr)) problems.push('generate_parts needs texture and pbr both off (Tripo error 1004 otherwise)');
  if (v.quad && isP && model !== 'P2-20260801') problems.push('quad is only available on P2 among the P models');
  if ((v.quad || v.smart_low_poly) && is35) problems.push('quad and smart_low_poly are not available on v3.5 (preview)');
  if (v.upscale && !is35 && !isP) problems.push('upscale is only accepted by v3.5-20261108');
  if (v.generate_parts && is35) warnings.push('generate_parts on v3.5 costs 30 extra credits');
  if (v.texture_quality === 'extreme') warnings.push('texture_quality "extreme" (8K) costs extra credits');

  const faceLimit = Number(d.face_limit) || 0;
  if (faceLimit > 0) {
    let lo = 1;
    let hi;
    if (model === 'P1-20260311') [lo, hi] = [50, 20000];
    else if (model === 'P2-20260801') [lo, hi] = v.quad ? [48, 25000] : [48, 50000];
    else if (v.smart_low_poly) [lo, hi] = v.quad ? [500, 10000] : [500, 20000];
    else if (v.quad) hi = 150000;
    else if (is35) hi = v.geometry_quality === 'detailed' ? 5000000 : 2000000;
    else hi = model === 'v3.0-20250812' ? (v.geometry_quality === 'detailed' ? 2000000 : 1000000) : v.geometry_quality === 'detailed' ? 2000000 : 1500000;
    if (faceLimit < lo || faceLimit > hi) problems.push(`face_limit ${faceLimit} is outside ${lo}–${hi} for ${model}${v.quad ? ' (quad)' : ''}${v.smart_low_poly ? ' (smart low-poly)' : ''}`);
  }

  const body = { model };
  const put = (k, val) => {
    if (!allowed.has(k)) return;
    if (API_DEFAULTS[k] !== undefined && API_DEFAULTS[k] === val) return;
    body[k] = val;
  };
  for (const k of Object.keys(v)) put(k, v[k]);
  if (d.texture_version && d.texture_version !== 'auto') put('texture_version', d.texture_version);
  if (d.delight === 'on') put('delight', true);
  else if (d.delight === 'off') put('delight', false);
  if (faceLimit > 0) put('face_limit', faceLimit);
  if (d.compress === 'geometry') put('compress', 'geometry');
  if (d.export_orientation && d.export_orientation !== 'auto') put('export_orientation', d.export_orientation);
  for (const s of ['model_seed', 'texture_seed']) {
    const n = Number(d[s]);
    if (Number.isInteger(n) && n >= 0) put(s, n);
  }
  if (isP) {
    const dropped = [
      v.geometry_quality !== 'standard' && 'geometry_quality',
      v.smart_low_poly && 'smart_low_poly',
      v.generate_parts && 'generate_parts',
      d.compress === 'geometry' && 'compress',
      v.upscale && 'upscale',
    ].filter(Boolean);
    if (dropped.length) warnings.push(`${model} ignores ${dropped.join(', ')} (H-series options)`);
  }
  return { body, problems, warnings };
}

/** Guess a file extension from a URL path, a content type or the bytes. */
function extFor(url, contentType, buffer, fallback) {
  const m = String(url || '').split('?')[0].match(/\.(glb|gltf|fbx|obj|stl|usdz|png|jpe?g|webp)$/i);
  if (m) return `.${m[1].toLowerCase().replace('jpeg', 'jpg')}`;
  if (buffer?.length >= 4) {
    if (buffer.subarray(0, 4).toString() === 'glTF') return '.glb';
    if (buffer.subarray(0, 7).toString() === 'Kaydara') return '.fbx';
    if (buffer[0] === 0x89 && buffer[1] === 0x50) return '.png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
    if (buffer.subarray(8, 12).toString() === 'WEBP') return '.webp';
  }
  if (/png/.test(contentType)) return '.png';
  if (/jpe?g/.test(contentType)) return '.jpg';
  if (/webp/.test(contentType)) return '.webp';
  if (/gltf-binary/.test(contentType)) return '.glb';
  return fallback;
}

module.exports = { createTripoClient, buildRequest, extFor, TripoError, DEFAULT_BASE_URL, MODELS, H_MODELS, P_MODELS };
