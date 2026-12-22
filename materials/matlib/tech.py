"""matlib.tech - techniques. Each takes a Tile and returns fields; `id` picks the random stream."""
from .core import *
from .core import _erode

# ---- layout ----
@memo
def flow_channels(T, id=1, angle=36, swing=30, count=7):
    """Curving, roughly parallel streaks. Returns a field; rank() it, low = channel bed."""
    th = np.deg2rad(angle + swing * T.noise(id, 1, 3.2, 1.)); fx, fy = np.cos(th), -np.sin(th)
    a = smear(T.noise(id + 1, count * .9, count * 2.6, .2), fx, fy, 75); b = smear(T.noise(id + 2, count * 2, count * 6, .3), fx, fy, 42)
    base = a + .50 * b + .55 * T.noise(id + 3, 1.5, 7, .8)
    return warp(base, .0045 * T.noise(id + 5, 8, 60, .9), .0045 * T.noise(id + 6, 8, 60, .9)) + .30 * T.noise(id + 4, 14, 120, .75)

@memo
def _vor(T, id, pts, k, soft, u, v):
    P = pts % 1; Q = np.stack([u % 1, v % 1], -1).reshape(-1, 2) % 1
    I = cKDTree(P, boxsize=1).query(Q, k=k, workers=-1)[1]; d0 = wrapd(P[I[:, 0]] - Q)
    acc = np.zeros(len(Q)) if soft else np.full(len(Q), 9.)
    for m in range(1, k):
        dm = wrapd(P[I[:, m]] - Q); n = dm - d0; e = ((d0 + dm) * .5 * n).sum(1) / (np.hypot(n[:, 0], n[:, 1]) + 1e-9)
        acc = acc + np.exp(-soft * e) if soft else np.minimum(acc, e)
    e = -np.log(acc) / soft if soft else acc; s = u.shape
    return I[:, 0].reshape(s), e.reshape(s).astype(np.float32), -d0[:, 0].reshape(s), -d0[:, 1].reshape(s)

class Cells:
    """Per-element layout: .id, .edge (distance to border, tile units), .du/.dv (offset from centre), .rand(k, lo, hi)."""
    def __init__(s, T, id, idx, edge, du, dv, n): s.T, s.key, s.id, s.edge, s.du, s.dv, s.n = T, id, idx, edge, du, dv, n
    def rand(s, k, lo=0., hi=1.): return s.T.rng(s.key * 100 + k).uniform(lo, hi, s.n)[s.id].astype(np.float32)
    def tilt(s, k, amt): return s.rand(k, -amt, amt) * s.du + s.rand(k + 50, -amt, amt) * s.dv

def stones(T, id=1, nu=7, nv=8, jitter=.62, round=170, wobble=.006):
    """Irregular packed cells (cobbles, pebbles, dried mud, scales). round: lower = rounder corners, None = sharp."""
    j, i = np.meshgrid(np.arange(nv), np.arange(nu), indexing="ij")
    P = np.stack([(i + .5 * (j % 2) + .25) / nu, (j + .5) / nv], -1).reshape(-1, 2); P = P + (T.rng(id).random(P.shape) - .5) * jitter / [nu, nv]
    f = max(nu, nv); u, v = T.u + wobble * T.noise(id + 1, f * .6, f * 5, 1.2), T.v + wobble * T.noise(id + 2, f * .6, f * 5, 1.2)
    return Cells(T, id, *_vor(T, id, P, 7 if round else 5, round, u, v), len(P))

# ---- shaping (simulation grid) ----
@memo
def erode(T, h, relief, drops=450_000):
    """Droplet erosion on the simulation grid. h 0..1, relief = height range/tile width. Returns (h, deposited silt)."""
    k = relief * len(h); H = (h * k).astype(np.float32); dirt = _erode(H, int(drops), T.seed); return H / k, dirt
