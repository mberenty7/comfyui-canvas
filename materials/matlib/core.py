"""matlib.core - plumbing: tiling fields, colour layering, maps. All fields are float32 on a torus."""
import collections, hashlib, math, os
import numpy as np
from numba import njit, prange
from scipy.ndimage import gaussian_filter, map_coordinates
from scipy.spatial import cKDTree
from .backend import xp, ndi, host, dev, on_host, kernel, checksum, is_dev, ON_DEVICE, ARRAY_TYPES, DEVICE
# Arrays live on the CPU or a GPU (see backend.py). np.* functions given arrays dispatch to the right library;
# code that creates arrays uses xp.*, and code that can only run on the CPU (numba, cKDTree, NumPy random) uses host()/dev().
_l = (lambda v: xp.asarray(v)) if ON_DEVICE else (lambda v: v)   # list argument -> device array (CuPy wants arrays); unchanged on the CPU

SIM = 1024                       # simulations always run at this size => same look at any output size
_memo = collections.OrderedDict(); _used = 0
CACHE_BYTES = int(os.environ.get("MATLIB_CACHE_MB", 1500)) << 20
def _bytes(x): return x.nbytes if isinstance(x, ARRAY_TYPES) else sum(map(_bytes, x)) if isinstance(x, tuple) else 64
def memo(f):
    """Cache by argument content, so moving one slider only recomputes what depends on it."""
    def key(a):
        if ON_DEVICE and is_dev(a): return checksum(a)          # without copying it off the GPU
        if isinstance(a, np.ndarray): return hashlib.blake2b(np.ascontiguousarray(a), digest_size=12).digest() + str(a.shape).encode()
        if isinstance(a, Tile): return (a.n, a.seed)
        return repr(a)
    def g(*a, **k):
        q = (f.__name__, *map(key, a), *((n, key(v)) for n, v in sorted(k.items())))
        global _used
        if q in _memo: _memo.move_to_end(q); return _memo[q]
        r = f(*a, **k); _memo[q] = r; _used += _bytes(r)
        while _used > CACHE_BYTES and len(_memo) > 1: _used -= _bytes(_memo.popitem(last=False)[1])   # drop least recently used
        return r
    g.__name__ = f.__name__; g.__doc__ = f.__doc__; return g

# ---- small maths ----
def ss(a, b, x): t = np.clip((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t)
def lerp(a, b, t): return a + (b - a) * t
def std(x): return (x - x.mean()) / x.std()
def wrapd(d): return d - np.round(d)
@memo
def rank(x):
    r = xp.empty(x.size, np.float32); r[xp.argsort(x, None)] = xp.linspace(0, 1, x.size); return r.reshape(x.shape)
def profile(x, pts): return np.interp(x, _l([p[0] for p in pts]), _l([p[1] for p in pts])).astype(np.float32)
@memo
def blur(x, s): return ndi.gaussian_filter(x, s * len(x), mode="wrap")
def grad(h):
    n = len(h); return ((np.roll(h, -1, 1) - np.roll(h, 1, 1)) * n / 2, (np.roll(h, -1, 0) - np.roll(h, 1, 0)) * n / 2)
def warp(x, du, dv):
    n = len(x); j, i = xp.meshgrid(xp.arange(n), xp.arange(n), indexing="ij")
    return ndi.map_coordinates(x, _l([j + dv * n, i + du * n]), order=1, mode="grid-wrap")
def sample(x, u, v): return ndi.map_coordinates(x, _l([v * len(x) - .5, u * len(x) - .5]), order=1, mode="grid-wrap")
@memo
def resize(x, n):
    if n == len(x): return x
    c = (xp.arange(n) + .5) * len(x) / n - .5
    if n < len(x): x = ndi.gaussian_filter(x, .4 * len(x) / n, mode="wrap")
    return ndi.map_coordinates(x, _l(xp.meshgrid(c, c, indexing="ij")), order=3, mode="grid-wrap").astype(np.float32)

class Tile:
    """Output grid + seed. T.u, T.v in 0..1 (v down). T.sim is the fixed-size grid for simulations."""
    def __init__(s, n, seed=7): s.n, s.seed = n, seed
    @property
    def sim(s): return Tile(SIM, s.seed)
    @property
    def u(s): return xp.meshgrid((xp.arange(s.n) + .5) / s.n, (xp.arange(s.n) + .5) / s.n)[0]
    @property
    def v(s): return s.u.T
    def rng(s, id): return np.random.default_rng(s.seed * 1000 + id)   # always NumPy's, on the CPU: same seed, same layout on any device
    def noise(s, id, lo=1, hi=300, beta=1., stretch=(1, 1)): return _noise(s, id, lo, hi, beta, stretch)
    def up(s, *xs): r = [resize(x.astype(np.float32), s.n) for x in xs]; return r[0] if len(r) == 1 else r

@memo
def _noise(T, id, lo, hi, beta, stretch):
    M = 1024; n = T.n; f = xp.fft.fftfreq(M, 1 / M); a, b = xp.meshgrid(f * stretch[0], f * stretch[1])
    k = np.hypot(a, b); k[0, 0] = 1
    amp = k ** (-beta - 1) * (1 - np.exp(-(k / lo) ** 4)) * np.exp(-(k / hi) ** 2)
    amp[0, 0] = 0; amp[M // 2] = 0; amp[:, M // 2] = 0
    S = xp.fft.fftshift(xp.fft.fft2(dev(T.rng(id).standard_normal((M, M)))) * amp)
    if n > M: S = xp.pad(S, (n - M) // 2)
    elif n < M: p = (M - n) // 2; S = S[p:p + n, p:p + n]
    x = xp.fft.ifft2(xp.fft.ifftshift(S)).real
    return ((x - x.mean()) / x.std()).astype(np.float32)

# ---- colour ----
def _rgb(h): return np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)], np.float32) / 255
def rgb(h): return dev(_rgb(h))
def ramp(t, *hexes):
    """ramp(field, '2e3237', (.35,'4c5057'), 'a09da2') - 0..1 field to colour; bare hexes are the ends."""
    st = [(h if isinstance(h, tuple) else (i / (len(hexes) - 1), h)) for i, h in enumerate(hexes)]
    t = np.clip(t, 0, 1); return np.stack([np.interp(t, _l([s[0] for s in st]), _l([_rgb(s[1])[i] for s in st])) for i in range(3)], -1).astype(np.float32)

