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

def overlap(T, id=1, courses=4, per_row=7, gap=.003, stagger=.5, tail=0., uneven=.10, ragged=.0015):
    """Rows of pieces lapped like roof tiles, slates, scales or feathers. Down the tile (+V) is down the slope; each row lies on the one below it.
    courses: even. tail: 0 square .. 1 round lower ends (then rows need gap ~0 and stagger .5). Returns Cells plus:
    .x -1..1 across the piece, .y 0 where it emerges .. 1 at its lower end, .lift 0..1 height of the lapped surface (one step per row),
    .tail distance to the lower end, .side distance to the long sides, .below distance down from the end of the piece above (for its shadow)."""
    courses, per_row = max(2, 2 * int(round(courses / 2))), int(round(per_row)); N = courses * per_row; r = T.rng(id); slip = r.uniform(-1, 1, N) * uneven * .5; wide = r.uniform(.4, 1.6, N)
    w = ragged * courses * (T.noise(id + 1, 20, 160, .6) + .8 * T.noise(id + 2, 3, 20, 1.)); V = T.v * courses + .35; k0 = np.floor(V).astype(int); hit = np.zeros(V.shape, bool)
    idx = np.zeros(V.shape, int); X, Y, te, si = (np.zeros(V.shape, np.float32) for _ in range(4)); below = np.full(V.shape, 9., np.float32)
    for c in (k0 - 1, k0, k0 + 1, k0 + 2):                                 # the row further up the slope wins
        k = c % courses; q = T.u * per_row + stagger * (k % 2); i = np.floor(q).astype(int); x = 2 * (q - i) - 1; j = k * per_row + i % per_row
        y = V - c; end = 1 + slip[j] + w - .62 * tail * (1 - np.sqrt(np.clip(1 - x * x, 0, 1))) + .31 * tail; side = (1 - abs(x)) / (2 * per_row) - gap / 2 * wide[j]
        inside = (y <= end) & (side > 0) & ~hit; over = (y > end) & (side > 0) & ~hit; below = np.where(over, np.minimum(below, (y - end) / courses), below)
        idx = np.where(inside, j, idx); X = np.where(inside, x, X); Y = np.where(inside, y, Y); te = np.where(inside, (end - y) / courses, te); si = np.where(inside, side, si); hit |= inside
    o = Cells(T, id, idx, np.where(hit, np.minimum(te, si), -.001).astype(np.float32), (X / (2 * per_row)).astype(np.float32), ((Y - .5) / courses).astype(np.float32), N)
    o.x, o.y, o.tail, o.side, o.below = (a.astype(np.float32) for a in (X, Y, te, si, below)); o.lift = np.where(hit, (o.y + 1) / 2, 0).astype(np.float32); return o

# ---- shaping (simulation grid) ----
@memo
def erode(T, h, relief, drops=450_000):
    """Droplet erosion on the simulation grid. h 0..1, relief = height range/tile width. Returns (h, deposited silt)."""
    k = relief * len(h); H = host((h * k).astype(np.float32)); dirt = _erode(H, int(drops), T.seed); return dev(H) / k, dev(dirt)   # sequential: stays on the CPU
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

