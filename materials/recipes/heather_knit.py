from matlib import *
LABEL = "Heathered fleece knit"
VIEW = dict(pitch=62, zoom=2.2)
# How a renderer should shade it. Cloth: dull base, plus a soft glow at grazing angles from the fuzz (sheen).
SHADING = dict(kind="fabric", sheen=.85, sheen_roughness=.4, sheen_tint=.7, specular=.25, shape="cloth", repeat=4)
PARAMS = dict(
    stitches =("Stitches per tile", 72, 32, 120),
    yarn     =("Yarn thickness",  .5, 0, 1),
    uneven   =("Uneven stitches", .4, 0, 1),
    heather  =("Heather contrast", .45, 0, 1),
    streaks  =("Streak length",   .5, 0, 1),
    dark     =("Dark yarn",       .5, 0, 1),
    fuzz     =("Fuzz",            .4, 0, 1),
    hue      =("Color shift",    0., -.5, .5),
    sat      =("Color strength", 1., 0, 1.5),
    light    =("Lightness",       1., .5, 1.6),
    relief   =("Height",          .005, .001, .012))

def tint(c, hue, sat, val):
    """Turn the hue (YIQ rotation), then scale colour strength and lightness."""
    M = np.array([[.299, .587, .114], [.596, -.274, -.322], [.211, -.523, .312]]); q = c @ M.T; a = 2 * np.pi * hue; i = q[..., 1] * np.cos(a) - q[..., 2] * np.sin(a); j = q[..., 1] * np.sin(a) + q[..., 2] * np.cos(a)
    return np.clip(np.stack([q[..., 0], i * sat, j * sat], -1) @ np.linalg.inv(M).T * val, 0, 1).astype(np.float32)

def build(T, p):
    n = T.noise; N = p.stitches
    h, s, t, cu, cv = knit(T, 1, N, N, .125 + .11 * p.yarn, .25, .02 + .16 * p.uneven); yarn = ss(0, .25, h)
    # yarn colour: long runs along each course, plus single odd legs. Read at the leg centre so a stitch is one colour.
    L = 3 + 9 * p.streaks
    run = lambda id, lo, hi, b, k: sample(n(id, lo, hi, b, (k, 1)), cu, cv)
    mix = .50 * run(20, 14, 90, .5, L) + .55 * run(21, 30, 140, .2, L * .6) + .62 * run(22, 60, 400, 0., 1.5) + .22 * n(23, 2, 8, 1., (2, 1))
    fibre = n(30, 200, 900, .2, (1, 2)); twist = np.sin(2 * np.pi * (1.7 * s + .55 * t)) * yarn            # plies wind round the yarn
    f = p.fuzz * T.up(smear(T.sim.noise(35, 150, 500, .1), np.cos(2.2 * T.sim.noise(36, 8, 60, .6)), np.sin(2.2 * T.sim.noise(36, 8, 60, .6)), 8))
    H = np.clip(h + .035 * twist + .03 * fibre * yarn + .045 * f + .12 * p.fuzz * (blur(h, .35 / N) - h), 0, None)
    c = ramp(.5 + (.07 + .19 * p.heather) * (mix - .9 * (p.dark - .5)) + .03 * fibre + .02 * twist, "1c2c0d", (.22, "2c4a1c"), (.42, "437545"), (.62, "5f9a68"), (.82, "7db587"), "9ccba4")
    k = Surface(c, .92 + .03 * fibre).shade(.30 + .70 * ss(.08, .85, h)).paint("8fc39a", np.clip(.13 * f + .05 * p.fuzz, 0, .4) * (.35 + .65 * yarn))
    k.c = tint(k.c, p.hue, p.sat, p.light)
    return k.out(np.clip(H / 1.15, 0, 1), p.relief * 72 / N, yarn=yarn)