class Surface:
    """Stacks colour/roughness/metal layers. paint(colour, mask, rough=, metal=) ; shade(field) multiplies colour."""
    def __init__(s, color, rough=.8, metal=0.):
        s.c = color; s.r = xp.full(color.shape[:2], rough, np.float32) if np.isscalar(rough) else rough; s.m = xp.full(color.shape[:2], metal, np.float32)
    def paint(s, col, mask, rough=None, metal=None):
        if isinstance(col, str): col = rgb(col)
        s.c = s.c + (col - s.c) * mask[..., None]
        if rough is not None: s.r = lerp(s.r, rough, mask)
        if metal is not None: s.m = lerp(s.m, metal, mask)
        return s
    def shade(s, f): s.c = s.c * f[..., None]; return s
    def out(s, height, relief, **masks):
        """relief = full height range / tile width. A mask named opacity (1 solid, 0 hole) becomes the opacity map."""
        return dict(color=np.clip(s.c, 0, 1), rough=np.clip(s.r, .04, 1), metal=np.clip(s.m, 0, 1), height=height, relief=relief, masks=masks)

# ---- maps ----
def normal(h, sc):
    gx, gy = grad(h); n = np.stack([-gx * sc, gy * sc, np.ones_like(h)], -1); return n / xp.linalg.norm(n, axis=-1, keepdims=True)
def ao(h, sc):
    o = sum(np.clip(blur(h, s) - h, 0, None) * sc / s * w for s, w in ((.0015, .5), (.004, .8), (.010, 1.), (.024, 1.1))); return np.exp(-o)

# ---- kernels ----
@njit(fastmath=True, inline="always")
def bil(a, y, x):
    n = a.shape[0]; fy = math.floor(y); fx = math.floor(x); ty = y - fy; tx = x - fx
    j = int(fy) % n; i = int(fx) % n; J = (j + 1) % n; I = (i + 1) % n
    return (a[j, i] * (1 - tx) + a[j, I] * tx) * (1 - ty) + (a[J, i] * (1 - tx) + a[J, I] * tx) * ty

@kernel
@njit(parallel=True, fastmath=True, cache=True)
def _lic(a, vx, vy, steps):
    n = a.shape[0]; o = np.empty_like(a)
    for j in prange(n):
        for i in range(n):
            s = a[j, i]; w = 1.
            for sg in (-1., 1.):
                x = float(i); y = float(j); px = vx[j, i] * sg; py = vy[j, i] * sg
                for k in range(steps):
                    x += px; y += py; g = 1 - (k + 1) / (steps + 1); s += g * bil(a, y, x); w += g
                    qx = vx[int(round(y)) % n, int(round(x)) % n]; qy = vy[int(round(y)) % n, int(round(x)) % n]
                    if qx * px + qy * py < 0: qx = -qx; qy = -qy
                    px = qx; py = qy
            o[j, i] = s / w
    return o
@memo
def smear(a, vx, vy, length):
    """Comb field a along a unit vector field; length in texels each way (simulation grid)."""
    return std(dev(_lic(*host((a, vx.astype(np.float32), vy.astype(np.float32))), length)))   # numba: on the CPU for now

@kernel
@njit(fastmath=True, cache=True)
def _erode(h, drops, seed, steps=48, inertia=.12, cap=5., ero=.32, dep=.22, evap=.03):
    np.random.seed(seed); n = h.shape[0]; dirt = np.zeros_like(h)
    for _ in range(drops):
        x = np.random.random() * n; y = np.random.random() * n; dx = dy = 0.; sp = 1.; wat = 1.; sed = 0.
        for _ in range(steps):
            j = int(y); i = int(x); ty = y - j; tx = x - i; j %= n; i %= n; J = (j + 1) % n; I = (i + 1) % n
            a, b, c, d = h[j, i], h[j, I], h[J, i], h[J, I]
            gx = (b - a) * (1 - ty) + (d - c) * ty; gy = (c - a) * (1 - tx) + (d - b) * tx
            h0 = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty
            dx = dx * inertia - gx * (1 - inertia); dy = dy * inertia - gy * (1 - inertia)
            L = math.sqrt(dx * dx + dy * dy)
            if L < 1e-6: break
            dx /= L; dy /= L; x = (x + dx) % n; y = (y + dy) % n
            dh = bil(h, y, x) - h0; C = max(-dh, .008) * sp * wat * cap
            if sed > C or dh > 0:
                q = min(dh, sed) if dh > 0 else (sed - C) * dep
                sed -= q; e = q
            else:
                e = -min((C - sed) * ero, -dh); sed -= e
            h[j, i] += e * (1 - tx) * (1 - ty); h[j, I] += e * tx * (1 - ty); h[J, i] += e * (1 - tx) * ty; h[J, I] += e * tx * ty
            if e > 0: dirt[j, i] += e
            sp = math.sqrt(max(sp * sp - dh * 1.0, .01)); sp = min(sp, 4.); wat *= 1 - evap
    return dirt
