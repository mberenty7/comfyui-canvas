# AGENTS.md — start here

Nodus Operandi (short name `nodus`) is an agentic creative-asset tool and asset tracker. Work is organised as
**projects → assets → graphs**. Each asset (a texture, character, prop, sprite…) owns one
or more node graphs that describe how it is made, plus tracker fields (kind, status,
tags) and, later, its produced outputs. People edit graphs on the canvas; agents and
scripts edit the same records over a small REST API. The server is the source of truth.

## Run it

```bash
npm install
npm run build:web   # builds the React canvas into public/dist (needed for the UI only)
npm start           # http://localhost:3002  (PORT, COMFY_URL env vars override)
```

No GPU / ComfyUI handy? Use the mock — it returns distinct coloured PNGs and rejects
workflows that reference images it never received, like the real thing:

```bash
npm run mock:comfy &                       # fake ComfyUI on :8189
COMFY_URL=http://localhost:8189 npm start &
npm run test:api                           # graph editing checks (worked example)
npm run test:runs                          # build → run → cache → inspect checks (worked example)
npm run test:tripo                         # direct Tripo node against a fake Tripo (starts scripts/mock-tripo.mjs)
```

ComfyUI is configured via `GET/POST /api/config` (`comfyUrl`, `comfyApiKey`, `bflApiKey`,
`tripoApiKey`, `outputDir`). Graph editing works without ComfyUI running; runs of ComfyUI nodes do
not (except `dryRun`). Tripo and BFL nodes call their own APIs and don't need ComfyUI.

## Use it from Claude (MCP) — the easiest path

`mcp/server.mjs` exposes the canvas as MCP tools: `list_projects`, `create_project`,
`get_project`, `create_asset`, `update_asset`, `create_graph`, `get_catalog`, `read_graph`,
`edit_graph`, `run_graph`, `get_run`, `view_outputs`, `review_output`, `upload_image`,
and for building new nodes: `make_comfy_node`, `inspect_comfy`, `agent_setup`, `test_node`.
`run_graph` and `view_outputs` return **images** (numbered contact sheets with a legend of
output ids, or full-size views), so the agent sees what it made directly.

- **Claude Code**: `.mcp.json` in the repo registers it — open Claude Code in this folder and
  approve the `nodus` server.
