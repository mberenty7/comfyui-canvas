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
```

ComfyUI is configured via `GET/POST /api/config` (`comfyUrl`, `comfyApiKey`, `bflApiKey`,
`outputDir`). Graph editing works without ComfyUI running; runs do not (except `dryRun`).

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
  - `nodes`: what to produce (default: every Generate node). Only their upstream runs.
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

Every output keeps its **provenance**: run, graph + version, node, template, resolved params,
seed, prompt text, and fingerprints of input images. That plus the graph's text view is the
full recipe for how the asset was made.

**Caching.** A Generate node's result is keyed on the template files, resolved params,
seeds, prompt text and the *content* of its input images. Same key → earlier outputs are
reused (`status: "cached"`, no ComfyUI call). Change anything upstream and only the affected
stages re-run. `seedMode: "random"` never hits the cache.

**What runs headlessly.** Prompt, Template, Image, Reference, Model (capture/model), Inpaint
(with its painted mask), Workflow and Generate — ComfyUI and BFL templates alike. Generated
images feed downstream nodes directly (e.g. txt2img → img2img); with `count > 1` the first
image goes downstream. Pixel nodes (Grade, Overlay, Color Pick, Grid Join, Paint) are
computed by the canvas for now: a run reuses their last canvas result and adds a warning, or
fails with `NOT_HEADLESS` if they have none. Viewer / Grid Split are display-only and skipped.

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

1. **Node library** — save a node or a selection as a reusable preset; insert anywhere.
2. **Subgraph and script nodes** — package a graph as one node; small sandboxed scripts.
3. **Headless pixel nodes** — Grade, Overlay, Color Pick, Grid Join computed on the server.
4. **Engine bridges** — export an asset's approved outputs into a game project.
5. **Asset briefs as checks, versions, recipes-as-examples** — see the design notes in chat history.
