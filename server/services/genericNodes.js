// Generic node kinds whose implementation lives *inside the node* — so an agent
// can create new behaviour by composing a node, not by adding code:
//
//   comfy — a ComfyUI API-format workflow plus which fields its inputs and
//           settings write to. Inputs: text | image. Outputs: image | mesh.
//   agent — a prompt, the MCP tool servers it may use (e.g. "blender") and
//           limits (revisions, time). Run headlessly by Claude Code; Nodus
//           enforces the limits. Any socket types.
//
// Sockets are declared on the node with a small set of loose types; they also
// interoperate with the built-in nodes' port types (prompt ≈ text, model ≈ mesh).

const SOCKET_TYPES = ['text', 'image', 'mesh', 'json', 'any'];
const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/i;
const SETTING_TYPES = ['text', 'number', 'integer', 'boolean', 'select', 'seed'];

class NodeSpecError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.status = 400;
    this.details = details;
  }
}
const fail = (code, msg, details) => {
  throw new NodeSpecError(code, msg, details);
};

/** Legacy port types → generic socket types. */
const canonical = (t) => ({ prompt: 'text', model: 'mesh' })[t] || t;

/** Can an output of type `out` feed an input of type `input`? */
function compatible(out, input) {
  if (input === 'any' || out === 'any') return true;
  return canonical(out) === canonical(input);
}

const GENERIC_KINDS = new Set(['comfy', 'agent']);
const isGeneric = (type) => GENERIC_KINDS.has(type);

const DEFAULTS = {
  comfy: () => ({ label: '', inputs: [], settings: [], outputs: [{ name: 'images', type: 'image' }], values: {}, workflow: {}, count: 1, seedMode: 'increment' }),
  agent: () => ({
    label: '',
    prompt: '',
    tools: [],
    inputs: [{ name: 'reference', type: 'image' }],
    outputs: [{ name: 'result', type: 'image' }],
    limits: { maxRevisions: 5, timeLimitSec: 600 },
    model: '',
  }),
};

const KEYS = {
  comfy: ['label', 'inputs', 'settings', 'outputs', 'values', 'workflow', 'count', 'seedMode', 'notes'],
  agent: ['label', 'prompt', 'tools', 'inputs', 'outputs', 'limits', 'model', 'notes'],
};

function checkSockets(kind, list, side, allowed) {
  if (!Array.isArray(list)) fail('BAD_SOCKETS', `${kind}.${side} must be an array of { name, type }.`);
  const seen = new Set();
  for (const s of list) {
    if (!s || !NAME_RE.test(s.name || '')) fail('BAD_SOCKETS', `${kind}.${side}: socket name ${JSON.stringify(s?.name)} must be letters/digits/_ (start with a letter).`);
    if (seen.has(s.name)) fail('BAD_SOCKETS', `${kind}.${side}: duplicate socket "${s.name}".`);
    seen.add(s.name);
    if (!allowed.includes(s.type)) fail('BAD_SOCKETS', `${kind}.${side}.${s.name}: type must be one of ${allowed.join(', ')}.`, { types: allowed });
  }
}

function checkBind(wf, bind, where) {
  if (!Array.isArray(bind) || bind.length === 0) fail('BAD_BIND', `${where}: "bind" must list at least one { node, field } in the workflow.`);
  for (const b of bind) {
    const n = wf[b?.node];
    if (!n) fail('BAD_BIND', `${where}: workflow has no node "${b?.node}".`, { nodes: Object.entries(wf).map(([id, x]) => `${id} (${x.class_type})`) });
    if (!b.field || typeof b.field !== 'string') fail('BAD_BIND', `${where}: bind needs a "field".`);
    if (n.inputs && !(b.field in n.inputs)) {
      fail('BAD_BIND', `${where}: ${b.node} (${n.class_type}) has no field "${b.field}".`, { fields: Object.keys(n.inputs || {}) });
    }
  }
}

