from matlib import *
LABEL = "Worn gun metal"
VIEW = dict(pitch=60, zoom=1.2)
SHADING = dict(kind="metal", shape="sphere", repeat=2)
PARAMS = dict(
    finish  =("Dark finish left",  .34, 0, 1),
    halo    =("Frosted wear",      .45, 0, 1),
    streaks =("Brushed streaks",   .35, 0, 1),
    size    =("Patch size",        .5, 0, 1),
    pits    =("Pits and dots",     .4, 0, 1),
    corrode =("Corrosion",         .5, 0, 1),
    rust    =("Rust tint",         .3, 0, 1),
    polish  =("Polish",            .6, 0, 1),
    tone    =("Metal lightness",   .6, 0, 1),
    relief  =("Height",            .004, .0005, .012))

def build(T, p):
    n = T.noise; r, w = worn(T, 1, p.streaks, 4.6 - 3 * p.size)
    # one wear field, two thresholds: the dark finish, then a wider frosted band where it has just rubbed off
    a = p.finish; b = a + (1 - a) * p.halo * .9
    dark = (1 - ss(a - .05, a + .05, r)) * (a > .004); frost = (1 - ss(b - .08, b + .08, r)) * (1 - dark)
    # round dots: some are pits, some the last specks of finish; they gather near the patches
    c = stones(T, 20, 46, 46, 1., None, .0005); d = np.hypot(c.du, c.dv) * 46; R = c.rand(1, .06, .27) * c.rand(2, .4, 1)
    dot = (1 - ss(R * .75, R, d + .035 * n(22, 60, 300, .3))) * (c.rand(3) < .6 * p.pits * ss(1.0, .25, r * .6 + .4 * rank(n(23, 3, 14, 1.))))
    ring = np.clip((1 - ss(R, R * 1.7, d)) - dot, 0, 1) * (c.rand(3) < .55 * p.pits)
    # corrosion: patches of soft worm-like blisters
    area = ss(.55, 1.5, n(30, 3, 16, .9) + 1.6 * (p.corrode - .5)) * ss(0, .1, p.corrode)
    wart = area * ss(-.1, 1.1, n(31, 45, 110, .3)); fine = n(33, 120, 500, .1); brush = n(34, 60, 500, .1, (40, 1))
    h = .62 + .05 * dark + .012 * frost * fine + .20 * wart - .42 * dot * (c.rand(4) < .6) + .08 * ring + .010 * brush * (.4 + w) + .03 * n(35, 3, 30, 1.) + .010 * fine * dark
    g = p.tone - .6
    s = Surface(ramp(.5 + .2 * n(36, 2, 20, 1.) + .05 * brush, "a6a8a3", "b6b9b5", "c3c7c4"), .50 - .30 * p.polish + .02 * n(37, 3, 60, .8) + .02 * brush, 1.)
    s.paint(ramp(.5 + .2 * fine, "c0c4c1", "d3d7d5"), .85 * frost, rough=.62 - .12 * p.polish).paint("bfc2bf", .6 * ring, rough=.5)
    s.paint(ramp(.5 + .25 * n(38, 6, 50, .7), "8a7566", "a88f80"), p.rust * np.clip(1.3 * wart + .35 * area, 0, 1) * (1 - dark), rough=.42)
    s.shade(np.full_like(r, 1 + .7 * g))
    s.paint(ramp(.45 + .16 * n(39, 4, 60, .7) + .10 * fine + .06 * brush * w, "303636", "485050", "636b6a"), .96 * dark, rough=.52, metal=.9)
    s.paint("1b1c1c", .9 * dot, rough=.6, metal=.6)
    return s.out(np.clip(h, 0, 1), p.relief, finish=dark)
