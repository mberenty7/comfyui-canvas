// Node catalog: ONE declaration per node type — category, help, input and
// output sockets, and the settings an agent may change (types, defaults,
// limits, options). The agent API validates every edit against it and serves it
// at GET /api/catalog so an agent never has to guess a socket or setting name.
//
// Socket ids here are the exact React Flow handle ids the canvas uses, and the
// connection rules mirror web/src/ports.ts. If you add or change a node type in
// the canvas, update its declaration here too.
//
// Settings vs internal state: `settings` are what an agent (or artist) chooses.
// `internal` fields are state the app derives itself (render results, upload
// names, cached connections) — the API refuses to write them.

const { listTemplates, getTemplate } = require('./templateService');

// Same pattern as web/src/promptResolve.ts TAG_RE.
const TAG_RE = /<([a-zA-Z_][a-zA-Z0-9_]*)>/g;

const OUT = 'out';
const label = { name: 'label', type: 'string', default: '', help: 'Human-readable node name, shown on the canvas and in reports.' };
const result = ['resultUrl', 'comfyName', 'width', 'height'];

const DECLARATIONS = [
  // ── Inputs ──
  {
    type: 'prompt',
    label: 'Prompt',
    category: 'Inputs',
    help: 'Positive and negative text prompts. Connect its output to a Workflow prompt input or a Template tag.',
    inputs: [],
    outputs: [{ handle: OUT, provides: ['prompt'] }],
    settings: [
      label,
      { name: 'positive', type: 'text', default: '', help: 'What to generate.' },
      { name: 'negative', type: 'text', default: '', help: 'What to avoid.' },
    ],
  },
  {
    type: 'template',
    label: 'Template',
    category: 'Inputs',
    help:
      'A prompt with <tag> placeholders. Each unique tag becomes an input socket named tag_<tag> that accepts a prompt; unconnected tags use tagDefaults. Outputs the filled-in prompt.',
    inputs: 'dynamic: one socket tag_<name> (type prompt) per <name> placeholder in `template`',
    outputs: [{ handle: OUT, provides: ['prompt'] }],
    settings: [
      label,
      { name: 'template', type: 'text', default: 'A <style> photo of <subject>', help: 'Prompt text with <tag> placeholders.' },
      { name: 'tagDefaults', type: 'json', default: {}, help: 'Map of tag name → text used when that tag is not connected.' },
    ],
  },
  {
    type: 'image',
    label: 'Image',
    category: 'Inputs',
    help:
      'An image. Upload the file first (POST /api/upload, field "image") and pass the returned path as imageUrl and filename as comfyName.',
    inputs: [],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [
      label,
      { name: 'imageUrl', type: 'string', default: '', help: 'Server path, e.g. /uploads/abc.png.' },
      { name: 'comfyName', type: 'string', default: '', help: 'Name of the image in ComfyUI\'s input folder.' },
      { name: 'filename', type: 'string', default: '', help: 'Original file name, for display.' },
    ],
    internal: ['width', 'height', 'fileSize', 'format', 'needsComfyUpload'],
  },
  {
    type: 'reference',
    label: 'Reference',
    category: 'Inputs',
    help:
      'Moodboard reference image (also usable as an image input). Upload via POST /api/references (field "image"; deduplicated) and pass the returned path/comfyName.',
    inputs: [],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [
      label,
      { name: 'imageUrl', type: 'string', default: '', help: 'Server path, e.g. /references/<hash>.png.' },
      { name: 'comfyName', type: 'string', default: '', help: 'Name of the image in ComfyUI.' },
      { name: 'filename', type: 'string', default: '', help: 'Original file name, for display.' },
      { name: 'display', type: 'enum', options: ['color', 'grayscale', 'luminance'], default: 'color', help: 'Display mode on the canvas.' },
      { name: 'opacity', type: 'number', min: 0, max: 1, default: 1, help: 'Display opacity.' },
      { name: 'viewW', type: 'number', min: 40, default: 220, help: 'On-canvas width.' },
      { name: 'viewH', type: 'number', min: 40, default: 220, help: 'On-canvas height.' },
    ],
    internal: ['width', 'height', 'fileSize', 'format', 'crop'],
  },

  // ── Generate ──
  {
    type: 'workflow',
    label: 'Workflow',
    category: 'Generate',
    help:
      'A ComfyUI workflow template. Create it with data.templateId (see GET /api/templates); the server expands the template, so its input sockets are the template\'s input names (each type prompt or image). Tune it via paramValues.',
    inputs: 'dynamic: one socket per template input, named by the input\'s `name` (type prompt or image)',
    outputs: [{ handle: OUT, provides: ['workflow'] }],
    settings: [
      label,
      { name: 'templateId', type: 'string', required: true, help: 'Template folder id, e.g. img2img. Set on creation; fixes the node\'s sockets.' },
      { name: 'paramValues', type: 'json', default: {}, help: 'Map of template param name → value (see the template\'s params for names, types, limits).' },
    ],
    internal: ['templateName', 'templateColor', 'cost', 'inputs', 'params', 'workflow', 'connectedInputs', 'backend', 'bflEndpoint'],
  },
  {
    type: 'generate',
    label: 'Generate',
    category: 'Generate',
    help:
      'Runs the connected Workflow `count` times with seed control; result Image nodes are added next to it, linked from its output. (Runs are started from the app for now.)',
    inputs: [{ handle: 'workflow', type: 'workflow' }],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [
      label,
      { name: 'count', type: 'integer', min: 1, max: 64, default: 1, help: 'How many generations to run.' },
      { name: 'seedMode', type: 'enum', options: ['increment', 'random', 'fixed'], default: 'increment', help: 'How the seed changes between runs.' },
      { name: 'baseSeed', type: 'integer', min: 0, default: 0, help: 'Starting seed (a random one is chosen if omitted).' },
      { name: 'outputName', type: 'string', default: 'canvas_output', help: 'File name prefix for results.' },
    ],
    internal: ['connectedWorkflow'],
  },

  // ── Image AI ──
  {
    type: 'inpaint',
    label: 'Inpaint',
    category: 'Image AI',
    help: 'Pairs an image with a painted mask for inpainting workflows. The mask is painted in the app.',
    inputs: [{ handle: 'image', type: 'image' }],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [label],
    internal: ['connectedImage', 'maskComfyName', 'maskDataUrl'],
  },
  {
    type: 'paint',
    label: 'Paint',
    category: 'Image AI',
    help: 'Freehand painting over an input image. Painting happens in the app.',
    inputs: [{ handle: 'image', type: 'image' }],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [label],
    internal: result,
  },

  // ── Color ──
  {
    type: 'grade',
    label: 'Grade',
    category: 'Color',
    help: 'Color correction (RGB multiply → gain → gamma → saturation → hue). Result is computed when saved in the app.',
    inputs: [
      { handle: 'image', type: 'image' },
      { handle: 'compare', type: 'image', help: 'Optional reference shown side-by-side.' },
    ],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [
      label,
      { name: 'gain', type: 'number', min: 0, max: 4, default: 1 },
      { name: 'gamma', type: 'number', min: 0.2, max: 5, default: 1 },
      { name: 'saturation', type: 'number', min: 0, max: 3, default: 1 },
      { name: 'hue', type: 'number', min: -180, max: 180, default: 0, help: 'Hue shift in degrees.' },
      { name: 'rgb', type: 'color', default: '#ffffff', help: 'Per-channel multiply; white = no change.' },
    ],
    internal: result,
  },
  {
    type: 'overlay',
    label: 'Overlay',
    category: 'Color',
    help: 'Tints an image with a solid color through a matte (white = tinted). Result is computed when saved in the app.',
    inputs: [
      { handle: 'image', type: 'image' },
      { handle: 'matte', type: 'image' },
    ],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [
      label,
      { name: 'color', type: 'color', default: '#ff0000' },
      { name: 'opacity', type: 'number', min: 0, max: 100, default: 50, help: 'Percent.' },
      { name: 'invert', type: 'boolean', default: false, help: 'Swap the matte.' },
      { name: 'expand', type: 'integer', min: -20, max: 20, default: 0, help: 'Grow (+) or shrink (−) the matte, in pixels.' },
    ],
    internal: result,
  },

  // ── 3D ──
  {
    type: 'model',
    label: '3D Model',
    category: '3D',
    help:
      'A 3D model (.glb/.gltf/.obj/.fbx). Upload via POST /api/models/upload (field "model") and pass the returned path as modelUrl. Feeds a 3D Viewer, or a Workflow image input via captures.',
    inputs: [],
    outputs: [{ handle: OUT, provides: ['image', 'model'] }],
    settings: [
      label,
      { name: 'modelUrl', type: 'string', default: '', help: 'Server path, e.g. /models/abc.glb.' },
      { name: 'filename', type: 'string', default: '', help: 'Original file name.' },
    ],
    internal: ['comfyName', 'format', 'fileSize'],
  },
  {
    type: 'viewer',
    label: '3D Viewer',
    category: '3D',
    help: 'Opens a connected 3D Model in the app\'s three.js viewer (render modes, AO, capture to image).',
    inputs: [{ handle: 'model', type: 'model' }],
    outputs: [],
    settings: [label],
    internal: ['connectedModel'],
  },
  {
    type: 'colorpick',
    label: 'Color Pick',
    category: '3D',
    help: 'Extracts a black/white matte of all pixels near a picked color (pairs with the viewer\'s Puzzle Matte). Result is computed when saved in the app.',
    inputs: [{ handle: 'image', type: 'image' }],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [
      label,
      { name: 'pickColor', type: 'color', default: '#3cb44b' },
      { name: 'tolerance', type: 'integer', min: 0, max: 200, default: 30, help: 'Manhattan RGB distance.' },
    ],
    internal: result,
  },

  // ── Utility ──
  {
    type: 'gridjoin',
    label: 'Grid Join',
    category: 'Utility',
    help: 'Combines up to four images into one 2×2 grid. Result is computed when saved in the app.',
    inputs: [
      { handle: 'quad_tl', type: 'image' },
      { handle: 'quad_tr', type: 'image' },
      { handle: 'quad_bl', type: 'image' },
      { handle: 'quad_br', type: 'image' },
    ],
    outputs: [{ handle: OUT, provides: ['image'] }],
    settings: [label],
    internal: result,
  },
  {
    type: 'gridsplit',
    label: 'Grid Split',
    category: 'Utility',
    help: 'Splits an image into four quadrant Image nodes (run from the app).',
    inputs: [{ handle: 'image', type: 'image' }],
    outputs: [],
    settings: [label],
  },
  {
    type: 'netbox',
    label: 'Network Box',
    category: 'Utility',
    help: 'A titled, colored backdrop that groups the nodes inside its bounds; dragging it moves them.',
    inputs: [],
    outputs: [],
    settings: [
      label,
      { name: 'color', type: 'color', default: '#4a9eff' },
      { name: 'width', type: 'number', min: 140, default: 340 },
      { name: 'height', type: 'number', min: 90, default: 240 },
    ],
    internal: ['collapsed', 'contained'],
  },
  {
    type: 'note',
    label: 'Sticky Note',
    category: 'Utility',
    help: 'A free text note on the canvas.',
    inputs: [],
    outputs: [],
    settings: [
      { name: 'text', type: 'text', default: '' },
      { name: 'color', type: 'color', default: '#ffe066' },
      { name: 'viewW', type: 'number', min: 120, default: 200 },
      { name: 'viewH', type: 'number', min: 80, default: 140 },
    ],
  },
  {
    type: 'group',
    label: 'Group',
    category: 'Utility',
    help: 'A nested subgraph container; nodes inside carry data.group = this node\'s id.',
    inputs: [],
    outputs: [],
    settings: [{ ...label, default: 'Group' }],
  },
];

