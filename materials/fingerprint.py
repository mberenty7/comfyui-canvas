"""Prove a library change didn't alter any material on this machine's CPU.

    python fingerprint.py before.json        (before the change: hashes every map of every material)
    python fingerprint.py after.json before.json   (after: hashes again and lists anything that differs)

Cooks each recipe at 512 px with default sliders and with its first slider moved, seed 7. Bits can differ
between machines, so always record the baseline on the machine you compare on.
"""
import sys, os, glob, json, hashlib
HERE = os.path.dirname(os.path.abspath(__file__)); os.chdir(HERE); sys.path.insert(0, HERE)
import numpy as np
from matlib.__main__ import cook, load
from matlib import backend
size = 512
out = {}
for p in sorted(glob.glob('recipes/*.py')):
    m = load(p); name = os.path.basename(p)[:-3]
    first = next(iter(m.PARAMS)); lo, hi = m.PARAMS[first][2], m.PARAMS[first][3]
    for tag, over in (('default', {}), (first, {first: lo + .7 * (hi - lo)})):
        o = cook(m, size, 7, over)
        h = {k: hashlib.sha1(np.ascontiguousarray(backend.host(o[k])).tobytes()).hexdigest()[:16] for k in ('color', 'height', 'rough', 'metal', 'normal', 'ao')}
        h['relief'] = repr(o['relief']); h['opacity'] = None if o['opacity'] is None else hashlib.sha1(np.ascontiguousarray(backend.host(o['opacity'])).tobytes()).hexdigest()[:16]
        h['masks'] = {k: hashlib.sha1(np.ascontiguousarray(backend.host(v)).tobytes()).hexdigest()[:16] for k, v in sorted(o['masks'].items())}
        out[f'{name}/{tag}'] = h
json.dump(out, open(sys.argv[1], 'w'), indent=1)
print(len(out), 'cooks fingerprinted at', size, 'px on', backend.DEVICE)
if len(sys.argv) > 2:
    base = json.load(open(sys.argv[2])); bad = [k for k in base if base[k] != out.get(k)]
    print(f"identical: {len(base) - len(bad)} of {len(base)}"); [print("  DIFFERENT:", k) for k in bad]; sys.exit(1 if bad else 0)
