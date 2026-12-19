# Using Nodus Operandi from a chat

A hands-on tour of driving Nodus Operandi from a normal **Claude Desktop** chat, using the
`nodus` tools. Every step is something you type into the chat. Keep
**http://localhost:3002/** open beside it and you'll watch each change happen.

---

## Before you start

- The `nodus` tools are connected in Claude Desktop: in the repo folder run
  `npm run register:desktop`, then fully quit and reopen Claude Desktop.
  In a new chat, the tools/connectors button by the message box lists **nodus**.
- You don't have to start the server yourself: the first tool call starts it.
- Claude asks permission before using a tool. Pick **Always allow** for the nodus tools
  so you aren't asked every time.
- Starting a request with **"Use nodus …"** makes it clear which tools you mean.

---

## 1. Look around

> Use nodus. What projects do I have?

> Show me the node catalog and the ComfyUI templates I can use.

Claude lists your projects and asset counts, every node type, and templates such as
txt2img, img2img, Flux, Nano Banana, Hunyuan3D and Trellis2, with their settings and costs.

---

## 2. Set up a project and its assets

> Create a project called "Dungeon Crawler". Add these assets with short briefs:
> - Hero sword (prop): the player's starting weapon, ornate but readable at small size
> - Health potion (icon): red, flat style, 256px
> - Goblin archer (character): a scrappy enemy archer, concept art

In the browser, the project appears on the home page. Each asset sits on its type's page
(Props, Icons, Characters) with status **Draft**. The brief is saved on the asset, and
Claude reads it again later.

---

## 3. Build a graph and generate

> For Hero sword, build a txt2img graph from its brief, run 4 variations and show me
> the contact sheet.

Claude:
1. writes a prompt from the brief,
2. builds the graph: Prompt → Workflow (txt2img) → Generate (4 variations),
3. runs it on your ComfyUI,
4. shows you **one image with all four results, numbered #1 to #4**, plus their seeds.

Double-click Hero sword in the browser to see the graph Claude built.

> If a run takes longer than about 45 seconds, Claude gets "still running" back and checks
> again until it's done. That's normal.

---

## 4. Review and track

> #2 is the best. Approve it with a note on why, and set Hero sword to Review.

> Show me #2 full size.

On the asset, the approved output gets a ★ and the card's status changes to **Review**.
Approved outputs become the asset's thumbnail, and later they're what gets exported to a
game.

---

## 5. Iterate

> Make the blade darker obsidian with glowing blue runes. Keep the seed of #2 and
> try 2 more variations.

> Try steps 35 and cfg 6, then compare.

Only what changed reruns: unchanged steps come from the **cache** instantly and cost nothing.

**A second stage:**

> Add an img2img stage that takes the approved image and makes a battle-worn version.

**Several graphs on one asset:**

> Add a second graph to Hero sword called "Variants" with fire, ice and poison versions.

Each graph is its own recipe with its own runs. They show as tabs in the editor.

---

## 6. Use your own images

> Upload C:\Users\me\Pictures\sword_sketch.png and use it as the source for an img2img
> version of Hero sword.

> Use these two reference images with Nano Banana to make a potion in the same style:
> C:\…\ref1.png and C:\…\ref2.png

---

## 7. Make your own nodes

### A node from any ComfyUI workflow

In ComfyUI, export your workflow with **Save (API Format)** (turn on Dev mode in
ComfyUI's settings if you don't see it). Then:

> Make a ComfyUI node from C:\Users\me\workflows\sdxl_upscale_api.json. Check it works on
> my ComfyUI, add it to Hero sword's graph after the generate step, and test it on the
> approved image.

Claude:
- drafts the node's inputs, settings and outputs,
- warns if your ComfyUI is missing a custom node or checkpoint,
- adds and wires the node,
- runs **only that node** to prove it works, and shows you the result.

### An agent node (for example image → 3D in Blender)

Needs Claude Code installed and logged in, and the Blender MCP set up in `config.json`
(see AGENTS.md → *Agent setup*). Keep Blender open with the add-on connected.

> What agent tool servers do I have?

> In Hero sword, create an agent node "Image → 3D (Blender)" that takes the approved image
> and models it as a low-poly prop: max 4 revisions, 10 minutes, outputs a mesh and a
> preview render. Test it and show me every revision.

Nodus runs Claude Code headless with Blender. It **refuses revisions past the limit** and
**stops it at the time limit**. Every revision is saved on the asset with the agent's note
and self-score.

---

## 8. Learn from what worked

> Look at the approved props in Dungeon Crawler and tell me how they were made.

> Make a "Wooden shield" prop using the same recipe as Hero sword.

Each graph reads like code, so Claude can study and reuse your best recipes.

---

## 9. Work together with the canvas

- **Watch:** open an asset's graph while Claude edits it. Nodes appear as it works.
- **Tweak by hand:** change a prompt or setting on the canvas, then:
  > I changed the prompt on Hero sword. Rerun it and compare with the previous run.
- **Bring old work in:** on a project page, **Scratch → asset** or **Import** turns old
  canvases into assets. Then:
  > Read the graph of "Knight concept" and run it.

---

## When something goes wrong

- **A run fails:**
  > Show me the last run record for Hero sword.

  It names the node and the exact error, e.g. *"ComfyUI rejected the workflow: 4 LoadImage …"*.
- **Graph changed since you read it:** if you were editing the graph on the canvas at the
  same time, Claude may be told to re-read it first. It handles this itself.
- **Missing tools:** fully quit Claude Desktop (tray icon → Quit) and reopen it.
- **Server log:** `nodus-server.log` in your temp folder (`%TEMP%`).

---

## Cheat sheet

| You want to… | Say… |
|---|---|
| See what's there | "What projects do I have?" · "Show the Props in Dungeon Crawler" |
| Start an asset | "Add a character 'Goblin archer' with a short brief" |
| Generate | "Build a txt2img graph from the brief and run 4 variations" |
| Compare | "Show me the contact sheet" · "Show #3 full size" |
| Decide | "Approve #2, note why" · "Set it to Review" |
| Iterate | "Change the prompt to … and rerun" · "Try cfg 6" |
| Chain | "Add an img2img stage on the approved image" |
| Your images | "Upload C:\…\ref.png and use it as a reference" |
| New node | "Make a ComfyUI node from C:\…\workflow_api.json and test it" |
| Agent node | "Create an agent node that … with max N revisions and M minutes" |
| Reuse | "Make X using the same recipe as Y" |
| Debug | "Show the last run record" |