function coerceSetting(s, value) {
  const where = `setting ${s.name}`;
  switch (s.type) {
    case 'number':
    case 'integer':
    case 'seed': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) fail('BAD_VALUE', `${where}: expected a number.`);
      if ((s.type === 'integer' || s.type === 'seed') && !Number.isInteger(n)) fail('BAD_VALUE', `${where}: expected an integer.`);
      if (s.min !== undefined && n < s.min) fail('BAD_VALUE', `${where}: must be ≥ ${s.min}.`);
      if (s.max !== undefined && n > s.max) fail('BAD_VALUE', `${where}: must be ≤ ${s.max}.`);
      return n;
    }
    case 'boolean':
      if (typeof value !== 'boolean') fail('BAD_VALUE', `${where}: expected true or false.`);
      return value;
    case 'select':
      if (Array.isArray(s.options) && s.options.length && !s.options.includes(value)) fail('BAD_VALUE', `${where}: expected one of ${s.options.join(', ')}.`);
      return value;
    default:
      if (typeof value !== 'string') fail('BAD_VALUE', `${where}: expected text.`);
      return value;
  }
}

/** Validate (and lightly normalise) a complete generic node's data. */
function validateGeneric(kind, data) {
  if (!isGeneric(kind)) return data;
  if (!data || typeof data !== 'object') fail('BAD_DATA', `${kind} data must be an object.`);
  for (const k of Object.keys(data)) {
    if (!KEYS[kind].includes(k) && k !== 'group') fail('UNKNOWN_SETTING', `${kind} nodes have no field "${k}".`, { fields: KEYS[kind] });
  }
  if (kind === 'comfy') {
    const wf = data.workflow;
    if (!wf || typeof wf !== 'object' || Array.isArray(wf)) fail('BAD_WORKFLOW', 'comfy.workflow must be a ComfyUI API-format workflow object ({ "<id>": { class_type, inputs } }).');
    for (const [id, n] of Object.entries(wf)) {
      if (!n || typeof n.class_type !== 'string') fail('BAD_WORKFLOW', `workflow node "${id}" needs a class_type (is this the API format? In ComfyUI: Save (API Format)).`);
    }
    checkSockets(kind, data.inputs, 'inputs', ['text', 'image']);
    checkSockets(kind, data.outputs, 'outputs', ['image', 'mesh']);
    for (const i of data.inputs) checkBind(wf, i.bind, `input ${i.name}`);
    if (!Array.isArray(data.settings)) fail('BAD_SETTINGS', 'comfy.settings must be an array.');
    const names = new Set();
    for (const s of data.settings) {
      if (!s || !NAME_RE.test(s.name || '')) fail('BAD_SETTINGS', `setting name ${JSON.stringify(s?.name)} must be letters/digits/_.`);
      if (names.has(s.name)) fail('BAD_SETTINGS', `duplicate setting "${s.name}".`);
      names.add(s.name);
      if (!SETTING_TYPES.includes(s.type)) fail('BAD_SETTINGS', `setting ${s.name}: type must be one of ${SETTING_TYPES.join(', ')}.`);
      checkBind(wf, s.bind, `setting ${s.name}`);
    }
    for (const o of data.outputs) {
      if (o.from !== undefined) {
        if (!Array.isArray(o.from)) fail('BAD_SOCKETS', `output ${o.name}: "from" must be a list of workflow node ids.`);
        for (const id of o.from) if (!wf[id]) fail('BAD_SOCKETS', `output ${o.name}: workflow has no node "${id}".`);
      }
    }
    const values = data.values || {};
    if (typeof values !== 'object' || Array.isArray(values)) fail('BAD_VALUE', 'values must be an object of setting name → value.');
    for (const [k, v] of Object.entries(values)) {
      const s = data.settings.find((x) => x.name === k);
      if (!s) fail('BAD_VALUE', `no setting "${k}".`, { settings: data.settings.map((x) => x.name) });
      values[k] = coerceSetting(s, v);
    }
    data.values = values;
    const count = Number(data.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 16) fail('BAD_VALUE', 'count must be an integer 1–16.');
    data.count = count;
    if (!['increment', 'random', 'fixed'].includes(data.seedMode ?? 'increment')) fail('BAD_VALUE', 'seedMode must be increment, random or fixed.');
  } else {
    if (typeof (data.prompt ?? '') !== 'string') fail('BAD_VALUE', 'agent.prompt must be text.');
    if (!Array.isArray(data.tools) || data.tools.some((t) => typeof t !== 'string')) fail('BAD_VALUE', 'agent.tools must be a list of MCP server names (see GET /api/agent).');
    checkSockets(kind, data.inputs, 'inputs', SOCKET_TYPES);
    checkSockets(kind, data.outputs, 'outputs', SOCKET_TYPES);
    if (!data.outputs.length) fail('BAD_SOCKETS', 'an agent node needs at least one output.');
    const l = data.limits || {};
    const mr = Number(l.maxRevisions ?? 5);
    const tl = Number(l.timeLimitSec ?? 600);
    if (!Number.isInteger(mr) || mr < 1 || mr > 50) fail('BAD_VALUE', 'limits.maxRevisions must be an integer 1–50.');
    if (!Number.isFinite(tl) || tl < 20 || tl > 7200) fail('BAD_VALUE', 'limits.timeLimitSec must be 20–7200 seconds.');
    data.limits = { ...l, maxRevisions: mr, timeLimitSec: tl };
  }
  return data;
}

