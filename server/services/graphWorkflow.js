// Fill a ComfyUI template with a node graph's values. Server-side port of the
// canvas's web/src/nodes/buildWorkflow.ts so graphs run the same headlessly as
// they do in the browser. Pure: callers resolve prompts and upload images first.
//
// inputValues[inputName] is one of
//   { kind: 'prompt', positive, negative }
//   { kind: 'image', comfyName, maskComfyName? }

const clone = (x) => JSON.parse(JSON.stringify(x));

/** Template params with paramValues applied, defaults filled and types coerced. */
function resolveParams(template, paramValues = {}) {
  const out = {};
  for (const p of template.params || []) {
    let v = paramValues[p.name];
    if (v === undefined || v === null || v === '') v = p.default;
    if (v === undefined) continue;
    if (p.type === 'number' || p.type === 'slider') v = parseFloat(v);
    if (p.type === 'integer' || p.type === 'seed') v = parseInt(v, 10);
    out[p.name] = v;
  }
  return out;
}

// LoadImage → ImageToMask → optional FeatherMask, feeding VAEEncodeForInpaint.
function wireMask(wf, targetNodeId, maskComfyName, feather) {
  const loadId = `${targetNodeId}_mask_load`;
  const convId = `${targetNodeId}_mask_convert`;
  wf[loadId] = { class_type: 'LoadImage', inputs: { image: maskComfyName } };
  wf[convId] = { class_type: 'ImageToMask', inputs: { image: [loadId, 0], channel: 'red' } };
  let ref = [convId, 0];
  if (feather > 0) {
    const fId = `${targetNodeId}_mask_feather`;
    wf[fId] = { class_type: 'FeatherMask', inputs: { mask: [convId, 0], left: feather, top: feather, right: feather, bottom: feather } };
    ref = [fId, 0];
  }
  for (const n of Object.values(wf)) if (n.class_type === 'VAEEncodeForInpaint') n.inputs.mask = ref;
}

function buildComfyWorkflow(template, params, inputValues) {
  const wf = clone(template.workflow || {});
  const inputs = template.inputs || [];

  for (const p of template.params || []) {
    if (p.target_node && p.target_field && wf[p.target_node] && params[p.name] !== undefined) {
      wf[p.target_node].inputs[p.target_field] = params[p.name];
    }
  }

  // Optional inputs with nothing connected drop their loader node.
  for (const input of inputs) {
    if (input.optional && !inputValues[input.name] && input.target_node) delete wf[input.target_node];
  }

  const feather = parseInt(String(params.feather ?? ''), 10) || 0;
  for (const input of inputs) {
    const v = inputValues[input.name];
    if (!v) continue;
    if (input.type === 'prompt' && v.kind === 'prompt') {
      if (input.target_positive && wf[input.target_positive.node]) wf[input.target_positive.node].inputs[input.target_positive.field] = v.positive || '';
      if (input.target_negative && wf[input.target_negative.node]) wf[input.target_negative.node].inputs[input.target_negative.field] = v.negative || '';
    } else if (input.type === 'image' && v.kind === 'image' && v.comfyName) {
      const target = input.target_node;
      if (target && wf[target]) wf[target].inputs[input.target_field || 'image'] = v.comfyName;
      if (input.uses_mask && v.maskComfyName && target) wireMask(wf, target, v.maskComfyName, feather);
      if (input.link_output) {
        const lo = input.link_output;
        if (wf[lo.to_node]) wf[lo.to_node].inputs[lo.to_field] = [lo.from_node, lo.from_output];
      }
    }
  }

  // Several images in one batch group → chained ImageBatch nodes.
  const groups = {};
  for (const input of inputs) {
    if (!input.batch_group || !inputValues[input.name]) continue;
    const g = (groups[input.batch_group] ??= { loaders: [], target: input.batch_target_node, field: input.batch_target_field });
    g.loaders.push(input.target_node);
  }
  let counter = 100;
  for (const g of Object.values(groups)) {
    const loaders = g.loaders.filter((id) => wf[id]);
    if (!loaders.length || !g.target || !wf[g.target]) continue;
    let ref = [loaders[0], 0];
    for (let i = 1; i < loaders.length; i++) {
      const id = `batch_${counter++}`;
      wf[id] = { class_type: 'ImageBatch', inputs: { image1: ref, image2: [loaders[i], 0] } };
      ref = [id, 0];
    }
    wf[g.target].inputs[g.field] = ref;
  }
  return wf;
}

/** Required inputs (non-optional) that have nothing connected. */
function missingInputs(template, inputValues) {
  return (template.inputs || []).filter((i) => !i.optional && !inputValues[i.name]).map((i) => `${i.name} (${i.type})`);
}

module.exports = { resolveParams, buildComfyWorkflow, missingInputs };