- **Claude Desktop**: run `npm run register:desktop` in the repo folder (finds Claude Desktop's
  config, backs it up, adds `nodus` with this machine's paths), then fully quit and reopen
  Claude Desktop. Or by hand: Settings → Developer → Edit Config, add the server to
  `claude_desktop_config.json`, then fully quit and reopen Claude Desktop. Use absolute
  paths (Desktop doesn't start in this folder). Windows (double the backslashes):
  ```json
  { "mcpServers": { "nodus": {
      "command": "node",
      "args": ["C:\\path\\to\\comfyui-canvas\\mcp\\server.mjs"],
      "env": { "NODUS_URL": "http://localhost:3002" } } } }
  ```
  macOS: `"args": ["/Users/you/comfyui-canvas/mcp/server.mjs"]`. If Desktop can't find
  `node`, put its full path in `"command"` (`where node` / `which node`).
- Long runs: tool calls return after ~45 s (`NODUS_TOOL_WAIT`) with the run id while the
  run continues on the server; `get_run` with `wait: true` picks it up and shows the results.
- If the Nodus Operandi server isn't running on localhost, the MCP server starts it (log in the OS
  temp dir, `nodus-server.log`). Set `NODUS_AUTOSTART=0` to turn that off.
- Check it: `npm run mock:comfy &` then `COMFY_URL=http://localhost:8189 npm run test:mcp`.

New to it? `docs/CHAT-TUTORIAL.md` walks through using Nodus from a normal chat.

The REST API below is what the tools call; use it directly from scripts.

## Map of the code

| Path | What it is |
|---|---|
| `server.js` | Express app: uploads, config, router registration |
| `server/services/assetStore.js` | On-disk store. `projects/<pid>/project.json`, `projects/<pid>/assets/<aid>/asset.json`. Every graph change goes through `mutateGraph()` (versioned, atomic) |
| `server/services/nodeCatalog.js` | **One declaration per node type**: sockets, settings, limits, help. Validation for every edit |
| `server/services/graphOps.js` | addNode / updateNode / deleteNode / connect / disconnect / batch ops |
| `server/services/runEngine.js` | Headless runs: plan, execute, cache, run records, outputs with provenance; comfy + agent nodes |
| `server/services/genericNodes.js` | comfy/agent node kinds: validation, socket types, workflow → node inference |
| `server/services/providers/tripo.js` | Tripo v3 API client (upload, task, poll, download) + node options → request body |
| `scripts/mock-tripo.mjs` | Fake Tripo v3 API for tests (`npm run mock:tripo`, port 8190) |
| `mcp/job-server.mjs` | MCP server given to each agent-node run (get_job / submit_revision / finish) |
| `server/services/graphWorkflow.js` | Fills a ComfyUI template from graph values (port of `web/src/nodes/buildWorkflow.ts`) |
| `server/routes/assets.js` | The agent API (below) |
| `server/services/contactSheet.js` | Tiles outputs into one numbered image |
| `mcp/server.mjs` | MCP server: the agent-facing tools (thin client of the REST API) |
| `scripts/mock-comfy.mjs` | Fake ComfyUI for tests and dry runs |
| `server/routes/{templates,comfy,workflow}.js` | ComfyUI workflow templates and calls |
| `templates/<id>/` | ComfyUI workflows exposed as `workflow` nodes (`template.json` + API-format workflow) |
| `web/src/` | React Flow canvas (TypeScript). `ports.ts` = client socket rules, `nodes/` = node UIs |
| `web/src/sync.ts` | Canvas ↔ server sync: open/autosave assets, live merge, server runs |
| `web/src/tracker/` | Tracker pages: projects home, asset-type pages, detail panel |
| `web/src/panels/assetParts.tsx`, `AssetDock.tsx`, `TopBar.tsx` | Shared asset UI, editor side panel, editor top bar |
| `web/src/route.ts` | Hash routes for every page |
| `server/services/liveSync.js` | `/ws` broadcast of every store change |

## The agent API

All responses: `{ "ok": true, "data": … }` or `{ "ok": false, "error": { "code", "message", "details" } }`.
Errors say what was wrong and list the valid choices in `details` — read them and retry.

**Discover**
- `GET /api/catalog` — every node type: category, help, inputs/outputs (exact handle ids
  and port types), settings (type, default, min/max, options). Read this first.
- `GET /api/templates` — ComfyUI workflows available to `workflow` nodes.

**Projects & assets**
- `GET /api/projects` · `POST /api/projects {name}`
- `GET /api/projects/:pid` (assets list; filter with `?status=&kind=&tag=&q=`) · `PATCH {name}` · `DELETE`
- `POST /api/projects/:pid/assets {name, kind?, status?, tags?, description?}`
- `GET|PATCH|DELETE /api/projects/:pid/assets/:aid` — status is one of
  `draft, in_progress, review, approved, final`

**Graphs** — base path `G = /api/projects/:pid/assets/:aid/graphs/:gid` (every asset has `main`)
- `POST /api/projects/:pid/assets/:aid/graphs {name, id?}` — add another graph
- `GET G` — nodes with resolved `inputs`/`outputs` and what each is wired to; `?view=raw` for the stored record
- `GET G?view=text` / `GET /api/projects/:pid/assets/:aid/text` — **the graph as compact code**,
  upstream-first, wires by node id, non-default settings only. Read this to understand how an
  asset is made (and to learn from existing assets before building a new one):
  ```
  n_6283 = prompt(positive="an ornate sword, studio lighting")
  n_f357 = workflow<txt2img>(prompt=n_6283, steps=25, cfg=7, width=1024, height=1024)
  n_d308 = generate(workflow=n_f357, count=2, seedMode="fixed", baseSeed=42)
  ```
- `POST G/ops {ops:[…], expectedVersion?}` — **atomic batch; the fastest way to build**
- `POST G/nodes {type, data?, position?}` · `GET|PATCH|DELETE G/nodes/:nid`
- `POST G/edges {source, sourceHandle?, target, targetHandle?}` · `DELETE G/edges/:eid`
- `PUT G {nodes, edges, expectedVersion}` — whole-graph save (used by the UI)

Batch ops: `addNode {type, data?, position?, ref?}`, `updateNode {id, data?, position?}`,
`deleteNode {id}`, `connect {source, sourceHandle?, target, targetHandle?}`, `disconnect {id}`.
Later ops can refer to nodes added earlier in the same batch as `"$<ref>"`. If any op
fails, nothing is applied and the error names the failing op (`ops[2] (connect): …`).

```json
POST G/ops
{ "ops": [
  { "op": "addNode", "ref": "p",   "type": "prompt",   "data": { "positive": "an ornate sword" } },
  { "op": "addNode", "ref": "w",   "type": "workflow", "data": { "templateId": "txt2img" } },
  { "op": "addNode", "ref": "gen", "type": "generate", "data": { "count": 2 } },
  { "op": "connect", "source": "$p", "target": "$w", "targetHandle": "prompt" },
  { "op": "connect", "source": "$w", "target": "$gen" }
]}
```

## Running graphs and looking at results

- `POST G/run {nodes?, force?, dryRun?, wait?, timeout?}` — runs the graph on the server.
  - `nodes`: what to produce (default: every Generate, ComfyUI, Agent and Tripo node). Only their upstream runs.
  - `force`: `true` or a list of node ids to ignore the cache for.
  - `dryRun`: build the exact ComfyUI workflows (in `nodes[id].workflows`) without submitting.
  - Waits by default (`timeout` 600 s) and returns the finished run record with
    `outputDetails`; with `wait: false`, or if it takes longer, returns **202** — poll
    `GET /api/projects/:pid/assets/:aid/runs/:runId`.
- The run record has per-node `status` (`done`, `cached`, `failed`, `skipped`,
  `skipped_browser_only`), `ms`, `error {code, message}`, `warnings`, and `outputs`.
- **See a result**: each output has `url` (served by the API) and `path` (absolute local
  file). An agent on the same machine can open `path` directly as an image.
- `GET /api/projects/:pid/assets/:aid/outputs` (`?approved=true&run=&node=&kind=image|mesh`),
  `PATCH …/outputs/:oid {approved, note, tags}` to review. Approved outputs are what engine
  exports will pick up.
- `GET /api/projects/:pid/assets/:aid/contact-sheet` — outputs tiled into one numbered JPEG
  (`?outputs=o_1,o_2` or `?run=&node=&approved=&kind=`, `&limit=16&tile=256&cols=&format=png`);
  the `X-Legend` header maps tile numbers to output ids. The quickest way to compare variations.
- `GET …/runs` (history), `POST …/runs/:runId/cancel`.
- Output file URLs take `?w=128|256|512` for a small WebP thumbnail (made once, kept in
  `files/.thumbs/`). The web UI uses these everywhere except the full-size view.

Every output keeps its **provenance**: run, graph + version, node, template, resolved params,
seed, prompt text, and fingerprints of input images. That plus the graph's text view is the
full recipe for how the asset was made.

**Caching.** A Generate node's result is keyed on the template files, resolved params,
seeds, prompt text and the *content* of its input images. Same key → earlier outputs are
reused (`status: "cached"`, no ComfyUI call). Change anything upstream and only the affected
stages re-run. `seedMode: "random"` never hits the cache.

**What runs headlessly.** Prompt, Template, Image, Reference, Model (capture/model), Inpaint
(with its painted mask), Workflow and Generate — ComfyUI and BFL templates alike — plus Tripo. Generated
images feed downstream nodes directly (e.g. txt2img → img2img); with `count > 1` the first
image goes downstream. Pixel nodes (Grade, Overlay, Color Pick, Grid Join, Paint) are
computed by the canvas for now: a run reuses their last canvas result and adds a warning, or
fails with `NOT_HEADLESS` if they have none. Viewer / Grid Split are display-only and skipped.

## Procedural materials: the Material node

Tiling PBR textures made by code: no ComfyUI, GPU or credits. Set up once with
`npm run setup:materials` (makes `materials/.venv`; needs Python 3.10+), check with
`npm run test:materials`. `MATERIALS_PYTHON` or config `materialsPython` points at another Python.

**Node `material`** (category Generate): settings `material`, `values` ({ slider: number }; patches
merge, `null` resets one, changing `material` resets all), `seed` (0 = the approved look), `size`.
Outputs `basecolor`, `normal` (OpenGL), `height` (16-bit), `orm` (AO/roughness/metallic),
`opacity` (white unless the material has holes), `preview`.
Displacement (× tile width) is in each output's provenance. Every material's sliders are in the
catalog under `materials`. `POST /api/materials/preview {material, values, seed, view, quality}`
returns a quick JPEG (`view`: lit, color, normal, height, roughness).
`POST /api/materials/maps {material, values, seed, size}` returns the four maps as base64 JPEGs plus
`displacement` and `shading`, for the 3D view.

**3D view.** "View in 3D" (or double-click the preview) opens `Material3DModal.tsx` (maps up to 1024 px;
"Full detail" adds 2048 px once the sliders rest, several times slower to make); the scene is
`web/src/vendor/materialScene.ts` (three.js: draped cloth, sphere, flat ground). A recipe's `SHADING`
says how to shade it: `kind="fabric"` turns on sheen and weakens the reflection;
`kind="metal"` lights it with a softbox studio.

**How it works.** `server/services/materials.js` keeps two Python processes (`materials/worker.py`):
one for lists, previews and 3D maps, one for full-size cooks, so a long cook never freezes the
previews. Each stops after 15 idle minutes. Every request has a time limit (cooks scale with size;
`MATERIALS_TIMEOUT_MS` shortens it for tests); a stuck worker is restarted, and cancelling a run
stops its cook. The library caches by content, so a slider only redoes what depends on it. Cache
keys include a hash of the recipe and library. `npm run test:materials-worker` checks the failure
handling (unreadable reply, hang, crash, cancel) with a fake worker, no Python needed.

**GPU (in progress, branch `gpu-materials`).** `matlib/backend.py` picks where arrays live:
`MATLIB_DEVICE=cpu` (default; results are bit-identical to before), `gpu` (CuPy on an NVIDIA card), `auto`,
or `fake` (a strict CPU stand-in that refuses CPU/GPU array mixing the way CuPy does, for checking a
port without a GPU). Library rule: `np.*` given arrays dispatches to the right library; code that *creates*
arrays uses `xp.*`, SciPy image functions use `ndi.*`, and CPU-only code (numba kernels marked `@kernel`,
cKDTree, NumPy random streams) goes through `host()`/`dev()`. Ported so far: noise, blur, resampling,
maps, colour, knit (`heather_knit` runs end to end); Voronoi/cells, panels, scatter and the rest still
need porting. `python gpu_check.py [materials|all] --device gpu` (in `materials/`, with the venv's Python)
times CPU vs GPU and checks both make the same maps; `python fingerprint.py before.json` then
`python fingerprint.py after.json before.json` proves a change left every CPU result bit-identical. Nodus itself
still cooks on the CPU.

**Adding a material.** Read `materials/CHEATSHEET.md` (not the library source), then write one file
in `materials/recipes/`: `LABEL`, `VIEW`, `PARAMS` (the sliders) and `build(T, p)`. It appears in the
node after a page reload; `materials/manifest.json` is rewritten automatically — commit both. Render
every slider at min and max before calling it done (`python -m matlib sweep …`). Put a technique in
`matlib/tech.py` only when a second material could use it. Editing the library can change the look
of existing materials, so re-check them.

## Hosted 3D: the Tripo node (direct API)

Rule of thumb: **local GPU models → ComfyUI; hosted APIs (Tripo, BFL, later Nano Banana) →
direct.** ComfyUI's partner nodes only forward to the same cloud APIs, so calling them directly
needs no ComfyUI or GPU, exposes every option, and reports what each task really cost. (The
`tripo3-img2model` ComfyUI template is still there, so both paths can be compared.)

**Setup.** Create a key at https://developers.tripo3d.com/en/keys (shown once; starts `tsk_`), then
Settings → *Tripo API Key* → **Check** (shows your balance), or `POST /api/config
{"tripoApiKey": "tsk_…"}`, or the `TRIPO_API_KEY` environment variable (wins over the saved one).
The key is write-only like the others (see Security). `GET /api/tripo/balance`
checks it from scripts. Optional config: `tripoBaseUrl` (default `https://openapi.tripo3d.com/v3`;
tests point it at the mock), `tripoPollMs` (2000), `tripoTimeoutSec` (900).

**Node `tripo`** (category 3D): input `image`; outputs `model` (the mesh — `.glb`, `.fbx` with
`quad`; provides `model`, so it feeds a 3D Viewer or an agent's `mesh` input) and `preview`
(Tripo's rendered image; provides `image`). Settings mirror Tripo's v3 image-to-model options:

| Setting | Values (default) |
|---|---|
| `model` | `v3.1-20260211` (default, recommended) · `v3.0-20250812` · `v3.5-20261108` (H3.5 preview) · `P1-20260311` (low-poly) · `P2-20260801` (low-poly, quad) |
| `texture`, `pbr` | on/on. PBR forces texture on; both off = untextured (cheaper) |
| `texture_quality` | `standard` · `fast` · `detailed` · `extreme` (8K, extra cost) |
| `texture_version`, `delight` | `auto` = Tripo's default |
| `geometry_quality` | `standard` · `detailed` (H series) |
| `face_limit` | 0 = automatic; range depends on model (v3.1 ≤1.5M, quad ≤150k, smart low-poly 500–20k, P1 50–20k, P2 48–50k) |
| `quad`, `smart_low_poly`, `generate_parts`, `upscale` | off. `generate_parts` needs texture+pbr off; `upscale` is v3.5 only; v3.5 has no quad/low-poly |
| `orientation`, `texture_alignment`, `export_orientation` | `default` · `original_image` · `auto` |
| `auto_size`, `export_uv`, `compress`, `enable_image_autofix` | off · on · `none` (`geometry` = meshopt) · off |
| `model_seed`, `texture_seed` | -1 = Tripo picks; new nodes get fixed random seeds so the recipe is reproducible |

The catalog (`GET /api/catalog`) has the help text and limits for each. Combinations Tripo would
reject are refused with `TRIPO_BAD_OPTIONS` **before** anything is uploaded or paid for.

**A run** uploads the input image (`POST /files`; non-PNG/JPEG inputs are converted), creates one
task, polls it (progress shows on the node), downloads the mesh and the preview, and saves both as
outputs. Provenance: `taskId`, `model`, the exact `options` sent, seeds, input image fingerprint,
`credits` / `costAmount` / `currency` as reported by Tripo, and `filesExpireAt` (Tripo deletes its
copies after ~7 days; ours stay). The run's `cost.credits` and `cost.tripo` add them up. Cache key =
options + input image content, so an unchanged rerun costs nothing.

**Paid tasks aren't lost.** The task id is saved on the run record (`nodes[id].tripo.taskId`) and
in the asset's `tripo-pending.json` the moment Tripo returns it. Tripo has no cancel endpoint, so
a cancelled, timed-out or restart-interrupted run leaves the task running there; the next run of
the same node with the same settings and image **resumes that task** instead of paying again.

**Errors** (`RunError` codes): `TRIPO_NO_KEY`, `TRIPO_AUTH`, `TRIPO_INSUFFICIENT_BALANCE` (with
your balance), `TRIPO_RATE_LIMITED` (after honouring `Retry-After`), `TRIPO_INVALID_IMAGE`,
`TRIPO_CONTENT_POLICY`, `TRIPO_MODEL_RETIRED`, `TRIPO_BAD_OPTIONS`, `TRIPO_TASK_FAILED` (failed
tasks aren't charged), `TRIPO_TIMEOUT`, `TRIPO_UNREACHABLE`, `TRIPO_SERVER_ERROR`. `dryRun` shows
the exact request (`nodes[id].tripoRequest`) without calling Tripo.

```json
POST G/ops
{ "ops": [
  { "op": "addNode", "ref": "img", "type": "image", "data": { "imageUrl": "/uploads/crate.png" } },
  { "op": "addNode", "ref": "t", "type": "tripo", "data": { "texture_quality": "detailed", "face_limit": 20000 } },
  { "op": "connect", "source": "$img", "target": "$t" }
]}
```

## Creating new nodes (no code)

Two generic node kinds carry their implementation **inside the node**, so an agent creates
new behaviour by composing a node — and the graph stays the complete recipe:

- **`comfy`** — any ComfyUI workflow. `data.workflow` (API format), `data.inputs`
  (`[{name, type: text|image, bind:[{node, field}]}]`), `data.settings`
  (`[{name, type: text|number|integer|boolean|select|seed, bind, default, min, max, options}]`),
  `data.outputs` (`[{name, type: image|mesh, from?: [workflow node ids]}]`), `values`,
  `count`, `seedMode`. Draft one from a workflow: `POST /api/comfy/infer-node {workflow}`
  (MCP `make_comfy_node`); check it can run: `POST /api/comfy/inspect {workflow}`
  (missing node classes, checkpoints, samplers).
- **`agent`** — work done by an AI agent: `data.prompt`, `data.tools` (MCP server names,
  e.g. `["blender"]`), `data.inputs` / `data.outputs` (any socket types), `data.limits`
  `{ maxRevisions 1–50, timeLimitSec 20–7200 }`, optional `model`. Nodus runs **Claude Code
  headless** (`claude -p`) with only those MCP servers plus a job server
  (`mcp/job-server.mjs`: `get_job`, `submit_revision`, `finish`). Limits are enforced by
  Nodus: revisions past the limit are refused; at the deadline (+20 s grace) the agent is
  stopped and its best revision used. Every revision is saved as an output with its note
  and score.

Socket types: `text`, `image`, `mesh`, `json`, `any` (`text` ≈ `prompt`, `mesh` ≈ `model`).
Test one node on its own: `POST G/run {nodes:[id], inputs:{socket: {text}|{imageUrl}|{outputId}|{path}}}`
(MCP `test_node`).

**Agent setup** (`config.json` → `agent`, or `POST /api/config {"agent": …}`):
```json
"agent": {
  "command": "claude",
  "mcpServers": { "blender": { "command": "uvx", "args": ["blender-mcp"] } },
  "model": "", "permissionMode": "dontAsk", "maxTurns": 80
}
```
- `command`: Claude Code must be installed and logged in (`claude --version`). On Windows, if
  it isn't found, use the full path from `where claude`.
- Headless runs use your Claude login. If `ANTHROPIC_API_KEY` is set in the environment,
  Claude Code uses (and bills) that key instead.
- `GET /api/agent` (MCP `agent_setup`) shows the command, available tool servers and running agents.
- Tests use `scripts/mock-agent.mjs` in place of Claude: `node scripts/generic-nodes-smoke.mjs`.

## Security (local-first)

- The server listens on **this machine only** (`127.0.0.1`). To use it from other devices,
  start it with `HOST=0.0.0.0` (add hostnames they use to `ALLOWED_HOSTS=name1,name2`).
  There is no login, so only do that on a network you trust. (Reaching *out* to ComfyUI on
  another machine is unaffected.)
- Requests must be addressed to localhost, and browser requests must come from a page
  served by Nodus. Other websites and DNS-rebinding tricks get `403 FORBIDDEN_HOST`; the
  `/ws` live-sync socket applies the same rule (`server/services/security.js`).
- **API keys are write-only.** `GET /api/config` never returns them, only
  `secrets: { comfyApiKey: { set, source: "file" | "env" | null }, … }`. In `POST /api/config` a
  non-empty string sets a key, `null` removes it, and `""` leaves it unchanged. MCP server env
  values under `agent.mcpServers` are shown masked and kept when the mask is sent back.
- Keys can live in **environment variables** instead of `config.json`, and these take
  precedence: `COMFY_API_KEY`, `BFL_API_KEY`, `TRIPO_API_KEY`, `GEMINI_API_KEY`
  (Windows: `[Environment]::SetEnvironmentVariable('TRIPO_API_KEY','…','User')`, then restart
  the server).

## Rules worth knowing

- **Versions.** Each change bumps the graph's `version`. Send `expectedVersion` to make an
  edit conditional; on `409 STALE`, re-read the graph and retry. Whole-graph `PUT` requires it.
- **One wire per input.** Connecting into an occupied input replaces the old wire
  (the response lists `replaced`).
- **Ports.** Types are `prompt`, `image`, `workflow`, `model`. All outputs are handle `out`
  (except `model`, which offers `out` as image and `model` as a 3D model). `workflow` node
  inputs come from its template; `template` node inputs are `tag_<name>` for each `<name>`
  in its text.
- **Internal fields** (derived/runtime data like `connectedWorkflow`, image dimensions) are
  refused on edit. Set what the catalog lists as settings.
- A workflow node's `templateId` is fixed once created; delete and re-add to change it.
  `paramValues` patches merge, so you can change one parameter at a time.
- Files: upload images with `POST /api/upload` (field `image`), references with
  `POST /api/references`, 3D models with `POST /api/models/upload` (field `model`), then put
  the returned url/name into the node's settings.

## The web UI

`http://localhost:3002/` is a ShotGrid-style tracker:
- **Projects home** (`#/`) — project cards with thumbnails and a status breakdown.
- **Project page** (`#/p/<pid>/c/<category>`) — one page per asset type (the project's
  `categories`; an asset's `kind` is its category id, editable per project via
  `PATCH /api/projects/:pid {categories:[{id,name}]}`), plus All and Uncategorized.
  Thumbnail grid by default (S/M/L sizes, inline status, "All" grouped by type), list view
  optional. Single click → detail panel
  (tracker fields, graphs, runs, outputs/approval); double-click or Enter → graph editor.
- **Graph editor** (`#/p/<pid>/a/<aid>/g/<gid>`) — autosaves to the server (`PUT G` with
  `expectedVersion`) and listens on `/ws` (`server/services/liveSync.js`): agent edits
  merge in live (three-way, node by node — `web/src/sync.ts`); Run / ▶ Generate run on the
  server and stream progress and results back. ← returns to the asset's type page.
- **Scratch** (`#/scratch`) — the old local canvas (browser storage); "Scratch → asset" and
  "Import" on a project page turn existing canvases into assets.

An asset can have several graphs (`main` plus e.g. "variants", "texture", "lod"); each is
its own recipe with its own runs.

## Not built yet (roadmap)

0. **Nano Banana (Gemini) direct** — the next hosted API to call directly, like Tripo.
1. **Node library** — save a node or a selection as a reusable preset; insert anywhere.
2. **Subgraph and script nodes** — package a graph as one node; small sandboxed scripts.
3. **Headless pixel nodes** — Grade, Overlay, Color Pick, Grid Join computed on the server.
4. **Engine bridges** — export an asset's approved outputs into a game project.
5. **Asset briefs as checks, versions, recipes-as-examples** — see the design notes in chat history.