function buildGeneric(kind, data = {}) {
  const out = { ...DEFAULTS[kind](), ...data };
  if (kind === 'agent') out.limits = { ...DEFAULTS.agent().limits, ...(data.limits || {}) };
  return validateGeneric(kind, out);
}

/** Merge a patch into existing generic data (values/limits merge; lists replace). */
function patchGeneric(kind, current, patch) {
  for (const k of Object.keys(patch)) {
    if (!KEYS[kind].includes(k)) fail(k === 'group' ? 'INTERNAL_FIELD' : 'UNKNOWN_SETTING', `${kind} nodes have no settable field "${k}".`, { fields: KEYS[kind] });
  }
  const next = { ...current, ...patch };
  if (patch.values) next.values = { ...(current.values || {}), ...patch.values };
  if (patch.limits) next.limits = { ...(current.limits || {}), ...patch.limits };
  return validateGeneric(kind, next);
}

const inputsOf = (node) => (node.data?.inputs || []).map((i) => ({ handle: i.name, type: i.type, label: i.label, optional: !!i.optional }));
const outputsOf = (node) => (node.data?.outputs || []).map((o) => ({ handle: o.name, provides: [o.type], label: o.label }));

/** Value of a setting for a run: explicit value, else its default, else what the workflow has. */
function settingValue(data, s) {
  if (data.values && data.values[s.name] !== undefined) return data.values[s.name];
  if (s.default !== undefined) return s.default;
  const b = s.bind?.[0];
  return b ? data.workflow?.[b.node]?.inputs?.[b.field] : undefined;
}

// ── ComfyUI workflow → comfy node (a first draft an agent or person refines) ──

const MESH_SAVE_RE = /save.*(glb|gltf|mesh|3d|obj)|(glb|mesh|3d).*save|export.*(glb|mesh)/i;

