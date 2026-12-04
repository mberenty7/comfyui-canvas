# AGENTS.md — start here

ComfyUI Canvas is an agentic creative-asset tool and asset tracker. Work is organised as
**projects → assets → graphs**. Each asset (a texture, character, prop, sprite…) owns one
or more node graphs that describe how it is made, plus tracker fields (kind, status,
tags) and, later, its produced outputs. People edit graphs on the canvas; agents and
scripts edit the same records over a small REST API. The server is the source of truth.

## Run it

```bash
npm install
npm run build:web   # builds the React canvas into public/dist (needed for the UI only)
npm start           # http://localhost:3002  (PORT env var overrides)
node scripts/agent-api-smoke.mjs   # end-to-end check of the agent API; also a worked example
```

ComfyUI itself is configured via `GET/POST /api/config` (`comfyUrl`). Graph editing works
without ComfyUI running; generation does not.

## Map of the code

| Path | What it is |
|---|---|
| `server.js` | Express app: uploads, config, router registration |
| `server/services/assetStore.js` | On-disk store. `projects/<pid>/project.json`, `projects/<pid>/assets/<aid>/asset.json`. Every graph change goes through `mutateGraph()` (versioned, atomic) |
| `server/services/nodeCatalog.js` | **One declaration per node type**: sockets, settings, limits, help. Validation for every edit |
| `server/services/graphOps.js` | addNode / updateNode / deleteNode / connect / disconnect / batch ops |
| `server/routes/assets.js` | The agent API (below) |
| `server/routes/{templates,comfy,workflow}.js` | ComfyUI workflow templates and calls |
| `templates/<id>/` | ComfyUI workflows exposed as `workflow` nodes (`template.json` + API-format workflow) |
| `web/src/` | React Flow canvas (TypeScript). `ports.ts` = client socket rules, `nodes/` = node UIs |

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

## Not built yet (roadmap)

1. **Canvas on the store** — the browser UI opens assets from the server and live-syncs
   (agent edits appear on screen as they happen).
2. **Server-side runs** — `POST G/run` executes a graph headlessly (ComfyUI calls + image
   nodes), caches unchanged nodes, records each run, and saves results to the asset's
   `outputs` so agents can run graphs and look at what they made.
3. **Generic ComfyUI node** — run any API-format ComfyUI workflow, alongside curated templates.
4. **Engine bridges** — export an asset's approved outputs into a game project.