def weave(T, id, warps=40, wefts=40, pattern=(1, 1, 1), warp=.6, weft=.45, vary=.2, wobble=.12, puff=.14):
    """Interlaced threads: warp runs along V, weft along U. pattern (over, under, step): warp passes over 'over' wefts, under 'under', shifted by 'step' per thread:
    (1,1,1) plain/burlap, (2,2,1) twill, (3,1,1) denim, (4,1,2) satin, (2,2,2) basket-like. Counts are rounded to fit the pattern. warp/weft: thread width in thread spacings
    (1 = touching). puff: soft threads swell where they lie on top and pinch where they are crossed. Returns h (0..1, 0 = hole), is_warp, along (tile units), across (-1..1), cu, cv (thread centre: sample noise there for per-thread colour), hole mask."""
    o, d, st = (int(round(q)) for q in pattern); P = o + d; nw, nf = (max(P, int(round(c / P)) * P) for c in (warps, wefts)); r = T.rng(id); W = lambda k, s: wobble * T.noise(id + k, 2, 26, .7, s)
    X = T.u * nw + W(1, (1, 2.5)) + .5; Y = T.v * nf + W(2, (2.5, 1)) + .5; i, j = np.floor(X).astype(int), np.floor(Y).astype(int)
    up = lambda a, b: np.where(((b % nf) + st * (a % nw)) % P < o, 1., -1.)
    def bend(x, f):                                                         # height of a thread between crossings: f(k) is +-1 at crossing k
        k = np.floor(x - .5).astype(int); t = ss(.12, .88, x - .5 - k); return lerp(f(k), f(k + 1), t)
    thick = lambda a, n, k, base, nz: base * (1 + vary * (r.uniform(-1, 1, n)[a % n] * .8 + .35 * nz))
    ww, wf = thick(i, nw, 0, warp, T.noise(id + 3, 3, 60, .6, (1, 2))), thick(j, nf, 1, weft, T.noise(id + 4, 3, 60, .6, (2, 1)))
    ba, bb = bend(Y, lambda k: up(i, k)), -bend(X, lambda k: up(k, j)); ww, wf = ww * (1 + puff * ba), wf * (1 + puff * bb)
    ta, tb = 2 * (X - i - .5) / ww, 2 * (Y - j - .5) / wf; round_ = lambda t: np.sqrt(np.clip(1 - t * t, 0, 1)); m = max(warp, weft)
    za = np.where(abs(ta) < 1, .5 + .20 * ba + .28 * warp / m * round_(ta) ** .8, 0); zb = np.where(abs(tb) < 1, .5 + .20 * bb + .28 * weft / m * round_(tb) ** .8, 0)
    a = za >= zb; h = np.maximum(za, zb); f = lambda x: x.astype(np.float32)
    return f(h), a, f(np.where(a, T.v, T.u)), f(np.where(a, ta, tb)), f(np.where(a, (i % nw) / nw, T.u)), f(np.where(a, T.v, (j % nf) / nf)), h <= 0