function inferComfyNode(workflow, { label = '' } = {}) {
  if (!workflow || typeof workflow !== 'object') fail('BAD_WORKFLOW', 'workflow must be a ComfyUI API-format object.');
  if (Array.isArray(workflow.nodes) && workflow.links) {
    fail('UI_FORMAT', 'This is the ComfyUI *UI* format. Export with "Save (API Format)" (enable Dev mode in ComfyUI settings) and use that file.');
  }
  const ids = Object.keys(workflow).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  const ref = (v) => (Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null);
  // Which text encoders feed a sampler's positive / negative?
  const role = {};
  for (const id of ids) {
    const n = workflow[id];
    if (!n?.inputs) continue;
    if (ref(n.inputs.positive)) role[ref(n.inputs.positive)] = role[ref(n.inputs.positive)] || 'prompt';
    if (ref(n.inputs.negative)) role[ref(n.inputs.negative)] = role[ref(n.inputs.negative)] || 'negative';
  }
  const inputs = [];
  const settings = [];
  const outputs = [];
  const notes = [];
  const used = new Set();
  const uniq = (base) => {
    let n = base;
    let i = 2;
    while (used.has(n)) n = `${base}_${i++}`;
    used.add(n);
    return n;
  };
  let images = 0;
  for (const id of ids) {
    const n = workflow[id];
    if (!n || typeof n.class_type !== 'string') fail('BAD_WORKFLOW', `node "${id}" has no class_type — is this the API format?`);
    const c = n.class_type;
    const inp = n.inputs || {};
    if (typeof inp.text === 'string' && /TextEncode|Prompt|Text/i.test(c)) {
      const name = uniq(role[id] || 'text');
      inputs.push({ name, type: 'text', bind: [{ node: id, field: 'text' }], optional: name !== 'prompt', label: name === 'prompt' ? 'Prompt' : name === 'negative' ? 'Negative' : `Text (${id})` });
    } else if (c === 'LoadImage' || c === 'LoadImageMask') {
      images++;
      const name = uniq(images === 1 ? 'image' : `image_${images}`);
      inputs.push({ name, type: 'image', bind: [{ node: id, field: 'image' }], label: `Image (${id})` });
    } else if (/KSampler|Sampler/.test(c)) {
      const seedField = 'seed' in inp ? 'seed' : 'noise_seed' in inp ? 'noise_seed' : null;
      if (seedField && typeof inp[seedField] === 'number') settings.push({ name: uniq('seed'), type: 'seed', bind: [{ node: id, field: seedField }], default: inp[seedField] });
      if (typeof inp.steps === 'number') settings.push({ name: uniq('steps'), type: 'integer', min: 1, max: 200, bind: [{ node: id, field: 'steps' }], default: inp.steps });
      if (typeof inp.cfg === 'number') settings.push({ name: uniq('cfg'), type: 'number', min: 0, max: 30, bind: [{ node: id, field: 'cfg' }], default: inp.cfg });
      if (typeof inp.denoise === 'number') settings.push({ name: uniq('denoise'), type: 'number', min: 0, max: 1, bind: [{ node: id, field: 'denoise' }], default: inp.denoise });
      if (typeof inp.sampler_name === 'string') settings.push({ name: uniq('sampler'), type: 'text', bind: [{ node: id, field: 'sampler_name' }], default: inp.sampler_name });
      if (typeof inp.scheduler === 'string') settings.push({ name: uniq('scheduler'), type: 'text', bind: [{ node: id, field: 'scheduler' }], default: inp.scheduler });
    } else if (typeof inp.ckpt_name === 'string') {
      settings.push({ name: uniq('checkpoint'), type: 'text', bind: [{ node: id, field: 'ckpt_name' }], default: inp.ckpt_name });
    } else if (/EmptyLatent|EmptySD3Latent|EmptyHunyuanLatent/.test(c)) {
      if (typeof inp.width === 'number') settings.push({ name: uniq('width'), type: 'integer', min: 64, max: 8192, bind: [{ node: id, field: 'width' }], default: inp.width });
      if (typeof inp.height === 'number') settings.push({ name: uniq('height'), type: 'integer', min: 64, max: 8192, bind: [{ node: id, field: 'height' }], default: inp.height });
    } else if (c === 'SaveImage') {
      const o = outputs.find((x) => x.type === 'image');
      if (o) o.from.push(id);
      else outputs.push({ name: 'images', type: 'image', from: [id] });
    } else if (MESH_SAVE_RE.test(c)) {
      const o = outputs.find((x) => x.type === 'mesh');
      if (o) o.from.push(id);
      else outputs.push({ name: 'mesh', type: 'mesh', from: [id] });
    }
  }
  if (!outputs.length) {
    notes.push('No SaveImage or mesh-saving node found — add one to the workflow, or declare outputs with "from".');
    outputs.push({ name: 'images', type: 'image' });
  }
  if (!inputs.length) notes.push('No text encoders or LoadImage nodes found — this node will have no inputs (its prompt is baked in).');
  if (!settings.some((s) => s.type === 'seed')) notes.push('No sampler seed found — count > 1 will repeat the same result.');
  notes.push('Review the guesses: rename sockets, drop settings you do not want exposed, add min/max/options.');
  return { data: buildGeneric('comfy', { label, inputs, settings, outputs, workflow }), notes };
}

module.exports = {
  SOCKET_TYPES,
  NodeSpecError,
  canonical,
  compatible,
  isGeneric,
  validateGeneric,
  buildGeneric,
  patchGeneric,
  inputsOf,
  outputsOf,
  settingValue,
  inferComfyNode,
};
