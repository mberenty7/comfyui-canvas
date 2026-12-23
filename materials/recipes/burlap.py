from matlib import *
LABEL = "Jute burlap"
VIEW = dict(pitch=64, zoom=2.2)
SHADING = dict(kind="fabric", sheen=.35, sheen_roughness=.6, sheen_tint=.4, specular=.25, shape="cloth", repeat=4)
PARAMS = dict(
    threads =("Threads per tile", 40, 16, 90),
    warp    =("Vertical thread",  .75, .3, 1.),
    weft    =("Horizontal thread", .53, .3, 1.),
    twill   =("Twill weave",      0., 0, 1),
    uneven  =("Uneven threads",   .5, 0, 1),
    wander  =("Loose weave",      .5, 0, 1),
    fibre   =("Coarse fibers",    .5, 0, 1),
    hairs   =("Stray hairs",      .5, 0, 1),
    aging   =("Color variety",    .4, 0, 1),
    hue     =("Color shift",      0., -.5, .5),
    sat     =("Color strength",   1., 0, 3),
    light   =("Lightness",        1., .3, 1.4),
    relief  =("Height",           .012, .003, .025))

def build(T, p):
    n = T.noise; N = p.threads; h, wa, al, ac, cu, cv, hole = weave(T, 1, N, N, (2, 2, 1) if p.twill > .5 else (1, 1, 1), p.warp, p.weft, .62 * p.uneven, .04 + .22 * p.wander, .07)
    # fibres run along each thread; the horizontal yarn is twisted, so its fibres slant across it
    wavy = n(22, 6, 60, .8, (1, 1.6)) / N; F = .55 * n(20, 110, 460, .1, (1, 9)) + .65 * n(21, 220, 900, 0., (1, 14)); fw = sample(F, T.u + cu * 7.3 + .22 * wavy, T.v)
    G = F.T; slant = ac / N * .5; ff = sample(G, T.u + slant * 1.6, T.v + cv * 5.1); twist = np.sin(2 * np.pi * (al * N * .85 + .45 * ac)) * ~wa
    fib = np.where(wa, fw, .8 * ff); lump = np.where(wa, n(24, 20, 160, .5, (1, 2.5)), n(25, 20, 160, .5, (2.5, 1)))
    solid = 1. - hole; body = h + solid * ((.030 + .075 * p.fibre) * fib + .035 * twist + .030 * lump)
    # frayed outline: fibres eat into and stick out of the thread edge
    edge = (1 - abs(ac)) + (.10 + .26 * p.fibre) * np.clip(fib + .6 * lump + .2, -1.8, .2) ; cover = ss(-.02, .20, edge) * solid
    s = Scatter(T, 9); G0 = np.clip(body, 0, 1) * .010
    s.add("hair", TWIG, p.hairs, 26000, (.5 / N, 2.2 / N), (.022, .036), bend=.6, curl=.3, lift=.35, layer=(.55, 1.0)); s.drop(G0 * .55 + .0005)
    hair = s.hit * 1.
    # colour: each thread has its own bleaching, with darker resin streaks
    t = .5 + (.05 + .16 * p.aging) * (.55 * np.where(wa, T.rng(77).standard_normal(2048)[(cu * 1999).astype(int)], T.rng(78).standard_normal(2048)[(cv * 1999).astype(int)]) + .55 * lump) + .15 * fib + .05 * twist - .07 * (~wa) * (.5 + p.aging)
    c = Surface(ramp(t, "665d48", (.22, "8e8671"), (.45, "ada693"), (.7, "c3bdad"), "d8d3c5"), .94)
    c.paint("7a5f3a", .45 * p.aging * ss(1.3, 2.4, n(33, 30, 200, .3) + .6 * fib)).shade(.62 + .38 * ss(.30, .72, h + .05 * fib)).shade(.78 + .22 * np.sqrt(np.clip(1 - ac * ac, 0, 1)))
    c.c = lerp(rgb("3a352b") * np.ones_like(c.c), c.c, cover[..., None])
    c.paint(ramp(s.rand(1), "a39b89", "d6d1c5"), hair * .9)
    H = np.maximum(np.clip(body, 0, 1) * cover, hair * np.clip(.50 + .1 * s.rand(2), 0, 1)); c.c = tint(s.soften(c.c), p.hue, p.sat, p.light)
    return c.out(np.clip(s.soften(H), 0, 1), p.relief * 40 / N, opacity=np.clip(np.maximum(cover, .92 * hair), 0, 1), warp=wa * cover)
