const express = require('express');
const http = require('http');
const https = require('https');
const { proxyRequest, uploadImageToComfy } = require('./server/services/comfyClient');
const { listTemplates, getTemplate } = require('./server/services/templateService');
const { applyTemplateParams, applyPromptInputs, applyDefaultSeeds, applyBatchGroups } = require('./server/services/workflowBuilder');
const createTemplatesRouter = require('./server/routes/templates');
const createComfyRouter = require('./server/routes/comfy');
const createWorkflowRouter = require('./server/routes/workflow');
const createMaterialsRouter = require('./server/routes/materials');
const createAssetsRouter = require('./server/routes/assets');
const { createAssetStore } = require('./server/services/assetStore');
const { attachLiveSync } = require('./server/services/liveSync');
const { createHostGuard, publicConfig, applyConfigPatch, effectiveConfig } = require('./server/services/security');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3002;
// Only this machine by default. HOST=0.0.0.0 serves other devices on your network
// too — there is no login, so only do that on a network you trust.
const HOST = process.env.HOST || '127.0.0.1';
const hostGuard = createHostGuard({ bindHost: HOST });
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const REFERENCES_DIR = path.join(__dirname, 'references');
const CONFIG_FILE = path.join(__dirname, 'config.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(REFERENCES_DIR, { recursive: true });

// Config: config.json (not in git) on top of defaults. API keys may instead come
// from environment variables (COMFY_API_KEY, BFL_API_KEY, TRIPO_API_KEY, …), which
// win over the file. `fileConfig` is what's stored; `config` is what the app uses.
function loadConfig() {
  const defaults = { comfyUrl: process.env.COMFY_URL || 'http://localhost:8188', outputDir: process.env.OUTPUT_DIR || '' };
  if (fs.existsSync(CONFIG_FILE)) return { ...defaults, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  return defaults;
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

let fileConfig = loadConfig();
let config = effectiveConfig(fileConfig);

const MODELS_DIR = path.join(__dirname, 'models');
fs.mkdirSync(MODELS_DIR, { recursive: true });

// First: only answer requests meant for this machine (see server/services/security.js).
app.use(hostGuard.middleware);
app.use(express.json({ limit: '50mb' }));
// Routing:
//   /        → React app (public/dist) — the default
//   /app     → React app too (back-compat link)
//   /legacy  → original fabric app (public/index.html) kept as a backup
//   shared static assets (style.css, shaders, *.js, etc.) come from public/
const DIST_DIR = path.join(__dirname, 'public/dist');
app.use('/app', express.static(DIST_DIR));
app.use('/legacy', express.static('public'));
app.use(express.static(DIST_DIR)); // React app at root (its index.html)
app.use(express.static('public')); // shared assets + legacy files
app.use('/uploads', express.static(UPLOAD_DIR));
app.use('/references', express.static(REFERENCES_DIR));
app.use('/models', express.static(MODELS_DIR));

const upload = multer({ dest: UPLOAD_DIR });

// Phase 3 modular routes
app.use(createTemplatesRouter(__dirname));
app.use(createComfyRouter({ configRef: () => config, upload, UPLOAD_DIR }));
app.use(createWorkflowRouter({ rootDir: __dirname, configRef: () => config }));
app.use(createMaterialsRouter({ rootDir: __dirname, configRef: () => config })); // procedural materials (Python worker)
const assetStore = createAssetStore(__dirname);
app.use(createAssetsRouter({ rootDir: __dirname, configRef: () => config, store: assetStore })); // projects → assets → graphs (see AGENTS.md)

// ── Config ───────────────────────────────────

// Keys never leave the server: the browser only learns whether each is set.
app.get('/api/config', (req, res) => {
  res.json(publicConfig(fileConfig, config));
});

app.post('/api/config', (req, res) => {
  fileConfig = applyConfigPatch(fileConfig, req.body || {});
  saveConfig(fileConfig);
  config = effectiveConfig(fileConfig);
  res.json(publicConfig(fileConfig, config));
});

// ── Image Upload ─────────────────────────────

app.post('/api/upload', upload.single('image'), (req, res) => {
  try {
    const file = req.file;
    const ext = path.extname(file.originalname) || '.png';
    const newPath = file.path + ext;
    fs.renameSync(file.path, newPath);
    res.json({
      filename: path.basename(newPath),
      originalName: file.originalname,
      path: `/uploads/${path.basename(newPath)}`,
      comfyName: path.basename(newPath),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Reference Repository ─────────────────────
// Copies an image into references/ keyed by content hash (sha256) so the same
// image is never stored twice, then best-effort uploads it to ComfyUI so the
// reference can be wired into workflows. The board stays self-contained: it
// points at /references/<hash>.<ext>, which survives the source being moved.

app.post('/api/references', upload.single('image'), async (req, res) => {
  try {
    const file = req.file;
    const data = fs.readFileSync(file.path);
    const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);
    const ext = (path.extname(file.originalname) || '.png').toLowerCase();
    const name = `${hash}${ext}`;
    const dest = path.join(REFERENCES_DIR, name);

    let deduped = true;
    if (!fs.existsSync(dest)) {
      fs.renameSync(file.path, dest);
      deduped = false;
    } else {
      fs.unlinkSync(file.path); // identical bytes already stored — drop the temp
    }

    // Best-effort: register with ComfyUI under the same stable name so it can be
    // used as a workflow input. If ComfyUI is offline we still return the path.
    let comfyName = name;
    try {
      const mime = ext.match(/jpe?g/i) ? 'image/jpeg' : ext.match(/webp/i) ? 'image/webp' : 'image/png';
      const result = await uploadImageToComfy(config.comfyUrl, name, fs.readFileSync(dest), mime);
      comfyName = result.name || name;
    } catch (e) {
      console.warn('Reference ComfyUI upload skipped:', e.message || e.code || e);
    }

    res.json({
      path: `/references/${name}`,
      filename: name,
      comfyName,
      originalName: file.originalname,
      deduped,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 3D Model Upload ─────────────────────────

app.post('/api/models/upload', upload.single('model'), (req, res) => {
  try {
    const file = req.file;
    const ext = path.extname(file.originalname) || '.glb';
    const safeName = file.filename + ext;
    const newPath = path.join(MODELS_DIR, safeName);
    fs.renameSync(file.path, newPath);
    res.json({
      filename: safeName,
      originalName: file.originalname,
      path: `/models/${safeName}`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── ComfyUI Proxy ────────────────────────────

// ── Sidecar metadata ─────────────────────────

// Save generation output: fetch image from ComfyUI, save image + sidecar to output dir
app.post('/api/comfy/save-output', async (req, res) => {
  try {
    const { filename, subfolder, type, metadata } = req.body;
    if (!filename) return res.status(400).json({ error: 'filename required' });

    const sidecarName = filename.replace(/\.(png|jpg|jpeg|webp|gif)$/i, '.json');
    const jsonData = metadata ? JSON.stringify(metadata, null, 2) : null;

    // Always save sidecar locally in uploads/
    if (jsonData) {
      fs.writeFileSync(path.join(UPLOAD_DIR, sidecarName), jsonData);
    }

    // If output directory is configured, fetch image from ComfyUI and save both there
    const outputDir = config.outputDir;
    if (outputDir) {
      try {
        const outSubdir = subfolder ? path.join(outputDir, subfolder) : outputDir;
        fs.mkdirSync(outSubdir, { recursive: true });

        // Fetch image from ComfyUI and save to output dir
        const params = new URLSearchParams({
          filename,
          subfolder: subfolder || '',
          type: type || 'output',
        });
        const url = new URL(`${config.comfyUrl}/view?${params}`);

        await new Promise((resolve, reject) => {
          http.get(url, (resp) => {
            const imgPath = path.join(outSubdir, filename);
            const writeStream = fs.createWriteStream(imgPath);
            resp.pipe(writeStream);
            writeStream.on('finish', () => {
              console.log(`[Output] Image saved to ${imgPath}`);
              resolve();
            });
            writeStream.on('error', reject);
          }).on('error', reject);
        });

        // Save sidecar JSON alongside image
        if (jsonData) {
          const metaPath = path.join(outSubdir, sidecarName);
          fs.writeFileSync(metaPath, jsonData);
          console.log(`[Output] Sidecar saved to ${metaPath}`);
        }
      } catch (err) {
        console.error(`[Output] Failed to save to output dir: ${err.message}`);
      }
    }

    res.json({ saved: true, filename });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save a client-produced image (3D capture, Color Pick matte, processing node
// output, etc.) directly to the configured output directory + a JSON sidecar.
app.post('/api/save-image-file', upload.single('image'), (req, res) => {
  try {
    const outputDir = config.outputDir;
    if (!outputDir) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.json({ saved: false, reason: 'no output directory configured' });
    }
    if (!req.file) return res.status(400).json({ error: 'image required' });

    fs.mkdirSync(outputDir, { recursive: true });
    const filename = path.basename(req.body.filename || req.file.originalname || 'image.png');
    const dest = path.join(outputDir, filename);
    fs.copyFileSync(req.file.path, dest);
    fs.unlink(req.file.path, () => {});

    const metadata = req.body.metadata || JSON.stringify({ timestamp: new Date().toISOString() });
    const sidecar = filename.replace(/\.(png|jpe?g|webp|gif)$/i, '.json');
    fs.writeFileSync(path.join(outputDir, sidecar), metadata);

    console.log(`[Output] Saved ${dest}`);
    res.json({ saved: true, path: dest });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Prompt Library ───────────────────────────

function getPromptsDir() {
  if (config.outputDir) return path.join(config.outputDir, 'Prompts');
  return path.join(__dirname, 'prompts');
}

// List all saved prompts
app.get('/api/prompts', async (req, res) => {
  try {
    const dir = getPromptsDir();
    if (!fs.existsSync(dir)) return res.json({ prompts: [] });

    const files = await fs.promises.readdir(dir);
    const prompts = [];

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const data = JSON.parse(await fs.promises.readFile(path.join(dir, file), 'utf8'));
        prompts.push({
          filename: file,
          name: data.name || file.replace('.json', ''),
          positive: data.positive || '',
          negative: data.negative || '',
          tags: data.tags || [],
          created: data.created || null,
          modified: data.modified || null,
        });
      } catch {}
    }

    prompts.sort((a, b) => (b.modified || b.created || '').localeCompare(a.modified || a.created || ''));
    res.json({ prompts, dir });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save a prompt to the library
app.post('/api/prompts', (req, res) => {
  try {
    const { name, positive, negative, tags } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });

    const dir = getPromptsDir();
    fs.mkdirSync(dir, { recursive: true });

    const safeName = name.replace(/[^a-zA-Z0-9_\- ]/g, '').trim();
    const filename = `${safeName}.json`;
    const filePath = path.join(dir, filename);

    const existing = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};

    const data = {
      name: safeName,
      positive: positive || '',
      negative: negative || '',
      tags: tags || [],
      created: existing.created || new Date().toISOString(),
      modified: new Date().toISOString(),
    };

    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    console.log(`[Prompts] Saved: ${filePath}`);
    res.json({ saved: true, filename });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a prompt from the library
app.delete('/api/prompts/:filename', (req, res) => {
  try {
    const dir = getPromptsDir();
    const filePath = path.join(dir, path.basename(req.params.filename));
    if (!filePath.startsWith(dir)) return res.status(403).json({ error: 'Invalid path' });
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Gallery: Browse images ───────────────────

// Browse ComfyUI output history
app.get('/api/gallery', async (req, res) => {
  try {
    const histResult = await proxyRequest(config.comfyUrl, 'GET', '/history?max_items=100');
    if (histResult.status !== 200) return res.json({ images: [] });

    const images = [];
    const seen = new Set();
    const entries = Object.entries(histResult.data || {}).reverse();
    for (const [promptId, entry] of entries) {
      for (const [, nodeOut] of Object.entries(entry.outputs || {})) {
        for (const img of (nodeOut.images || nodeOut.gifs || [])) {
          const key = `${img.subfolder || ''}/${img.filename}`;
          if (seen.has(key)) continue;
          seen.add(key);
          images.push({
            filename: img.filename,
            subfolder: img.subfolder || '',
            type: img.type || 'output',
            source: 'comfy',
            promptId,
          });
        }
      }
    }
    res.json({ images });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Browse arbitrary directory
app.get('/api/gallery/dir', async (req, res) => {
  try {
    const dirPath = req.query.path;
    if (!dirPath) return res.status(400).json({ error: 'path required' });

    const resolved = path.resolve(dirPath);
    const images = [];

    async function scanDir(dir) {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.startsWith('@')) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await scanDir(fullPath);
        } else if (/\.(png|jpg|jpeg|webp|gif)$/i.test(entry.name)) {
          const stat = await fs.promises.stat(fullPath);
          if (stat.size === 0) continue;
          const relDir = path.dirname(path.relative(resolved, fullPath)) || '';
          images.push({
            filename: entry.name,
            source: 'dir',
            dirPath: path.dirname(fullPath),
            subfolder: relDir === '.' ? '' : relDir,
            size: stat.size,
            modified: stat.mtime.toISOString(),
          });
        }
      }
    }

    await scanDir(resolved);

    // Newest first
    images.sort((a, b) => new Date(b.modified) - new Date(a.modified));
    // Cap at 200 to avoid huge payloads
    images.splice(200);
    res.json({ images, dirPath: resolved });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get sidecar metadata for a gallery image (checks uploads/ for cached sidecars)
app.get('/api/gallery/sidecar', async (req, res) => {
  try {
    const { filename, dir } = req.query;
    if (!filename) return res.status(400).json({ error: 'filename required' });
    const sidecarName = filename.replace(/\.(png|jpg|jpeg|webp|gif)$/i, '.json');

    // Check dir source first (custom directory)
    if (dir) {
      const dirPath = path.resolve(dir, sidecarName);
      if (fs.existsSync(dirPath)) {
        return res.json(JSON.parse(fs.readFileSync(dirPath, 'utf8')));
      }
    }

    // Check uploads/ (our cached sidecars)
    const localPath = path.join(UPLOAD_DIR, sidecarName);
    if (fs.existsSync(localPath)) {
      return res.json(JSON.parse(fs.readFileSync(localPath, 'utf8')));
    }

    res.json(null);
  } catch (err) {
    res.json(null);
  }
});

// Serve image from arbitrary directory
app.get('/api/gallery/dir/image', (req, res) => {
  const { dir, filename } = req.query;
  if (!dir || !filename) return res.status(400).json({ error: 'dir and filename required' });
  const resolved = path.resolve(dir, path.basename(filename));
  if (!resolved.startsWith(path.resolve(dir))) return res.status(403).json({ error: 'Invalid path' });
  res.sendFile(resolved);
});

// ── 3D Mesh Proxy ────────────────────────────
// Proxy mesh files from ComfyUI output/mesh/ directory
app.get('/api/comfy/mesh', async (req, res) => {
  try {
    const filename = req.query.filename;
    if (!filename) return res.status(400).json({ error: 'filename required' });
    // Sanitize filename
    const safe = path.basename(filename);
    const params = new URLSearchParams({ filename: safe, subfolder: 'mesh', type: 'output' });
    const result = await proxyRequest(config.comfyUrl, 'GET', '/view?' + params.toString());
    if (result.status !== 200) return res.status(result.status).json({ error: 'Failed to fetch mesh from ComfyUI' });
    const ext = path.extname(safe).toLowerCase();
    const mimeTypes = { '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.obj': 'text/plain', '.fbx': 'application/octet-stream' };
    res.set('Content-Type', mimeTypes[ext] || 'application/octet-stream');
    res.set('Content-Disposition', 'inline; filename= + safe + ');
    if (Buffer.isBuffer(result.data)) {
      res.send(result.data);
    } else {
      res.send(Buffer.from(JSON.stringify(result.data)));
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save 3D model output: fetch mesh from ComfyUI, copy to output dir with rename
app.post('/api/comfy/save-mesh', async (req, res) => {
  try {
    const { filename, outputName, metadata } = req.body;
    if (!filename) return res.status(400).json({ error: 'filename required' });

    const safe = path.basename(filename);
    const ext = path.extname(safe).toLowerCase() || '.glb';
    const outputDir = config.outputDir;

    // Build output filename
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
    const baseName = outputName ? `${outputName}_${timestamp}` : `tripo_${timestamp}`;
    const outFilename = `${baseName}${ext}`;

    // Save to uploads/ dir always
    const params = new URLSearchParams({ filename: safe, subfolder: 'mesh', type: 'output' });
    const result = await proxyRequest(config.comfyUrl, 'GET', '/view?' + params.toString());

    if (result.status !== 200) {
      // Try without subfolder
      const params2 = new URLSearchParams({ filename: safe, subfolder: '', type: 'output' });
      const result2 = await proxyRequest(config.comfyUrl, 'GET', '/view?' + params2.toString());
      if (result2.status !== 200) {
        return res.status(404).json({ error: 'Mesh file not found in ComfyUI output' });
      }
      result.data = result2.data;
    }

    const meshBuffer = Buffer.isBuffer(result.data) ? result.data : Buffer.from(JSON.stringify(result.data));

    // Save to uploads/
    const localPath = path.join(UPLOAD_DIR, outFilename);
    fs.writeFileSync(localPath, meshBuffer);
    console.log(`[Mesh] Saved to ${localPath} (${(meshBuffer.length / 1024 / 1024).toFixed(1)} MB)`);

    // Save to output directory if configured
    if (outputDir) {
      try {
        const meshOutDir = path.join(outputDir, '3D');
        fs.mkdirSync(meshOutDir, { recursive: true });
        const outPath = path.join(meshOutDir, outFilename);
        fs.writeFileSync(outPath, meshBuffer);
        console.log(`[Mesh] Copied to output dir: ${outPath}`);

        // Save sidecar metadata
        if (metadata) {
          const metaPath = outPath.replace(ext, '.json');
          fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2));
        }
      } catch (err) {
        console.error(`[Mesh] Failed to save to output dir: ${err.message}`);
      }
    }

    res.json({ saved: true, filename: outFilename, localPath });
  } catch (err) {
    console.error('[Mesh save error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── SAM3 Segmentation ────────────────────────
// Run SAM3 segmentation with point prompts on an image
app.post('/api/comfy/sam3-segment', async (req, res) => {
  try {
    const { imageName, positivePoints, negativePoints } = req.body;
    if (!imageName) return res.status(400).json({ error: 'imageName required' });

    // Build a minimal workflow: LoadImage -> LoadSAM3Model -> SAM3ImageSegment -> MaskToImage -> SaveImage
    const posStr = (positivePoints && positivePoints.length > 0) ? JSON.stringify(positivePoints) : undefined;
    const negStr = (negativePoints && negativePoints.length > 0) ? JSON.stringify(negativePoints) : undefined;

    const workflow = {
      "1": {
        "class_type": "LoadImage",
        "inputs": { "image": imageName }
      },
      "2": {
        "class_type": "easy sam3ModelLoader",
        "inputs": {
          "model": "sam3_hiera_large.pt",
          "segmentor": "image",
          "device": "cuda",
          "precision": "fp16"
        }
      },
      "3": {
        "class_type": "easy sam3ImageSegmentation",
        "inputs": {
          "sam3_model": ["2", 0],
          "images": ["1", 0],
          "prompt": "",
          "threshold": 0.4,
          "keep_model_loaded": true,
          "add_background": "none",
          "detection_limit": -1
        }
      },
      "5": {
        "class_type": "MaskToImage",
        "inputs": {
          "mask": ["3", 0]
        }
      },
      "6": {
        "class_type": "SaveImage",
        "inputs": {
          "images": ["5", 0],
          "filename_prefix": "sam3_mask_bw"
        }
      }
    };

    // Add point coordinates as optional inputs
    if (posStr) workflow["3"].inputs.coordinates_positive = posStr;
    if (negStr) workflow["3"].inputs.coordinates_negative = negStr;

    const payload = { prompt: workflow };
    if (config.comfyApiKey) {
      payload.extra_data = { api_key_comfy_org: config.comfyApiKey };
    }

    // Submit workflow
    const submitResult = await proxyRequest(config.comfyUrl, 'POST', '/prompt', payload);
    if (!submitResult.data || !submitResult.data.prompt_id) {
      return res.status(500).json({ error: 'Failed to submit SAM3 workflow' });
    }

    const promptId = submitResult.data.prompt_id;

    // Poll for result (max 30 seconds)
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 500));
      const histResult = await proxyRequest(config.comfyUrl, 'GET', '/history/' + promptId);
      const entry = histResult.data?.[promptId];
      if (entry?.status?.completed) {
        // Find the mask output (node 6 = MaskToImage -> SaveImage)
        const maskOutput = entry.outputs?.['6'];
        if (maskOutput?.images?.[0]) {
          const img = maskOutput.images[0];
          return res.json({
            success: true,
            maskFilename: img.filename,
            maskUrl: '/api/comfy/view?filename=' + encodeURIComponent(img.filename) + '&subfolder=' + encodeURIComponent(img.subfolder || '') + '&type=output',
          });
        }
        return res.status(500).json({ error: 'SAM3 completed but no mask output found' });
      }
      if (entry?.status?.status_str === 'error') {
        return res.status(500).json({ error: 'SAM3 workflow failed' });
      }
    }
    res.status(504).json({ error: 'SAM3 timed out' });
  } catch (err) {
    console.error('[SAM3] Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Tripo (image → 3D) ───────────────────────
// Runs go through the run engine (node type "tripo"); this only checks the key.
app.get('/api/tripo/balance', async (req, res) => {
  const { createTripoClient, DEFAULT_BASE_URL } = require('./server/services/providers/tripo');
  const apiKey = config.tripoApiKey || process.env.TRIPO_API_KEY;
  if (!apiKey) return res.status(400).json({ ok: false, error: { code: 'TRIPO_NO_KEY', message: 'No Tripo API key configured (Settings, or POST /api/config {"tripoApiKey": …}).' } });
  try {
    const client = createTripoClient({ apiKey, baseUrl: config.tripoBaseUrl || DEFAULT_BASE_URL, requestTimeoutMs: 15000 });
    res.json({ ok: true, data: { ...(await client.getBalance()), baseUrl: client.base } });
  } catch (e) {
    res.status(e.httpStatus && e.httpStatus >= 400 ? e.httpStatus : 502).json({ ok: false, error: { code: `TRIPO_${String(e.kind || 'error').toUpperCase()}`, message: e.message, details: { tripoCode: e.tripoCode ?? undefined } } });
  }
});

// ── BFL (Flux) API ───────────────────────────

function bflRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const url = new URL('https://api.bfl.ai' + urlPath);
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method,
      headers: {
        'accept': 'application/json',
        'x-key': config.bflApiKey,
      },
    };
    if (data) {
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = https.request(opts, (res) => {
      let chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        try { resolve({ status: res.statusCode, data: JSON.parse(buf.toString()) }); }
        catch { resolve({ status: res.statusCode, data: buf.toString() }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// Submit a BFL generation request
app.post('/api/bfl/generate', async (req, res) => {
  try {
    if (!config.bflApiKey) return res.status(400).json({ error: 'BFL API key not configured. Add it in Settings.' });

    const { endpoint, prompt, params, image, mask } = req.body;
    const apiPath = endpoint || '/v1/flux-pro-1.1';

    // Build request body
    const body = { prompt };

    // Apply params
    if (params) {
      for (const [key, val] of Object.entries(params)) {
        if (key === 'model') continue; // model is used to pick endpoint
        if (val !== undefined && val !== null && val !== '') {
          // Convert numeric strings
          const num = Number(val);
          body[key] = isNaN(num) ? val : num;
        }
      }
    }

    // For inpainting — image and mask as base64
    if (image) body.image = image;
    if (mask) body.mask = mask;

    console.log(`[BFL] Submitting to ${apiPath}: prompt="${prompt?.substring(0, 60)}...", hasImage=${!!image}, imageLen=${image?.length || 0}, hasMask=${!!mask}, maskLen=${mask?.length || 0}`);
    // Debug: save image and mask to disk for inspection
    if (image) fs.writeFileSync(path.join(UPLOAD_DIR, '_debug_bfl_image.png'), Buffer.from(image, 'base64'));
    if (mask) fs.writeFileSync(path.join(UPLOAD_DIR, '_debug_bfl_mask.png'), Buffer.from(mask, 'base64'));
    console.log(`[BFL] Body keys: ${Object.keys(body).join(', ')}`);
    const result = await bflRequest('POST', apiPath, body);

    if (result.status !== 200) {
      console.error('[BFL] Submit error:', result.data);
      return res.status(result.status).json({ error: result.data?.detail || result.data || 'BFL API error' });
    }

    res.json(result.data); // { id, polling_url }
  } catch (err) {
    console.error('[BFL] Generate error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Poll a BFL generation result
app.get('/api/bfl/result/:id', async (req, res) => {
  try {
    if (!config.bflApiKey) return res.status(400).json({ error: 'BFL API key not configured' });

    const result = await bflRequest('GET', `/v1/get_result?id=${req.params.id}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download a BFL result image and save it locally (+ output dir)
app.post('/api/bfl/save', async (req, res) => {
  try {
    const { imageUrl, filename, metadata } = req.body;
    if (!imageUrl || !filename) return res.status(400).json({ error: 'imageUrl and filename required' });

    // Download image from BFL CDN
    const imgBuf = await new Promise((resolve, reject) => {
      https.get(imageUrl, (resp) => {
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => resolve(Buffer.concat(chunks)));
        resp.on('error', reject);
      }).on('error', reject);
    });

    // Save to uploads/
    const localPath = path.join(UPLOAD_DIR, filename);
    fs.writeFileSync(localPath, imgBuf);
    console.log(`[BFL] Image saved to ${localPath} (${imgBuf.length} bytes)`);

    // Save sidecar metadata
    const sidecarName = filename.replace(/\.(png|jpg|jpeg|webp)$/i, '.json');
    if (metadata) {
      fs.writeFileSync(path.join(UPLOAD_DIR, sidecarName), JSON.stringify(metadata, null, 2));
    }

    // Copy to output directory if configured
    if (config.outputDir) {
      try {
        fs.mkdirSync(config.outputDir, { recursive: true });
        fs.writeFileSync(path.join(config.outputDir, filename), imgBuf);
        if (metadata) {
          fs.writeFileSync(path.join(config.outputDir, sidecarName), JSON.stringify(metadata, null, 2));
        }
        console.log(`[BFL] Output saved to ${config.outputDir}/${filename}`);
      } catch (err) {
        console.error(`[BFL] Failed to save to output dir: ${err.message}`);
      }
    }

    res.json({ saved: true, path: `/uploads/${filename}` });
  } catch (err) {
    console.error('[BFL] Save error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Read a local image file and return base64 (for BFL inpaint)
app.get('/api/image-base64', async (req, res) => {
  try {
    const { url: imgUrl } = req.query;
    if (!imgUrl) return res.status(400).json({ error: 'url required' });

    let buf;
    if (imgUrl.startsWith('/uploads/')) {
      buf = fs.readFileSync(path.join(UPLOAD_DIR, path.basename(imgUrl)));
    } else if (imgUrl.startsWith('/api/_legacy/comfy/view')) {
      // Fetch from ComfyUI
      const parsed = new URL(imgUrl, 'http://localhost');
      const params = parsed.searchParams;
      const comfyParams = new URLSearchParams({
        filename: params.get('filename'),
        subfolder: params.get('subfolder') || '',
        type: params.get('type') || 'output',
      });
      const comfyUrl = new URL(`${config.comfyUrl}/view?${comfyParams}`);
      buf = await new Promise((resolve, reject) => {
        http.get(comfyUrl, (resp) => {
          const chunks = [];
          resp.on('data', c => chunks.push(c));
          resp.on('end', () => resolve(Buffer.concat(chunks)));
          resp.on('error', reject);
        }).on('error', reject);
      });
    } else if (imgUrl.startsWith('/api/gallery/dir/image')) {
      const parsed = new URL(imgUrl, 'http://localhost');
      const dir = parsed.searchParams.get('dir');
      const filename = parsed.searchParams.get('filename');
      buf = fs.readFileSync(path.resolve(dir, path.basename(filename)));
    } else {
      return res.status(400).json({ error: 'Unsupported image source' });
    }

    const base64 = buf.toString('base64');
    res.json({ base64 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Blockout Studio: Style Transfer Endpoint ───────────────

app.post('/api/blockout/stylize', async (req, res) => {
  try {
    const { render, refs, prompt, model } = req.body;

    if (!render) return res.status(400).json({ error: 'No render image' });
    if (!prompt) return res.status(400).json({ error: 'No prompt' });

    console.log('[Blockout] Starting stylize — model:', model, 'refs:', refs?.length || 0);

    // Helper: upload base64 image to ComfyUI
    async function uploadBase64(dataUrl, name) {
      // Strip data URL prefix
      const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '');
      const buf = Buffer.from(base64Data, 'base64');
      const ext = dataUrl.startsWith('data:image/jpeg') ? '.jpg' : '.png';
      const filename = `blockout_${name}_${Date.now()}${ext}`;

      const boundary = '----NodeFormBoundary' + Math.random().toString(36).slice(2);
      const mime = ext === '.jpg' ? 'image/jpeg' : 'image/png';

      const bodyParts = [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
        buf,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ];
      const bodyBuf = Buffer.concat(bodyParts);

      const url = new URL(config.comfyUrl + '/upload/image');
      const result = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: url.hostname, port: url.port, path: url.pathname,
          method: 'POST',
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': bodyBuf.length },
        }, (resp) => {
          let data = '';
          resp.on('data', c => data += c);
          resp.on('end', () => {
            try { resolve(JSON.parse(data)); }
            catch { reject(new Error('Upload parse failed: ' + data.substring(0, 200))); }
          });
        });
        req.on('error', reject);
        req.write(bodyBuf);
        req.end();
      });

      console.log(`[Blockout] Uploaded ${name}: ${result.name}`);
      return result.name;
    }

    // Upload render (always goes as first reference)
    const renderName = await uploadBase64(render, 'render');

    // Upload art direction refs
    const refNames = [];
    if (refs && refs.length > 0) {
      for (let i = 0; i < refs.length; i++) {
        const name = await uploadBase64(refs[i], `ref${i + 1}`);
        refNames.push(name);
      }
    }

    // All images: render first, then refs
    const allImages = [renderName, ...refNames];

    // Build workflow based on model
    const isNanaPro = model === 'nano-banana-pro';
    const classType = isNanaPro ? 'GeminiImage2Node' : 'GeminiImageNode';
    const filenamePrefix = isNanaPro ? 'blockout_pro' : 'blockout';
    const geminiModel = isNanaPro ? 'gemini-3-pro-image-preview' : 'gemini-2.5-flash-image';

    const workflow = {
      '1': {
        class_type: classType,
        inputs: {
          prompt: prompt,
          model: geminiModel,
          seed: Math.floor(Math.random() * 2147483647),
          aspect_ratio: 'auto',
          response_modalities: 'IMAGE',
          system_prompt: 'You are an expert image-generation engine specializing in style transfer and concept art. You must ALWAYS produce an image.\nThe first reference image is a 3D blockout render that defines the composition, framing, and spatial layout. Transform it using the style described in the prompt.\nIf additional reference images are provided, use them as art direction guides for color palette, mood, and artistic style.\nMaintain the composition and spatial relationships from the 3D render while applying the requested artistic transformation.',
        },
      },
      '2': {
        class_type: 'SaveImage',
        inputs: {
          filename_prefix: filenamePrefix,
          images: ['1', 0],
        },
      },
    };

    // Add resolution for Pro
    if (isNanaPro) {
      workflow['1'].inputs.resolution = '1K';
    }

    // Add LoadImage nodes for each image
    const loadNodeIds = [];
    let nodeId = 10;
    for (const imgName of allImages) {
      const id = String(nodeId);
      workflow[id] = {
        class_type: 'LoadImage',
        inputs: { image: imgName },
      };
      loadNodeIds.push(id);
      nodeId += 2;
    }

    // Wire images to Gemini node via ImageBatch chain
    if (loadNodeIds.length === 1) {
      workflow['1'].inputs.images = [loadNodeIds[0], 0];
    } else {
      // Chain ImageBatch nodes
      let batchCounter = 100;
      const firstBatchId = String(batchCounter++);
      workflow[firstBatchId] = {
        class_type: 'ImageBatch',
        inputs: {
          image1: [loadNodeIds[0], 0],
          image2: [loadNodeIds[1], 0],
        },
      };
      let lastBatchRef = [firstBatchId, 0];

      for (let i = 2; i < loadNodeIds.length; i++) {
        const nextId = String(batchCounter++);
        workflow[nextId] = {
          class_type: 'ImageBatch',
          inputs: {
            image1: lastBatchRef,
            image2: [loadNodeIds[i], 0],
          },
        };
        lastBatchRef = [nextId, 0];
      }

      workflow['1'].inputs.images = lastBatchRef;
    }

    console.log('[Blockout] Workflow built, submitting...');

    // Submit to ComfyUI
    const payload = { prompt: workflow };
    if (config.comfyApiKey) {
      payload.extra_data = { api_key_comfy_org: config.comfyApiKey };
    }

    const submitResult = await proxyRequest(config.comfyUrl, 'POST', '/prompt', payload);
    if (submitResult.status !== 200 || !submitResult.data.prompt_id) {
      throw new Error('Failed to submit workflow: ' + JSON.stringify(submitResult.data));
    }

    const promptId = submitResult.data.prompt_id;
    console.log(`[Blockout] Submitted prompt: ${promptId}`);

    // Poll for completion
    const maxWait = 120000; // 2 minutes
    const pollInterval = 2000;
    const start = Date.now();

    while (Date.now() - start < maxWait) {
      await new Promise(r => setTimeout(r, pollInterval));

      const histResult = await proxyRequest(config.comfyUrl, 'GET', `/history/${promptId}`);
      const history = histResult.data[promptId];

      if (!history) continue;

      if (history.status?.completed) {
        // Find output image
        const outputs = history.outputs;
        for (const nodeOut of Object.values(outputs)) {
          if (nodeOut.images && nodeOut.images.length > 0) {
            const img = nodeOut.images[0];
            const imageUrl = `/api/comfy/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || '')}&type=${img.type || 'output'}`;

            console.log(`[Blockout] Done! Image: ${img.filename}`);
            return res.json({ imageUrl, filename: img.filename });
          }
        }
        throw new Error('Completed but no output image found');
      }

      if (history.status?.status_str === 'error') {
        throw new Error('ComfyUI execution failed');
      }
    }

    throw new Error('Timed out waiting for result');

  } catch (err) {
    console.error('[Blockout] Error:', err);
    res.status(500).json({ error: err.message });
  }
});
// ── Start ────────────────────────────────────

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`Nodus Operandi: http://localhost:${PORT}`);
  if (HOST === '0.0.0.0' || HOST === '::') console.log('⚠ Open to other devices on your network (HOST=' + HOST + '). There is no login — use only on a trusted network.');
  console.log(`ComfyUI backend: ${config.comfyUrl}`);
});

httpServer.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\nNodus Operandi is already running on port ${PORT} (maybe started by Claude Desktop).`);
    console.error(`Open http://localhost:${PORT}/ — or to restart it, stop the running one first:`);
    console.error(process.platform === 'win32'
      ? `  Stop-Process -Id (Get-NetTCPConnection -LocalPort ${PORT} -State Listen).OwningProcess -Force`
      : `  kill $(lsof -t -i :${PORT})`);
    console.error('then run "npm start" again. (Or use another port: set PORT=3003.)\n');
    process.exit(1);
  }
  throw e;
});

// Live sync for the canvas (agent edits + run progress appear as they happen).
attachLiveSync(httpServer, assetStore.events, { allowed: hostGuard.allowed });