@memo
def flutes(T, h, id=9, amount=.052):
    """Rain-cut grooves on steep walls. Returns (h, slope mask 0..1, groove field)."""
    hs = blur(h, .006); gx, gy = grad(hs); sl = np.hypot(gx, gy) + 1e-6
    fl = smear(T.noise(id, 40, 230, .25), gx / sl, gy / sl, 13); slope = ss(6, 20, sl); brk = ss(-1.1, 1.3, T.noise(id + 1, 6, 50, .7))
    return h + slope * (amount * fl * brk + .05 * T.noise(id + 2, 18, 110, .5) * (1 - .5 * brk) - .02), slope, fl

# ---- detail (output grid) ----
@memo
def _chip(T, cells, id, u, v, tilt):
    r = T.rng(id); P = r.random((cells, 2)); t = r.normal(0, tilt, (cells, 2)); o = r.normal(0, 1, cells)
    Q = np.stack([u % 1, v % 1], -1).reshape(-1, 2) % 1; I = cKDTree(P, boxsize=1).query(Q, workers=-1)[1]; d = wrapd(Q - P[I])
    return (o[I] * .5 + (d * t[I]).sum(1) * math.sqrt(cells)).reshape(u.shape).astype(np.float32)
def chips(T, id=2, warp_id=25, size=1.):
    """Angular broken facets at three scales, about -2..2. size>1 = bigger chips."""
    U, V = T.u, T.v; a, b = .0045 * T.noise(warp_id, 6, 60, .9), .0045 * T.noise(warp_id + 1, 6, 60, .9); k = lambda c: max(20, int(c / size ** 2))
    return blur(_chip(T, k(1500), id, U + a + V, V + b, .9) + .55 * _chip(T, k(9000), id + 1, U + .7 * a, V + .7 * b + U, .8) + .30 * _chip(T, k(45000), id + 2, U + .4 * a + V, V + .4 * b, .7), .00035)
def cracks(T, id=1, cells=420, width=.0013, warp_id=25, where=1.):
    """Thin hairline cracks, mask 0..1. where: mask that limits them."""
    P = T.rng(id).random((cells, 2)); u, v = T.u + .0045 * T.noise(warp_id, 6, 60, .9), T.v + .0045 * T.noise(warp_id + 1, 6, 60, .9)
    return (1 - ss(width * .15, width, _vor(T, id, P, 3, None, u, v)[1])) * where
def pits(T, id, scale=22, cover=1.35): """Pores, mask 0..1. Higher cover = fewer."""; return ss(cover, cover + 1.05, T.noise(id, scale, scale * 7, .5))
def grit(T, id, scale=90, jitter=.95):
    """Tiny packed pebbles, height 0..1, with .rand per pebble. Returns (height, Cells)."""
    c = stones(T, id, scale, scale, jitter, None, 0); return np.sqrt(np.clip(c.edge * scale * 2.5, 0, 1)) * c.rand(1, .2, 1), c
def grain(T, id, u=0., v=0., stretch=22):
    """Fibres along V (wood, brushed metal). Pass per-element u/v offsets so pieces differ."""
    f = lambda i, lo, hi, b: sample(T.noise(i, lo, hi, b, (1, stretch)), T.u + u, T.v + v); return .5 * f(id, 60, 480, .15) + .5 * f(id + 1, 18, 200, .5)

# ---- weathering ----
@memo
def runs(src, length=.085, gain=3.2):
    """Streaks running down from a source mask (rust, soot, damp)."""
    n = len(src); f = np.fft.fftfreq(n, 1 / n)[:, None]; r = np.fft.ifft(np.fft.fft(src, axis=0) / (1 + 2j * np.pi * f * length), axis=0).real
    return np.clip(blur(np.clip(r, 0, None), .0008) * gain, 0, 1).astype(np.float32)
