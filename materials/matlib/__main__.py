"""python -m matlib cook|preview|sweep recipes/x.py [--size N] [--seed N] [--set a=1 ...] [--out dir] [--ref photo] [--zoom 1] [--pitch 54]"""
import argparse, importlib.util, json, os, sys, time, types
import numpy as np
from PIL import Image, ImageDraw
from . import core, backend, __version__
from .core import *

def load(path): s = importlib.util.spec_from_file_location("recipe", path); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
def params(m, over={}):
    bad = set(over) - set(m.PARAMS)
    if bad: raise ValueError(f"unknown slider(s) {sorted(bad)}; this material has {list(m.PARAMS)}")
    return types.SimpleNamespace(**{k: float(np.clip(over.get(k, v[1]), v[2], v[3])) for k, v in m.PARAMS.items()})
def cook(m, n, seed=7, over={}):
    o = m.build(Tile(n, seed), params(m, over)); h = o["height"]; lo, hi = h.min(), h.max(); span = hi - lo
    # A flat height field (every pixel equal) would be 0/0 here: keep it flat with no relief instead of NaN maps.
    flat = not np.isfinite(span) or span < 1e-9
    o["height"] = np.zeros_like(h) if flat else (h - lo) / span; o["relief"] = 0. if flat else float(o["relief"] * span); o["normal"] = normal(o["height"], o["relief"]); o["ao"] = ao(o["height"], o["relief"]); o["opacity"] = o["masks"].pop("opacity", None)
    # Everything after this (saving, previews, seams) runs on the CPU: bring the maps home in one go.
    for k in ("color", "rough", "metal", "height", "normal", "ao", "opacity"): o[k] = host(o[k])
    o["masks"] = {k: host(v) for k, v in o["masks"].items()}; return o
def im8(x): return Image.fromarray((np.clip(x, 0, 1) * 255 + .5).astype(np.uint8))
def seams(o):
    r = {}
    for k in ("color", "height", "rough"):
        x = o[k].reshape(*o[k].shape[:2], -1); d = [abs(np.roll(x, -1, a) - x).mean((1 - a, 2)) for a in (0, 1)]
        r[k] = [round(float((q[:-1] < q[-1]).mean()), 2) for q in d]          # percentile of the wrap edge; 1.0 = suspicious
    return r
def shading(m): return dict(dict(kind="standard", shape="sphere", repeat=2), **getattr(m, "SHADING", {}))
def save(o, d, name, m, seed, over):
    os.makedirs(d, exist_ok=True); p = f"{d}/{name}_"
    im8(o["color"]).save(p + "basecolor.png"); im8(o["normal"] * .5 + .5).save(p + "normal_gl.png"); Image.fromarray((o["height"] * 65535 + .5).astype(np.uint16)).save(p + "height16.png")
    im8(np.stack([o["ao"], o["rough"], o["metal"]], -1)).save(p + "orm.png"); im8(np.ones_like(o["height"]) if o["opacity"] is None else o["opacity"]).save(p + "opacity.png")
    for k, x in o["masks"].items(): im8(x).save(f"{p}{k}_mask.png")
    json.dump(dict(name=name, library=__version__, seed=seed, displacement=round(o["relief"], 5), values=vars(params(m, over)),
        sliders={k: dict(label=v[0], default=v[1], min=v[2], max=v[3]) for k, v in m.PARAMS.items()}, seams=seams(o), shading=shading(m)), open(p + "material.json", "w"), indent=1)