# ---- hard surface ----
class Panel:
    """Hard-surface builder: stack boxes, chamfered plates and capsules like a blueprint. size = (width, height) of the design in its own units; it repeats
    reps times across the tile and wraps, so parts may cross its border. Heights are in the same units. After add()/cut(): .h height, .part name lookup by
    is_(name), .line 0..1 crisp edge lines, .edge distance to the nearest edge of the top-most part, .cell number of the design copy."""
    def __init__(s, T, size=(900, 900), reps=1, floor=0., part="floor", line=2.2):
        s.T, s.W, s.H, s.reps, s.lw = T, float(size[0]), float(size[1]), int(round(reps)), line
        m = T.n // s.reps if T.n % s.reps == 0 else T.n                     # draw one copy and repeat it when it fits the pixels exactly
        s.x, s.y = (a[:m, :m].astype(np.float32) for a in (T.u * s.W * s.reps, T.v * s.H * s.reps)); n = s.x.shape
        s.px = s.W * s.reps / T.n; s.h = np.full(n, float(floor), np.float32); s.line = np.zeros(n, np.float32); s.edge = np.full(n, 99., np.float32); s.names = [part]; s.p = np.zeros(n, np.int16)
        s.cell = (np.floor(T.u * s.reps) + s.reps * np.floor(T.v * s.reps)).astype(int)
    def dist(s, at, half, bevel, corner, round_, every, count):
        """t: 0 at the outline .. 1 where the bevel ends; d: distance inside the outline; i: distance inside the flat top."""
        ex, ey = every; dx, dy = s.x - at[0], s.y - at[1]
        w = lambda q, per, step, c: (lambda r: (r - step * np.clip(np.round(r / step), -(c - 1) / 2 if c % 2 else -c / 2, (c - 1) / 2 if c % 2 else c / 2)) if step else r)(q - per * np.round(q / per))
        dx, dy = abs(w(dx, s.W, ex, count[0])), abs(w(dy, s.H, ey, count[1])); bx, by = np.broadcast_to(bevel, 2); a, b = half[0] - dx, half[1] - dy
        if round_:
            r = min(half) if round_ is True else round_; qx, qy = np.maximum(r - a, 0), np.maximum(r - b, 0); d = np.where((a < r) & (b < r), r - np.hypot(qx, qy), np.minimum(a, b)); return d / max(bx, 1e-3), d, d - bx
        c = (half[0] + half[1] - corner - dx - dy) / math.sqrt(2) if corner else np.full_like(a, 1e6)
        return np.minimum(np.minimum(a / max(bx, 1e-3), b / max(by, 1e-3)), c / max(min(bx, by) * 1.2, 1e-3)), np.minimum(np.minimum(a, b), c), np.minimum(np.minimum(a - bx, b - by), c - min(bx, by) * 1.2)
    def add(s, part, at, half, top, bevel=4., bottom=None, corner=0., round=False, dome=False, every=(0, 0), count=(1, 1), line=1., cut=False):
        """Raise a part. at: centre; half: half width, half height; bevel: width of the slope, or (x, y); corner: chamfer; round: True capsule or a radius;
        every+count: repeat with this spacing. Finish with done(). bottom: height at the outline (default: the surface it stands on). dome: rounded instead of flat top."""
        t, d, i = s.dist(at, half, bevel, corner, round, every, count); k = np.clip(t, 0, 1); k = np.sqrt(1 - (1 - k) ** 2) if dome else k
        base = s.h if bottom is None else bottom; z = base + (top - base) * k; on = d > 0; on &= (z <= s.h) if cut else (z >= s.h - 1e-4)
        if part not in s.names: s.names.append(part)
        q = max(s.lw, 1.5 * s.px); g = lambda e: 1 - ss(.35 * q, q, abs(e))
        ln = np.maximum(g(d - .5 * q), 0 if dome else g(i)) * line
        s.h = np.where(on, z, s.h).astype(np.float32); s.line = np.where(on, ln, s.line).astype(np.float32); s.edge = np.where(on, np.minimum(d, abs(i)), s.edge).astype(np.float32)
        s.p = np.where(on, s.names.index(part), s.p).astype(np.int16); return s
    def done(s):
        """Call once after the last part: repeats the drawn copy over the tile."""
        k = s.T.n // len(s.h); s.h, s.line, s.edge, s.p = (np.tile(a, (k, k)) for a in (s.h, s.line, s.edge, s.p)); return s
    def cut(s, part, at, half, depth, bevel=4., **k): """Sink a pocket to height 'depth'."""; return s.add(part, at, half, depth, bevel, cut=True, **k)
    def is_(s, *names): return np.isin(s.p, [s.names.index(q) for q in names if q in s.names]).astype(np.float32)

# ---- colour ----
def tint(c, hue, sat, val):
    """Turn the hue (YIQ rotation), then scale colour strength and lightness."""
    M = np.array([[.299, .587, .114], [.596, -.274, -.322], [.211, -.523, .312]]); q = c @ dev(M.T); a = 2 * np.pi * hue; i = q[..., 1] * np.cos(a) - q[..., 2] * np.sin(a); j = q[..., 1] * np.sin(a) + q[..., 2] * np.cos(a)
    return np.clip(np.stack([q[..., 0], i * sat, j * sat], -1) @ dev(np.linalg.inv(M).T) * val, 0, 1).astype(np.float32)

