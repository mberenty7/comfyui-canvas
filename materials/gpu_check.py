"""Time materials on the CPU and the GPU, and check that both make the same maps.

    .venv/Scripts/python gpu_check.py                      (Windows; bin/python elsewhere)
    python gpu_check.py heather_knit aged_brick --sizes 512,1024,2048 --device gpu --out gpu-check

For each device it cooks every material cold (nothing cached), then again after moving one slider
(warm: the library's cache reuses what didn't change), at each size. Then it compares the GPU's maps with
the CPU's at --compare-size and writes side-by-side images (CPU | GPU | difference x8) to --out.
It also moves three sliders through four positions each and times every step: on a GPU a new value can
need new kernels compiled the first time (CuPy keeps them on disk), which shows up as the slowest step.
Run it twice: the second run shows times without first-time compiling.
--device fake runs the strict CPU stand-in for CuPy, for machines without a GPU.
"""
import argparse, json, os, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
MAPS = ("color", "height", "rough", "metal", "normal", "ao")

def child(a):
    """Runs in a fresh process, so MATLIB_DEVICE is read before matlib loads."""
    sys.path.insert(0, HERE)
    import numpy as np
    from matlib.__main__ import cook, load
    from matlib import backend, core
    out = dict(info=backend.info(), materials={})
    for name in a.materials:
        m = load(os.path.join(HERE, "recipes", f"{name}.py")); first = next(iter(m.PARAMS)); lo, hi = m.PARAMS[first][2], m.PARAMS[first][3]
        r = out["materials"][name] = {}
        try:
            cook(m, 256, 7, {})                                   # warm-up: CUDA start, kernel compiles (not counted)
            for size in a.sizes:
                core._memo.clear(); core._used = 0
                t = time.perf_counter(); cook(m, size, 7, {}); cold = time.perf_counter() - t
                t = time.perf_counter(); cook(m, size, 7, {first: lo + .62 * (hi - lo)}); warm = time.perf_counter() - t
                # What editing feels like: three sliders, four positions each, every step timed (new values can mean new GPU kernels to compile).
                steps = []
                for k in list(m.PARAMS)[:3]:
                    klo, khi = m.PARAMS[k][2], m.PARAMS[k][3]
                    for f in (.2, .4, .6, .8):
                        t = time.perf_counter(); cook(m, size, 7, {k: klo + f * (khi - klo)}); steps.append(time.perf_counter() - t)
                steps.sort()
                r[str(size)] = dict(cold=round(cold, 2), warm=round(warm, 2), sweep_median=round(steps[len(steps) // 2], 2), sweep_max=round(steps[-1], 2), sweep=len(steps))
            if a.dump:
                o = cook(m, a.compare_size, 7, {})
                np.savez(os.path.join(a.dump, f"{name}.npz"), **{k: o[k] for k in MAPS}, relief=o["relief"])
        except Exception as e:
            r["error"] = f"{type(e).__name__}: {e}"
    print("@@" + json.dumps(out))

def run(device, a, dump):
    env = dict(os.environ, MATLIB_DEVICE=device)
    cmd = [sys.executable, "-I", os.path.abspath(__file__), "--child", *a.materials, "--sizes", ",".join(map(str, a.sizes)), "--compare-size", str(a.compare_size)]
    if dump: cmd += ["--dump", dump]
    p = subprocess.run(cmd, env=env, capture_output=True, text=True)
    line = next((l for l in p.stdout.splitlines() if l.startswith("@@")), None)
    if not line: sys.exit(f"{device} run failed:\n{p.stdout[-3000:]}\n{p.stderr[-3000:]}")
    return json.loads(line[2:])

def compare(name, a_dir, b_dir, out_dir):
    import numpy as np
    from PIL import Image
    A, B = np.load(os.path.join(a_dir, f"{name}.npz")), np.load(os.path.join(b_dir, f"{name}.npz"))
    rows, stats = [], {}
    for k in MAPS:
        x, y = A[k].astype(np.float64), B[k].astype(np.float64); d = np.abs(x - y)
        stats[k] = dict(mean=float(d.mean() * 255), p999=float(np.quantile(d, .999) * 255), max=float(d.max() * 255), exact=bool((A[k] == B[k]).all()))
        if k in ("color", "height", "normal"):
            v = lambda z: np.clip(z * .5 + .5 if k == "normal" else z, 0, 1)
            img = lambda z: (np.repeat(z[..., None], 3, -1) if z.ndim == 2 else z)
            rows.append(np.hstack([img(v(x)), img(v(y)), img(np.clip((d if d.ndim == 2 else d.max(-1)) * 8, 0, 1))]))
    stats["relief"] = dict(cpu=float(A["relief"]), other=float(B["relief"]))
    Image.fromarray((np.vstack(rows) * 255 + .5).astype(np.uint8)).save(os.path.join(out_dir, f"{name}_cpu-vs-gpu.jpg"), quality=90)
    # In 0..255 steps: an average under 0.5 and 99.9% of pixels within 2 steps can't be told apart by eye.
    ok = all(s["mean"] < .5 and s["p999"] < 2 for kk, s in stats.items() if kk != "relief") and abs(stats["relief"]["cpu"] - stats["relief"]["other"]) <= 1e-3 * abs(stats["relief"]["cpu"]) + 1e-7
    return ok, stats

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("materials", nargs="*", default=["heather_knit"])
    ap.add_argument("--sizes", default="512,1024,2048"); ap.add_argument("--compare-size", type=int, default=1024)
    ap.add_argument("--device", default="gpu"); ap.add_argument("--out", default=os.path.join(HERE, "gpu-check"))
    ap.add_argument("--no-cpu", action="store_true", help="skip the CPU timings and comparison")
    ap.add_argument("--child", action="store_true"); ap.add_argument("--dump")
    a = ap.parse_args(); a.sizes = [int(s) for s in a.sizes.split(",")]
    if a.materials == ["all"]: a.materials = sorted(f[:-3] for f in os.listdir(os.path.join(HERE, "recipes")) if f.endswith(".py"))
    if a.child: return child(a)
    os.makedirs(a.out, exist_ok=True); cpu_dir, dev_dir = os.path.join(a.out, "cpu"), os.path.join(a.out, a.device)
    os.makedirs(cpu_dir, exist_ok=True); os.makedirs(dev_dir, exist_ok=True)
    print(f"Timing {', '.join(a.materials)} at {a.sizes} px…", flush=True)
    res = {"cpu": None if a.no_cpu else run("cpu", a, cpu_dir), a.device: run(a.device, a, dev_dir)}
    print(f"\n{a.device}: {res[a.device]['info']['name']}" + (f"  (wanted {a.device}, got {res[a.device]['info']['device']})" if res[a.device]['info']['device'] != a.device else ""))
    print(f"\n{'material':14s} {'size':>5s}   {'CPU cold':>8s} {a.device + ' cold':>9s} {'x':>5s}   {'CPU warm':>8s} {a.device + ' warm':>9s} {'x':>5s}   slider steps: median / slowest (CPU | {a.device})")
    failures = 0
    for name in a.materials:
        d = res[a.device]["materials"][name]; c = res["cpu"]["materials"][name] if res["cpu"] else {}
        if "error" in d:
            failures += 1; print(f"{name:14s} {a.device} FAILED: {d['error']}"); continue
        for size in a.sizes:
            g, s = d[str(size)], c.get(str(size))
            sp = lambda k: f"{s[k] / max(g[k], 1e-3):4.1f}x" if s else "   -"
            sw = f"{s['sweep_median']}s / {s['sweep_max']}s | " if s else ""
            print(f"{name:14s} {size:5d}   {s['cold'] if s else '-':>7}s {g['cold']:>8}s {sp('cold')}   {s['warm'] if s else '-':>7}s {g['warm']:>8}s {sp('warm')}   {sw}{g['sweep_median']}s / {g['sweep_max']}s")
    if res["cpu"]:
        print(f"\nCPU vs {a.device} maps at {a.compare_size} px (differences in 0..255 steps: mean / 99.9% of pixels / max):")
        for name in a.materials:
            if "error" in res[a.device]["materials"][name] or "error" in res["cpu"]["materials"][name]: continue
            ok, st = compare(name, cpu_dir, dev_dir, a.out); failures += not ok
            maps = {k: v for k, v in st.items() if k != "relief"}
            same = "all maps bit-identical" if all(v["exact"] for v in maps.values()) else "close, not bit-identical"
            print(f"  {'ok  ' if ok else 'DIFF'} {name:14s} ({same})")
            for k, v in maps.items(): print(f"       {k:7s} mean {v['mean']:.4f}  99.9% {v['p999']:.3f}  max {v['max']:.3f}" + ("  (identical)" if v["exact"] else ""))
        print("  (differences in 0..255 steps; under 0.5 everywhere can't be seen)")
        print(f"\nSide-by-side images (CPU | {a.device} | difference x8): {a.out}")
    json.dump(res, open(os.path.join(a.out, "results.json"), "w"), indent=1)
    sys.exit(1 if failures else 0)

if __name__ == "__main__": main()