@kernel
@njit(parallel=True, fastmath=True, cache=True)
def _render(h, c, n, r, a, mt, w, H, zoom, pitch, yaw, lx, ly, lz):
    N = h.shape[0]; out = np.zeros((H, w, 3), np.float32); f = 1908 / 2048 * w; p = math.radians(pitch); cp = math.cos(p); sp = math.sin(p); hm = h.max(); cam = 1.496 * sp / zoom; ox = .15; oy = .2
    q = math.sqrt(lx * lx + ly * ly + lz * lz); lx /= q; ly /= q; lz /= q; cy = math.cos(math.radians(yaw)); sy = math.sin(math.radians(yaw)); lx, ly = lx * cy - ly * sy, lx * sy + ly * cy
    for j in prange(H):
        for i in range(w):
            x = i + .5 - w / 2; y = j + .5 - H / 2; dx = x; dy = f * cp - y * sp; dz = -(y * cp + f * sp); dx, dy = dx * cy - dy * sy, dx * sy + dy * cy; q = math.sqrt(dx * dx + dy * dy + dz * dz); dx /= q; dy /= q; dz /= q
            t = (cam - hm) / -dz; te = cam / -dz; st = (te - t) / 110; hit = te
            for k in range(111):
                if cam + dz * t <= bil(h, (oy - dy * t) * N, (ox + dx * t) * N):
                    lo = t - st; hi = t
                    for _ in range(6):
                        m = (lo + hi) / 2
                        if cam + dz * m <= bil(h, (oy - dy * m) * N, (ox + dx * m) * N): hi = m
                        else: lo = m
                    hit = hi; break
                t += st
            t = hit; X = (ox + dx * t) * N; Y = (oy - dy * t) * N; z = cam + dz * t
            nx = bil(n[:, :, 0], Y, X); ny = bil(n[:, :, 1], Y, X); nz = bil(n[:, :, 2], Y, X); q = math.sqrt(nx * nx + ny * ny + nz * nz); nx /= q; ny /= q; nz /= q
            sh = 1.; ds = (hm - z) / lz / 46 + 1e-6
            for k in range(1, 47):
                s = k * ds; o = bil(h, Y - ly * s * N, X + lx * s * N) - (z + lz * s); sh = min(sh, 1 - (o + .0004) / (.0006 + .035 * s))
                if sh <= 0: sh = 0.; break
            sh = max(0., min(1., sh)); R = max(.05, bil(r, Y, X)); A = bil(a, Y, X); M = bil(mt, Y, X)
            nl = max(0., nx * lx + ny * ly + nz * lz); nv = max(.05, -(nx * dx + ny * dy + nz * dz)); hx = lx - dx; hy = ly - dy; hz = lz - dz; q = math.sqrt(hx * hx + hy * hy + hz * hz); hx /= q; hy /= q; hz /= q
            nh = max(0., nx * hx + ny * hy + nz * hz); vh = max(0., -(hx * dx + hy * dy + hz * dz)); a2 = max(R, .12) ** 4; d = a2 / (math.pi * (nh * nh * (a2 - 1) + 1) ** 2); k = (R + 1) ** 2 / 8
            G = 1 / ((nl * (1 - k) + k) * (nv * (1 - k) + k) * 4); sky = .55 + .45 * max(0., min(1., dz + 2 * nv * nz)); up = .5 + .5 * nz
            for ch in range(3):
                al = bil(c[:, :, ch], Y, X); F0 = .04 + (al - .04) * M; F = F0 + (1 - F0) * (1 - vh) ** 5; Fv = F0 + (max(1 - R, F0) - F0) * (1 - nv) ** 5; al *= 1 - M
                v = (al + min(F * d * G * math.pi, 2.)) * nl * sh * (3.1, 3.0, 2.85)[ch] + (al * up + Fv * 1.6 * sky) * (.50, .57, .66)[ch] * A
                v *= .5; out[j, i, ch] = (v * (2.51 * v + .03)) / (v * (2.43 * v + .59) + .14)
    return out
def render(o, w=1600, zoom=1., pitch=54., yaw=0., light=(-.52, .36, .66), S=2):
    f = lambda k: np.ascontiguousarray(o[k].astype(np.float32)); H = w * 9 // 16
    im = _render(f("height") * np.float32(o["relief"]), np.ascontiguousarray((o["color"] ** 2.2).astype(np.float32)), f("normal"), f("rough"), f("ao"), f("metal"), w * S, H * S, zoom, pitch, yaw, *light)
    return im8(np.clip(im, 0, 1).reshape(H, S, w, S, 3).mean((1, 3)) ** (1 / 2.2))

if __name__ == "__main__":
    a = argparse.ArgumentParser(); a.add_argument("mode"); a.add_argument("recipe"); a.add_argument("--size", type=int, default=1024); a.add_argument("--seed", type=int, default=7); a.add_argument("--set", nargs="*", default=[])
    a.add_argument("--out", default="out"); a.add_argument("--ref"); a.add_argument("--zoom", type=float, default=1.); a.add_argument("--pitch", type=float, default=54.); a.add_argument("--yaw", type=float, default=0.); a = a.parse_args()
    m = load(a.recipe); name = os.path.basename(a.recipe)[:-3]; over = {k: float(v) for k, v in (s.split("=") for s in a.set)}; os.makedirs(a.out, exist_ok=True); t = time.time()
    if a.mode == "sweep":                                    # each slider at min / default / max
        R = []
        for k, v in m.PARAMS.items():
            row = []
            for x in (v[2], v[1], v[3]):
                t = time.time(); im = render(cook(m, a.size, a.seed, {**over, k: x}), 480, a.zoom, a.pitch, a.yaw); ImageDraw.Draw(im).text((8, 6), f"{v[0]} = {x:g}  ({time.time() - t:.1f}s)", fill="white", stroke_width=2, stroke_fill="black"); row.append(np.asarray(im))
            R.append(np.hstack(row))
        Image.fromarray(np.vstack(R)).save(f"{a.out}/{name}_sweep.jpg", quality=88); sys.exit()
    o = cook(m, a.size, a.seed, over); print(f"cook {time.time() - t:.1f}s  displacement {o['relief']:.4f}  seams {seams(o)}")
    if a.mode == "cook": save(o, a.out, name, m, a.seed, over)
    im = render(o, 1600, a.zoom, a.pitch, a.yaw)
    if a.ref: r = Image.open(a.ref).convert("RGB"); r = r.resize((1600, r.height * 1600 // r.width)); im = Image.fromarray(np.vstack([np.asarray(r), np.asarray(im)]))
    im.save(f"{a.out}/{name}_preview.png")