const BY_TYPE = new Map(DECLARATIONS.map((d) => [d.type, d]));

class CatalogError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.status = 400;
    this.details = details;
  }
}

function createNodeCatalog(rootDir) {
  function getDecl(type) {
    const decl = BY_TYPE.get(type);
    if (!decl) {
      throw new CatalogError('UNKNOWN_NODE_TYPE', `Unknown node type "${type}".`, { types: [...BY_TYPE.keys()] });
    }
    return decl;
  }

  function settingDefaults(decl) {
    const data = {};
    for (const s of decl.settings) if (s.default !== undefined) data[s.name] = JSON.parse(JSON.stringify(s.default));
    return data;
  }

  // Coerce/check one setting value against its declaration.
  function checkSetting(decl, s, value) {
    const fail = (why) => {
      throw new CatalogError('BAD_SETTING', `${decl.type}.${s.name}: ${why}`, { setting: s });
    };
    switch (s.type) {
      case 'string':
      case 'text':
        if (typeof value !== 'string') fail('expected a string');
        return value;
      case 'number':
      case 'integer': {
        const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
        if (typeof n !== 'number' || !Number.isFinite(n)) fail('expected a number');
        if (s.type === 'integer' && !Number.isInteger(n)) fail('expected an integer');
        if (s.min !== undefined && n < s.min) fail(`must be ≥ ${s.min}`);
        if (s.max !== undefined && n > s.max) fail(`must be ≤ ${s.max}`);
        return n;
      }
      case 'boolean':
        if (typeof value !== 'boolean') fail('expected true or false');
        return value;
      case 'color':
        if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) fail('expected a #rrggbb color');
        return value;
      case 'enum':
        if (!s.options.includes(value)) fail(`expected one of ${s.options.join(', ')}`);
        return value;
      case 'json':
        if (value === null || typeof value !== 'object') fail('expected a JSON object');
        return value;
      default:
        return value;
    }
  }

  /**
   * Validate a data patch: only declared settings may be written, each checked
   * against its type/limits. Internal fields and unknown keys are refused with a
   * clear error listing what IS settable.
   */
  function validatePatch(type, patch) {
    const decl = getDecl(type);
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new CatalogError('BAD_DATA', 'data must be a JSON object of setting name → value.');
    }
    const clean = {};
    for (const [key, value] of Object.entries(patch)) {
      const s = decl.settings.find((x) => x.name === key);
      if (!s) {
        const isInternal = (decl.internal || []).includes(key);
        throw new CatalogError(
          isInternal ? 'INTERNAL_FIELD' : 'UNKNOWN_SETTING',
          isInternal
            ? `${type}.${key} is internal state the app manages; it cannot be set directly.`
            : `${type} has no setting "${key}".`,
          { settings: decl.settings.map((x) => x.name) },
        );
      }
      clean[key] = checkSetting(decl, s, value);
    }
    return clean;
  }

  /** Build the initial data for a new node: declared defaults + validated overrides. */
  function buildNodeData(type, data = {}) {
    const decl = getDecl(type);
    const clean = validatePatch(type, data);
    const out = { ...settingDefaults(decl), ...clean };

    if (type === 'generate' && data.baseSeed === undefined) out.baseSeed = Math.floor(Math.random() * 999999);
    if (type === 'generate') out.connectedWorkflow = null;

    if (type === 'workflow') {
      if (!out.templateId) {
        throw new CatalogError('MISSING_TEMPLATE', 'workflow nodes need data.templateId (see GET /api/templates).', {
          templates: listTemplates(rootDir).map((t) => t.id),
        });
      }
      const t = getTemplate(rootDir, out.templateId);
      if (!t) {
        throw new CatalogError('UNKNOWN_TEMPLATE', `No workflow template "${out.templateId}".`, {
          templates: listTemplates(rootDir).map((x) => x.id),
        });
      }
      // Same shape the canvas builds in WorkflowPicker.workflowDataFromTemplate.
      const params = t.params || [];
      const paramValues = {};
      for (const p of params) paramValues[p.name] = p.default ?? '';
      Object.assign(paramValues, out.paramValues || {});
      return {
        label: out.label || '',
        templateId: t.id,
        templateName: t.name,
        templateColor: t.color || '#4a9eff',
        cost: t.cost || null,
        inputs: t.inputs || [],
        params,
        workflow: t.workflow || {},
        paramValues,
        connectedInputs: {},
        backend: t.backend || 'comfy',
        bflEndpoint: t.bfl_endpoint || '',
      };
    }
    return out;
  }

  /** The input sockets a specific node has (resolving dynamic ones). */
  function inputsFor(node) {
    const decl = getDecl(node.type);
    if (node.type === 'workflow') {
      return (node.data?.inputs || []).map((i) => ({ handle: i.name, type: i.type, label: i.label, optional: !!i.optional }));
    }
    if (node.type === 'template') {
      const seen = new Set();
      for (const m of String(node.data?.template || '').matchAll(TAG_RE)) seen.add(m[1]);
      return [...seen].map((tag) => ({ handle: `tag_${tag}`, type: 'prompt' }));
    }
    return decl.inputs;
  }

  function outputsFor(node) {
    return getDecl(node.type).outputs;
  }

  /**
   * Check a proposed wire. Returns the resolved { sourceHandle, targetHandle }
   * or throws a CatalogError naming the sockets that DO exist.
   */
  function checkConnection(source, sourceHandle, target, targetHandle) {
    if (source.id === target.id) throw new CatalogError('SELF_CONNECTION', 'A node cannot connect to itself.');
    const outs = outputsFor(source);
    if (outs.length === 0) throw new CatalogError('NO_OUTPUT', `${source.type} node "${source.id}" has no output socket.`);
    const sh = sourceHandle || outs[0].handle;
    const out = outs.find((o) => o.handle === sh);
    if (!out) {
      throw new CatalogError('UNKNOWN_SOCKET', `${source.type} has no output "${sh}".`, { outputs: outs.map((o) => o.handle) });
    }
    const ins = inputsFor(target);
    if (ins.length === 0) throw new CatalogError('NO_INPUT', `${target.type} node "${target.id}" has no input socket.`);
    const th = targetHandle || (ins.length === 1 ? ins[0].handle : null);
    if (!th) {
      throw new CatalogError('AMBIGUOUS_SOCKET', `${target.type} has several inputs; name one in targetHandle.`, {
        inputs: ins.map((i) => `${i.handle} (${i.type})`),
      });
    }
    const input = ins.find((i) => i.handle === th);
    if (!input) {
      throw new CatalogError('UNKNOWN_SOCKET', `${target.type} has no input "${th}".`, {
        inputs: ins.map((i) => `${i.handle} (${i.type})`),
      });
    }
    if (!out.provides.includes(input.type)) {
      throw new CatalogError(
        'TYPE_MISMATCH',
        `${source.type}.${sh} provides ${out.provides.join('/')} but ${target.type}.${th} expects ${input.type}.`,
      );
    }
    return { sourceHandle: sh, targetHandle: th };
  }

  function getCatalog() {
    return {
      nodeTypes: DECLARATIONS,
      portTypes: ['prompt', 'image', 'workflow', 'model'],
      notes: [
        'Socket ids are exact: use them as sourceHandle/targetHandle.',
        'Every output socket is named "out".',
        'Workflow and Template inputs are dynamic — read a node\'s actual inputs from GET …/graphs/:gid/nodes/:nid.',
      ],
    };
  }

  return { getCatalog, getDecl, buildNodeData, validatePatch, inputsFor, outputsFor, checkConnection };
}

module.exports = { createNodeCatalog, CatalogError };
