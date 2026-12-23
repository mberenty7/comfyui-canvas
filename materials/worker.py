"""Material worker: Nodus starts this once and keeps it running (server/services/materials.js).

One JSON request per line on stdin, one JSON reply per line on stdout:
  {"id", "op": "describe"}                                              -> {"materials": [...]}
  {"id", "op": "preview", "material", "values", "seed", "view", "width"} -> {"image": base64 jpeg}
  {"id", "op": "maps", "material", "values", "seed", "size"}            -> {"maps": {color, normal, orm, height, opacity if it has holes: base64 jpeg}, "displacement", "shading"}
  {"id", "op": "cook", "material", "values", "seed", "size", "dir"}      -> {"files": {socket: path}, "displacement", "seams"}
Exits when stdin closes, so it never outlives the server.
"""
import base64, glob, io, json, math, os, sys, time, traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("MATLIB_CACHE_MB", "1000")
reply_to = os.fdopen(os.dup(1), "w", encoding="utf-8")      # keep replies clean: stray prints go to stderr
os.dup2(2, 1); sys.stdout = sys.stderr

import numpy as np
from PIL import Image
from matlib.__main__ import cook, im8, load, render, save, shading

BASE_SEED = 7            # seed 0 on the node = the look each recipe was approved with
PREVIEW_SIZE = 512
VIEWS = {"color": "color", "normal": "normal", "height": "height", "roughness": "rough"}
_recipes = {}

def recipe(name):
    path = os.path.join(HERE, "recipes", os.path.basename(name) + ".py")
    if not os.path.exists(path): raise ValueError(f'no material "{name}"')
    stamp = os.path.getmtime(path)
    if _recipes.get(name, (0,))[0] != stamp: _recipes[name] = (stamp, load(path))
    return _recipes[name][1]

def step(lo, hi):
    s = (hi - lo) / 100
    return next((d for d in (1, .5, .1, .05, .01, .005, .001, .0005) if s >= d * .999), .0001)

def describe():
    out = []
    for p in sorted(glob.glob(os.path.join(HERE, "recipes", "*.py"))):
        name = os.path.basename(p)[:-3]
        try:
            m = recipe(name)
            out.append(dict(id=name, label=getattr(m, "LABEL", name.replace("_", " ").capitalize()),
                sliders=[dict(name=k, label=v[0], default=v[1], min=v[2], max=v[3], step=step(v[2], v[3])) for k, v in m.PARAMS.items()], shading=shading(m)))
        except Exception as e: out.append(dict(id=name, label=name, sliders=[], error=str(e)))
    return dict(materials=out)

def preview(r):
    m = recipe(r["material"]); view = r.get("view", "lit")
    o = cook(m, PREVIEW_SIZE, int(r.get("seed", 0)) + BASE_SEED, r.get("values") or {})
    if view in VIEWS:                                        # flat map, tiled 2x2 so repeats and seams show
        x = o[VIEWS[view]]; im = im8(x * .5 + .5 if view == "normal" else x).convert("RGB"); w, h = im.size
        t = Image.new("RGB", (w * 2, h * 2)); [t.paste(im, (i * w, j * h)) for i in (0, 1) for j in (0, 1)]; im = t.resize((w, h), Image.LANCZOS)
    else: im = render(o, int(r.get("width", 480)), S=int(r.get("quality", 2)), **getattr(m, "VIEW", {}))
    b = io.BytesIO(); im.save(b, "JPEG", quality=90); return dict(image=base64.b64encode(b.getvalue()).decode())

def maps(r):
    """Every map as a JPEG, for the 3D view."""
    m = recipe(r["material"]); o = cook(m, int(r.get("size", 1024)), int(r.get("seed", 0)) + BASE_SEED, r.get("values") or {})
    def jpg(x): b = io.BytesIO(); im8(x).save(b, "JPEG", quality=92, subsampling=0); return base64.b64encode(b.getvalue()).decode()
    return dict(maps=dict(color=jpg(o["color"]), normal=jpg(o["normal"] * .5 + .5), orm=jpg(np.stack([o["ao"], o["rough"], o["metal"]], -1)), height=jpg(o["height"]), **({} if o["opacity"] is None else dict(opacity=jpg(o["opacity"])))),
        displacement=round(float(o["relief"]), 5), shading=shading(m))

def cook_files(r):
    m = recipe(r["material"]); d = r["dir"]; seed = int(r.get("seed", 0)) + BASE_SEED; values = r.get("values") or {}
    o = cook(m, int(r.get("size", 1024)), seed, values); save(o, d, "m", m, seed, values)
    render(o, 1280, **getattr(m, "VIEW", {})).save(os.path.join(d, "m_preview.png"))
    info = json.load(open(os.path.join(d, "m_material.json")))
    files = {k: os.path.join(d, f"m_{f}.png") for k, f in dict(basecolor="basecolor", normal="normal_gl", height="height16", orm="orm", opacity="opacity", preview="preview").items()}
    return dict(files=files, displacement=info["displacement"], seams=info["seams"], library=info["library"], shading=info["shading"])

OPS = dict(describe=lambda r: describe(), preview=preview, maps=maps, cook=cook_files)

def finite(x):
    """JSON has no NaN or Infinity (Python would write them anyway, and Node can't read that): send null."""
    if isinstance(x, float): return x if math.isfinite(x) else None
    if isinstance(x, dict): return {k: finite(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)): return [finite(v) for v in x]
    return x

def main():
    for line in sys.stdin:
        if not line.strip(): continue
        r = {}
        try:
            r = json.loads(line); t = time.time(); out = OPS[r["op"]](r)
            out = dict(id=r["id"], ok=True, ms=round((time.time() - t) * 1000), **out)
        except Exception as e:
            traceback.print_exc(); out = dict(id=r.get("id"), ok=False, error=f"{type(e).__name__}: {e}")
        try: text = json.dumps(finite(out), allow_nan=False)
        except Exception as e: text = json.dumps(dict(id=out.get("id"), ok=False, error=f"reply could not be encoded: {type(e).__name__}: {e}"))
        reply_to.write(text + "\n"); reply_to.flush()

if __name__ == "__main__": main()