def flakes(T, id, cover=.2, size=64):
    """Hard-edged flaking (paint, plaster). Returns (mask, depth into the flaked area)."""
    w = .62 * T.noise(id, 1.6, 12, 1.) + .5 * T.noise(id + 1, 8, 90, .75) + .16 * T.noise(id + 2, 50, 450, .25); s = w - np.quantile(w, 1 - cover)
    c = stones(T, id + 3, size, size, 1., None, .004); return ss(-.02, .02, s + .75 * c.rand(1, -.32, .32)), s
@memo
def scratches(T, id, count=46, width=.0012, angle=30):
    """Straight-ish scratches, mask 0..1."""
    r = T.rng(id); U, V = T.u, T.v; o = np.zeros((T.n, T.n), np.float32)
    for _ in range(count):
        x, y = r.random(2); a = np.deg2rad(r.normal(angle, 28)); L = r.uniform(.03, .2); w = width * r.uniform(.6, 1.4); dx, dy = wrapd(U - x), wrapd(V - y)
        t = dx * np.cos(a) + dy * np.sin(a); p = -dx * np.sin(a) + dy * np.cos(a); o = np.maximum(o, r.uniform(.4, 1) * (1 - ss(w * .5, w * 1.4, abs(p))) * (1 - ss(L * .6, L, abs(t))))
    return o
def moss(T, id, h, amount=.5, low=None):
    """Grows from low areas. Returns (mask, tuft height). low: 0..1 'how sheltered', default from height."""
    low = 1 - ss(.3, .75, h) if low is None else low
    f = .85 * T.noise(id, 1.5, 14, 1.1) + .35 * T.noise(id + 1, 20, 160, .5) + 1.9 * low - 3.4 * (1 - amount); return ss(0, .42, f), T.noise(id + 2, 70, 420, .1)
def moss_color(T, id, tuft): return ramp(.5 + .24 * tuft + .16 * T.noise(id, 3, 30), "232a12", "434f22", "737b40")

# ---- water ----
def pool(T, h, coverage, id=28):
    """Flat water at an exact area fraction. Returns (h with water, wet mask, depth, height above water)."""
    lvl = np.quantile(h, coverage); depth = np.clip(lvl - blur(np.minimum(h, lvl + .02), .004), 0, None); wet = ss(-.004, .004, lvl - h)
    if coverage <= 0: wet = wet * 0
    return np.where(h < lvl, lvl, h) + .0007 * T.noise(id, 25, 110, .3) * wet, wet, depth, np.clip(h - lvl, 0, None)
def water_color(T, depth, id=35, big=0., shore="b9ab98", cols=("808a88", (.35, "5a6b6e"), "3e4f55")):
    """Milky pool colour with a mineral rim. Returns (colour, rim)."""
    rim = np.exp(-depth / .016); s = std(warp(T.noise(id, 3, 26, .8), .02 * T.noise(id + 1, 2, 12, 1.), .02 * T.noise(id + 2, 2, 12, 1.)))
    c = ramp(depth / .16 + .05 * big, *cols) * (1 + .13 * s)[..., None]; return c + (rgb(shore) - c) * (.62 * rim)[..., None], rim

# ---- built layouts ----
def bricks(T, id=1, courses=12, per_row=4, gap=.010, round=.004, wobble=.0012, bond=.5):
    """Running-bond bricks/blocks/tiles. Returns Cells; .edge is <0 in the mortar. courses must be even when bond=.5."""
    courses, per_row = int(courses), int(per_row); u, v = T.u + wobble * T.noise(id, 6, 60, .9), T.v + wobble * T.noise(id + 1, 6, 60, .9)
    y = v * courses; row = np.floor(y).astype(int); x = u * per_row + bond * (row % 2); col = np.floor(x).astype(int)
    du, dv = (x - col - .5) / per_row, (y - row - .5) / courses; k = 2 / round
    e = -np.log(np.exp(-k * (.5 / per_row - abs(du))) + np.exp(-k * (.5 / courses - abs(dv)))) / k - gap / 2
    return Cells(T, id, (row % courses) * per_row + col % per_row, e.astype(np.float32), du, dv, courses * per_row)