# ---- weathering ----
@memo
def runs(src, length=.085, gain=3.2):
    """Streaks running down from a source mask (rust, soot, damp)."""
    n = len(src); f = np.fft.fftfreq(n, 1 / n)[:, None]; r = np.fft.ifft(np.fft.fft(src, axis=0) / (1 + 2j * np.pi * f * length), axis=0).real
    return np.clip(blur(np.clip(r, 0, None), .0008) * gain, 0, 1).astype(np.float32)
def worn(T, id, streaky=.5, size=3., speckle=1.):
    """How worn a thin finish is (bluing, plating, paint on metal), as an even 0..1 rank: threshold it for exact coverage, and use a second, wider
    threshold for the halo round each patch. Edges break into specks, or into brushed streaks along U over 'streaky' of the area. Returns (rank, streak mask)."""
    big = .80 * T.noise(id, size * .6, size * 5, .8) + .62 * T.noise(id + 6, size * 3, size * 24, .4); w = ss(-.35, .35, T.noise(id + 1, size * 1.3, size * 5, .9, (.7, 1)) + 2.2 * (streaky - .5)) * (streaky > .01)
    tiny = T.noise(id + 3, 130, 620, .0); dots = .74 * T.noise(id + 2, 26, 190, .3) + .68 * tiny; lines = .85 * T.noise(id + 4, 90, 560, .1, (17, 1)) + .30 * T.noise(id + 2, 26, 170, .35) + .34 * tiny
    return rank(big + speckle * lerp(dots, lines, w)), w
def spots(T, id, across=30, size=(.15, .45), where=1., ragged=.06):
    """Round spots (lichen, pits, droplets, rust dots). across: grid of possible spots per tile; size: radius range in grid steps (keep under .5);
    where: 0..1 field, chance that a spot exists. Returns (mask, q: 0 centre .. 1 rim, Cells for .rand)."""
    c = stones(T, id, across, across, 1., None, .0005); d = np.hypot(c.du, c.dv) * across + ragged * T.noise(id + 3, across * 2, across * 14, .6)
    R = size[0] + (size[1] - size[0]) * c.rand(1) ** 2; own = np.broadcast_to(where, d.shape); on = c.rand(2) < own
    return (1 - ss(.82, 1., d / R)) * on, np.clip(d / R, 0, 2).astype(np.float32), c
def flakes(T, id, cover=.2, size=64):
    """Hard-edged flaking (paint, plaster). Returns (mask, depth into the flaked area)."""
    w = .62 * T.noise(id, 1.6, 12, 1.) + .5 * T.noise(id + 1, 8, 90, .75) + .16 * T.noise(id + 2, 50, 450, .25); s = w - np.quantile(w, 1 - cover)
    c = stones(T, id + 3, size, size, 1., None, .004); return ss(-.02, .02, s + .75 * c.rand(1, -.32, .32)), s
