from matlib import *
LABEL = "Chipped painted metal"
VIEW = dict(pitch=60, zoom=1.2)
SHADING = dict(kind="metal", shape="sphere", repeat=2)
PARAMS = dict(
    chips   =("Chipped area",     .13, 0, .7),
    size    =("Chip size",        .5, 0, 1),
    streaks =("Brushed edges",    .25, 0, 1),
    flakes  =("Small flakes",     .5, 0, 1),
    marks   =("Scratches",        .4, 0, 1),
    rust    =("Rust",             .5, 0, 1),
    gloss   =("Paint gloss",      .75, 0, 1),
    grime   =("Stains",           .35, 0, 1),
    hue     =("Paint color shift", 0., -.5, .5),
    sat     =("Paint color strength", 1., 0, 1.3),
    light   =("Paint lightness",  1., .4, 1.6),
    relief  =("Height",           .003, .0005, .01))

def build(T, p):
    n = T.noise; r, w = worn(T, 1, p.streaks, 4.4 - 2.8 * p.size, .78); V = rank(blur(r, .006)); a = p.chips; on = (a > .003) * 1.
    fine = n(20, 130, 500, .1); brush = n(21, 110, 700, .1, (14, 1)) * .7 + .4 * n(23, 30, 200, .3, (6, 1)); mid = n(22, 20, 160, .5)
    chip = (1 - ss(a - .012, a + .012, r)) * on
    # small flakes on their own: short strokes, gathered in loose trails round the chips
    trail = ss(.3, 1.7, 1.0 * n(24, 6, 40, .6) + 1.6 * (a + .30 - V)); f = .8 * n(25, 45, 200, .2, (2.2, 1)) + .6 * n(26, 45, 200, .2, (1, 1.8)) + .4 * fine
    flake = ss(2.0, 2.4, .8 * f + .7 * n(36, 130, 600, 0.) + 2.0 * trail - .5 + .9 * (p.flakes - .5)) * (p.flakes > .02)
    sc = ss(.30, .55, scratches(T, 30, int(170 * p.marks ** 1.5), .0014, 20, (.008, .06)) * (.7 + .3 * mid)) if p.marks > .03 else 0 * r
    bare = np.maximum(np.maximum(chip, flake), sc); body = 1 - bare
    # rust: crumbs along the rim of each chip and most small flakes; the middle of a big chip stays steel
    core = 1 - ss(a - .62 * a - .05, a + .02, V); rim = .95 * mid + .55 * fine + 1.35 * (1 - 2 * core) + 3.2 * (p.rust - .5)
    rust = bare * ss(-.10, .25, rim) * ss(0, .06, p.rust); fresh = ss(-.5, .5, n(27, 6, 50, .7) + .5 * fine - .25 + 1.0 * chip * (1 - .5 * core) - .45 * flake)
    halo = np.clip(blur(rust, .003) * 1.6, 0, 1) * body
    # height: paint has thickness, steel is brushed, rust is lumpy
    h = .30 + .016 * brush * bare + .42 * blur(body, .0008) + .20 * blur(rust, .0006) * (.8 + .12 * fine) + .012 * n(28, 2, 14, 1.) * body
    paint = ramp(.5 + .16 * n(29, 1.5, 10, 1.) + .03 * mid, "bb8204", (.5, "cf9606"), "dda81c"); paint = tint(paint, p.hue, p.sat, p.light)
    rough = .46 - .38 * p.gloss + .012 * n(30, 3, 40, .8) + .05 * ss(.8, 2.2, n(31, 130, 500, 0.)) * ss(0, 1.2, n(32, 3, 20, .8))
    s = Surface(paint, rough, 0.)
    stain = ss(.7, 2., n(33, 6, 60, .8) + .5 * n(34, 40, 200, .3)) * p.grime; s.paint("8c6826", .55 * stain, rough=.34).paint("8a4a1c", .45 * p.rust * halo, rough=.4)
    s.paint(ramp(.5 + .12 * brush + .18 * n(35, 3, 30, .9), "7d8285", (.5, "a5abad"), "c9cdcd"), bare, rough=.36 + .04 * brush, metal=1.)
    s.paint(ramp(np.clip(fresh + .10 * fine, 0, 1), "6e4532", (.35, "8a4a28"), (.7, "cc6322"), "e88f4a"), .96 * rust, rough=.80, metal=.05)
    return s.out(np.clip(h, 0, 1), p.relief, paint=body, rust=rust)