@memo
def scratches(T, id, count=46, width=.0012, angle=30, length=(.03, .2)):
    """Straight-ish scratches, mask 0..1."""
    r = T.rng(id); U, V = T.u, T.v; o = np.zeros((T.n, T.n), np.float32)
    for _ in range(count):
        x, y = r.random(2); a = np.deg2rad(r.normal(angle, 28)); L = r.uniform(*length); w = width * r.uniform(.6, 1.4); m = min(T.n // 2 - 1, int((L + 2 * w) * T.n) + 2)
        J, I = np.ix_((int(y * T.n) + np.arange(-m, m + 1)) % T.n, (int(x * T.n) + np.arange(-m, m + 1)) % T.n); dx, dy = wrapd(U[J, I] - x), wrapd(V[J, I] - y)
        t = dx * np.cos(a) + dy * np.sin(a); p = -dx * np.sin(a) + dy * np.cos(a); o[J, I] = np.maximum(o[J, I], r.uniform(.4, 1) * (1 - ss(w * .5, w * 1.4, abs(p))) * (1 - ss(L * .6, L, abs(t))))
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

def planks(T, id=1, count=4, gap=.004, ends=0., vary=.12, wobble=.0008):
    """Boards running along V, like grain(). vary: uneven widths. ends: chance that a board has a butt joint. Returns Cells; .edge is <0 in the gap."""
    count = int(round(count)); r = T.rng(id); cut = (np.arange(count) + r.uniform(-vary, vary, count)) / count; cut = np.append(cut - cut[0], 1.)
    u = (T.u + .4 / count + wobble * T.noise(id, 2, 40, 1.1)) % 1; i = np.clip(np.searchsorted(cut, u, side="right") - 1, 0, count - 1); half = (cut[i + 1] - cut[i]) / 2; du = u - cut[i] - half
    joint = ((r.permutation(count) + r.uniform(.1, .9, count)) / count)[i]; dv = wrapd(T.v - joint - .5); e = half - abs(du); e = np.where((r.random(count) < ends)[i], np.minimum(e, .5 - abs(dv)), e)
    return Cells(T, id, i, (e - gap / 2).astype(np.float32), du.astype(np.float32), dv.astype(np.float32), count)
def wood(T, id, c, spacing=.008, knots=.5, arch=1.):
    """Growth rings of flat-sawn boards along V: straight lines, cathedral arches, closed rings round knots. c: Cells from planks().
    Returns (line 0..1, dark ring edges; knot 0..1; bend: sideways shift that carries fibres round knots; tone 0..1 random per ring)."""
    wave = lambda k, n=4: sum(c.rand(k + 2 * m, .4, 1) * np.sin(2 * np.pi * (m * T.v + c.rand(k + 2 * m + 1))) / m for m in range(1, n + 1)) * .7
    depth = arch * (.055 + c.rand(29, 0, .05) + .045 * wave(10, 2)); x = c.du - c.rand(30, -.16, .16) - .012 * wave(40, 3)
    r = np.hypot(x, depth) + .0022 * T.noise(id, 3, 30, .9, (1, 4)) + .0006 * T.noise(id + 1, 40, 200, .6, (1, 5)); bend = np.zeros_like(r); knot = np.zeros_like(r); R = T.rng(id + 2)
    for k in range(c.n * 5):
        keep, ku, kv, w = R.random() < knots, R.random(), R.random(), .008 + .018 * R.random() ** 2; s = R.uniform(1.4, 2.6)
        if not keep: continue
        mine = c.id == c.id[int(kv * T.n), int(ku * T.n)]; q = np.hypot(wrapd(T.u - ku) / w, wrapd(T.v - kv) / (w * s)) * (1 + .10 * T.noise(id + 3, 6, 40, .9))
        b = 1.7 * w * np.exp(-.6 * q * q) * mine; r = r + b; bend = bend + b; knot = np.maximum(knot, (1 - ss(.35, .75, q)) * mine)
    p = r / spacing; t = T.rng(id + 4).random(4096); p = p + 1.3 * np.interp(p * .37 % 4095, np.arange(4096), t); g = [abs(wrapd(np.roll(p, -1, a) - p)) for a in (0, 1)]
    i = np.floor(p).astype(int); f = p - i; line = ss(.35, .90, f) * (1 - ss(.92, 1., f)); fade = 1 - ss(.22, .5, np.maximum(*g))
    return (line * (.35 + .65 * t[i % 4096]) * fade).astype(np.float32), knot.astype(np.float32), bend.astype(np.float32), t[(i + 77) % 4096].astype(np.float32)

@kernel
@njit(parallel=True, fastmath=True, cache=True)
def _knit(X, Y, nw, nc, width, lean, var):
    n = X.shape[0]; h = np.zeros((n, n), np.float32); s_ = h.copy(); t_ = h.copy(); a_ = h.copy(); b_ = h.copy()
    for j in prange(n):
        for i in range(n):
            x = X[j, i]; y = Y[j, i]; best = -1.; w0 = math.floor(x); c0 = math.floor(y)
            for c in range(c0 - 1, c0 + 2):
                for side in (-1., 1.):                                   # each stitch is a V: two legs leaning out from its foot
                    k = var[int(c) % nc, int(w0) % nw]; r = width * (.90 + .2 * k)
                    ax = w0 + .5 + side * .245; dx = x - ax; dy = y - (c + .5 + .10 * (k - .5))
                    cx = dx * side; al = -dy + 0.; ang = lean * side      # al: + towards the top of the stitch
                    px = dx - side * lean * al; q = math.sqrt(1 + lean * lean); t = px / q / r; s = al * q / .98
                    if abs(t) >= 1 or abs(s) >= 1: continue
                    z = math.sqrt(1 - t * t) * (1 - s ** 4) ** .5 * .62 + .38 * (.5 - .5 * s)   # foot lies on top, head tucks under the next stitch
                    if z > best: best = z; h[j, i] = z; s_[j, i] = s; t_[j, i] = t * side; a_[j, i] = c; b_[j, i] = w0 + .25 + .25 * (side + 1)
    return h, s_, t_, a_, b_
@memo
def knit(T, id, wales=64, courses=64, width=.27, lean=.26, wobble=.12):
    """Plain (jersey) knit, stitches up V. Returns (height 0..1, 0 = hole; along -1..1; across -1..1; cu, cv = centre of the stitch leg, 0..1:
    sample any field there and every leg gets one yarn colour)."""
    wales, courses = int(round(wales)), int(round(courses)); W = lambda k, lo, hi: T.noise(id + k, lo, hi, .6) * wobble
    X = T.u * wales + .5 + W(1, 3, 40) + .5 * W(2, wales / 2, wales * 2); Y = T.v * courses + .5 + W(3, 3, 40) + .5 * W(4, wales / 2, wales * 2)
    h, s, t, c, w = dev(_knit(*host((X.astype(np.float32), Y.astype(np.float32))), wales, courses, width, lean, T.rng(id).random((courses, wales)).astype(np.float32)))
    w = w - .5; c = c - .5                                              # back to tile space (stitches are shifted so none is cut by the tile edge)
    return h, s, t, (w / wales % 1).astype(np.float32), ((c + .5) / courses % 1).astype(np.float32)

# ---- scattering ----
LEAF, TWIG, CHIP, ROCK = 0, 1, 2, 3
@kernel
@njit(fastmath=True, cache=True)
def _scatter(ground, P, K, tex, settle):
    """P per piece: cx cy angle half_len half_wid bend curl lift shape rnd z0 tiltx tilty sink. tex: noise that roughens rocks. settle: rest each piece on the pile; else draw."""
    n = ground.shape[0]; h = ground.copy(); idx = np.full((n, n), -1, np.int32); X = np.zeros((n, n), np.float32); Y = np.zeros((n, n), np.float32); F = np.zeros((9, 4))
    for i in range(P.shape[0]):
        cx, cy, a, L, W, bend, curl, lift, shape, rnd = P[i, :10]; ca = math.cos(a); sa = math.sin(a); kind = K[i]
        if settle:                                            # sample the pile under the piece, fit a plane, sit on its high spots
            m = 0.; top = -9.; sx = 0.; sy = 0.; xx = 0.; yy = 0.
            for j in range(-3, 4):
                for k in range(-1, 2):
                    x = j / 3.5; y = k / 1.8; v = bend * L * (x * x - .3) + y * W; u = x * L
                    z = bil(h, (cy + u * sa + v * ca) * n - .5, (cx + u * ca - v * sa) * n - .5)
                    m += z; top = max(top, z); sx += x * z; xx += x * x; sy += y * z; yy += y * y
            m /= 21; P[i, 10] = m + lift * (top - m) - P[i, 13] * W; t = .30 * W + .004; P[i, 11] = max(-t, min(t, sx / xx)); P[i, 12] = max(-t, min(t, sy / yy))   # nothing stands on end
        z0, tx, ty = P[i, 10:13]; Wd = max(W, .6 / n) if kind == TWIG else W      # hair-thin pieces stay at least a pixel wide
        if kind == ROCK:                                      # a chunk cut by 7 side planes and 2 sloping top planes
            for k in range(9):
                q1 = math.sin(rnd * 913.7 + k * 78.233) * 43758.5453; q1 -= math.floor(q1); q2 = math.sin(rnd * 517.3 + k * 39.425) * 24634.6345; q2 -= math.floor(q2)
                g = .7 + 2.6 * q2 * q2 if k < 7 else .05 + .5 * q2; t = 6.2832 * ((k + .8 * q1) / 7 if k < 7 else q1)
                F[k, 0] = math.cos(t) * g; F[k, 1] = math.sin(t) * g; F[k, 2] = g * (.60 + .26 * q1) if k < 7 else .62 + .38 * q1
            sharp = 26. - 19. * shape
        R = math.sqrt(L * L + W * W) * 1.25 + abs(bend) * L
        j0 = int(math.floor((cy - R) * n)); i0 = int(math.floor((cx - R) * n)); q = int(2 * R * n) + 2
        for jj in range(j0, j0 + q):
            for ii in range(i0, i0 + q):
                dx = (ii + .5) / n - cx; dy = (jj + .5) / n - cy; x = (dx * ca + dy * sa) / L
                if x < -1 or x > 1: continue
                off = bend * L * (x * x - .3)
                if kind == TWIG: off += min(W, .05 * L) * (.55 * math.sin(4 * x + rnd * 40) + .5 * abs(math.sin(3.1 * x + rnd * 90)))
                y = (-dx * sa + dy * ca - off) / Wd
                if kind == LEAF:                              # shape: 0 = lance, 1 = broad; > 1 adds lobes
                    b = min(shape, 1.); w = (1 - x * x) ** (1.05 - .45 * b) * (1 - .28 * b * x)
                    w *= 1 + (.42 * math.sin(9 * x + rnd * 6) if shape > 1 else .018 * math.sin(41 * x + rnd * 9))
                    if abs(y) > w: continue
                    e = y / max(w, .02); z = curl * W * (1.1 * y * y + .35 * x * x - .25) + .055 * W * (1 - math.exp(-(y / .07) ** 2)) + .0006 * (1 - e * e) + W * .05 * math.sin(4 * x + rnd * 20)
                elif kind == TWIG:
                    w = (.72 - .28 * x) * (1 + .13 * math.sin(17 * x + rnd * 50))
                    if abs(y) > w: continue
                    z = W * math.sqrt(max(0., w * w - y * y)) * 1.15
                elif kind == ROCK:                            # shape: 0 = sharp facets, 1 = river-worn
                    e = tex[jj % n, ii % n]; u = x + .035 * e; v = y - .035 * e; acc = 0.
                    for k in range(9): acc += math.exp(-sharp * (F[k, 2] - u * F[k, 0] - v * F[k, 1]))
                    z = (1.1 - math.log(acc)) / sharp + .030 * e
                    if z < 0: continue
                    z *= W * curl
                else:                                         # broken chip: slanted ends, flat with splintered ridges
                    w = (.80 + .20 * math.sin(3 * x + rnd * 30)) * (1 - .45 * shape * x * x) + .06 * math.sin(23 * x + rnd * 70)
                    if abs(y) > w or abs(x + .30 * (rnd - .5) * y + .06 * math.sin(9 * y + rnd * 60)) > .93: continue
                    z = W * (.26 + .07 * math.sin(4 * y + rnd * 20 + x) + .025 * math.sin(13 * y + 2 * x) - .10 * y * y) + curl * W * .5 * x * x
                z += z0 + tx * x + ty * y; J = jj % n; I = ii % n
                if z > h[J, I]: h[J, I] = z; idx[J, I] = i; X[J, I] = x; Y[J, I] = y
    return h, idx, X, Y

class Scatter:
    """Loose pieces piled on a ground. add() groups, then drop(ground). Fields after drop: .h, .hit (any piece),
    .x/.y (-1..1 along/across the piece), .rand(k, lo, hi) per piece, .group(name) mask."""
    def __init__(s, T, id): s.T, s.key, s.rows, s.kinds, s.order, s.names, s.gid = T, id, [], [], [], [], []
    def add(s, name, kind, density, most, length, aspect, bend=.1, curl=0., lift=.5, shape=(0, 1), layer=(0, 1), angle=None, sink=0., where=None):
        """density 0..1 of `most` pieces: raising it adds pieces without moving the others. aspect = width/length. layer 0 = bottom, 1 = top.
        sink: how deep pieces are buried (x half-width). where: 0..1 field, the chance a piece is kept there. ROCK: curl = tallness, about 1."""
        k = len(s.names); r = s.T.rng(s.key * 50 + k); U = lambda lo, hi: r.uniform(lo, hi, most); n = int(most * np.clip(density, 0, 1))
        L = length[0] * (length[1] / length[0]) ** (r.random(most) ** 1.5); a = U(0, 2 * np.pi) if angle is None else np.deg2rad(angle[0] + angle[1] * r.standard_normal(most))
        P = np.stack([U(0, 1), U(0, 1), a, L / 2, L / 2 * U(*aspect), U(-bend, bend), curl * (U(.65, 1.3) if kind == ROCK else U(-.5, 1.)), np.full(most, lift), U(*shape), U(0, 1)] + [np.zeros(most)] * 3 + [np.full(most, sink) * U(.4, 1.6)], 1)
        o = U(*layer); keep = np.arange(most) < n
        if where is not None: m = len(where); keep &= U(0, 1) < where[(P[:, 1] * m).astype(int) % m, (P[:, 0] * m).astype(int) % m]
        s.rows.append(P[keep]); s.order.append(o[keep]); s.kinds.append(np.full(keep.sum(), kind)); s.gid.append(np.full(keep.sum(), k)); s.names.append(name); return s
    def drop(s, ground):
        o = np.argsort(np.concatenate(s.order), kind="stable"); P = np.concatenate(s.rows)[o]; K = np.concatenate(s.kinds)[o]; s.g = np.concatenate(s.gid)[o]
        s.h, s.i, s.x, s.y = _drop(s.T, ground, P, K); s.hit = s.i >= 0; return s
    def rand(s, k, lo=0., hi=1.): v = s.T.rng(s.key * 50 + 40 + k).uniform(lo, hi, len(s.g) + 1).astype(np.float32); return v[s.i]
    def soften(s, x):
        """Smooth the pixel stairs where one piece meets another. Use on the finished colour and height."""
        e = np.zeros_like(s.hit)
        for a in (0, 1):
            d = s.i != np.roll(s.i, 1, a); e |= d | np.roll(d, -1, a)
        m = np.clip(gaussian_filter(e.astype(np.float32), .6, mode="wrap") * 1.6, 0, 1); y = gaussian_filter(x, (.75, .75, 0)[:x.ndim], mode="wrap")
        return x + (y - x) * (m[..., None] if x.ndim == 3 else m)
    def group(s, name): return (np.append(s.g, -1)[s.i] == s.names.index(name)).astype(np.float32)
@memo
def _drop(T, ground, P, K):
    P = P.copy(); g = ground.astype(np.float32); _scatter(resize(g, SIM), P, K, T.sim.noise(9990, 24, 300, .7), True)       # settle at a fixed size so every output size piles the same
    return _scatter(g, P, K, T.noise(9990, 24, 300, .7), False)
