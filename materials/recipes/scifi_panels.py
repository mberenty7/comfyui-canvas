from matlib import *
LABEL = "Sci-fi wall panels"
VIEW = dict(pitch=66, zoom=1.1)
SHADING = dict(kind="metal", shape="flat", repeat=1)
PARAMS = dict(
    reps    =("Panels across",    2, 1, 4),
    depth   =("Depth",            1., .3, 1.6),
    bevel   =("Bevel size",       1., .3, 1.8),
    lines   =("Edge highlights",  .7, 0, 1),
    patches =("Paint patches",    .4, 0, 1),
    dents   =("Dents",            .4, 0, 1),
    wear    =("Worn edges",       .15, 0, 1),
    grime   =("Shadow grime",     .5, 0, 1),
    gloss   =("Paint gloss",      .55, 0, 1),
    lens    =("Lens brightness",  .6, 0, 1),
    hue     =("Paint color shift", 0., -.5, .5),
    sat     =("Paint color strength", 1., 0, 2),
    light   =("Paint lightness",  1., .3, 2.2),
    trim    =("Trim lightness",   .35, 0, 1))

def blueprint(T, p):
    """One 900 x 900 module: two rows of lens blocks, a wide bar between them, gasket strips, and a row with a hatch."""
    B = p.bevel; P = Panel(T, (900, 900), p.reps)
    P.add("back", (450, 230), (447, 262), 9, 3)                                            # backing plate behind the blocks
    P.cut("floor", (163 + 450, 230), (9, 262), 2, 5, every=(300, 0), count=(2, 1), line=.3)
    for y in (57, 388):                                                                    # lens blocks: body, trim band, four corner clips, lens
        blk = dict(every=(300, 0), count=(3, 1))
        P.add("paint", (463, y), (125, 84), 34, (24 * B, 3), bottom=6, **blk)
        P.add("trim", (463, y), (130, 24), 44, (27 * B, 3), bottom=8, **blk)
        for sx in (-1, 1):
            for sy in (-1, 1): P.add("trim", (463 + sx * 87, y + sy * 69), (42, 15), 45, (16 * B, 3), bottom=10, **blk)
        P.add("trim", (463, y), (70, 24), 46, 2, round=True, **blk).cut("slot", (463, y), (66, 20), 28, 2, round=True, line=.4, **blk).add("lens", (463, y), (62, 16), 46, 11, bottom=30, round=True, dome=True, line=0, **blk)
    P.add("paint", (450, 222), (446, 79), 46, (26 * B, 16 * B), bottom=6)                  # wide bar, notched where the clips meet it
    for y in (146, 298): P.cut("back", (463 + 0, y), (46, 9), 16, 5, corner=8, every=(300, 0), count=(3, 1), line=.4)
    for y in (497, 848):                                                                   # gasket strips with tabs
        P.add("back", (450, y), (450, 22), 13, 2, bottom=4, line=.3).add("paint", (343, y), (76, 17), 36, (9 * B, 4 * B), bottom=8, every=(225, 0), count=(4, 1))
    P.add("paint", (21, 672), (56, 152), 40, 4 * B, bottom=3).add("paint", (470, 672), (380, 152), 40, 4 * B, bottom=3)   # blank strip, hatch frame
    P.cut("well", (470, 668), (309, 140), 6, 9 * B, corner=46)
    P.add("paint", (470, 672), (296, 124), 38, (12 * B, 26 * B), bottom=8, corner=40)      # hatch plate
    for sx in (-1, 1):
        for sy in (-1, 1): P.cut("well", (470 + sx * 200, 672 + sy * 112), (35, 26), 9, 4, corner=9, line=.6).add("strap", (470 + sx * 200, 668 + sy * 124), (19, 34), 27, (3, 12), bottom=9)
    P.cut("paint", (470, 671), (124, 54), 25, 9 * B, corner=13).add("paint", (470, 671), (107, 38), 38, 4 * B, bottom=25)
    for x in (123, 817): P.cut("slot", (x, 671), (18, 53), 22, 3, round=True).add("lens2", (x, 671), (13.5, 48), 40, 10, bottom=24, round=True, dome=True, line=0)
    return P.done()

def build(T, p):
    n = T.noise; P = blueprint(T, p); fine, mid = n(20, 120, 500, .2), n(21, 12, 120, .7); U = 1. / (900 * P.reps)
    paint, trim, lens, dark = P.is_("paint", "back", "strap"), P.is_("trim"), P.is_("lens", "lens2"), P.is_("well", "slot", "floor")
    # palette-knife patches: big warped shards, two scales, each a slightly different mix of the paint
    du, dv = .0035 * n(30, 20, 160, .8), .0035 * n(31, 20, 160, .8)
    k1 = stones(T, 32, 24, 17, 1., None, .004).rand(1); k2 = stones(T, 36, 58, 40, 1., None, .002).rand(1); k3 = stones(T, 40, 14, 30, 1., None, .006).rand(1)
    shard = warp(.45 * k1 + .25 * k2 + .30 * k3, du, dv) - .5
    # dents: shallow bowls on the painted faces
    m1, q1, c1 = spots(T, 50, 34, (.05, .17), .13 * p.dents * ss(4, 10, P.edge), .015); m2, q2, c2 = spots(T, 55, 60, (.05, .16), .08 * p.dents * ss(3, 8, P.edge), .015)
    bowl = lambda m, q: m * np.clip(1 - q * q, 0, 1); dent = (bowl(m1, q1) + .7 * bowl(m2, q2)) * paint
    # chipped edges: paint gone where the edge line meets noise
    chip = ss(.0, .25, 1.5 * ss(8, 0, P.edge) + .50 * n(60, 60, 420, .3) + .35 * n(61, 6, 40, .8) - 3.1 + 2.0 * p.wear) * (paint + trim) * (p.wear > .01)
    h = P.h - 1.4 * dent - 1.2 * chip + .10 * mid * paint
    occ = 1.2 * np.clip((blur(P.h, 7 * U) - P.h) / 14, 0, 1) + 1. * np.clip((blur(P.h, 24 * U) - P.h) / 22, 0, 1)
    col = lambda c: tint(c, p.hue, p.sat, p.light)
    base = ramp(.5 + 1.9 * p.patches * shard + .05 * mid, "2f1b38", (.35, "452652"), (.65, "573066"), "704380")
    s = Surface(col(base), .62 - .42 * p.gloss + .10 * p.patches * shard + .015 * fine, .35)
    s.paint(col(rgb("2f2138") * np.ones_like(base)), .65 * P.is_("back") + .35 * P.is_("strap"))
    tr = ramp(np.clip(.15 + .7 * p.trim + .25 * p.patches * shard + .03 * mid, 0, 1), "0c0d0b", (.4, "191a16"), "5c5d53"); s.paint(tr, trim, rough=.60 - .22 * p.gloss, metal=.1)
    s.paint("0d090f", .92 * dark, rough=.6, metal=0.)
    # painted light catching every edge: pale tint of the part's own colour
    ln = P.line * p.lines * (.75 + .25 * ss(-1, 1, mid)); s.paint(col(rgb("d9bcd9") * np.ones_like(base)), .95 * ln * paint, rough=.3).paint("a39f82", .85 * ln * trim, rough=.35).paint(col(rgb("5d4663") * np.ones_like(base)), .5 * ln * dark)
    s.paint("a9a6a0", .9 * chip, rough=.35, metal=1.)
    # lenses: glass with hard-edged reflections
    g = warp(stones(T, 70, 52, 34, 1., None, .002).rand(1), du * .4, dv * .4); s.paint(ramp(np.clip(.15 + .75 * p.lens + .75 * (g - .5), 0, 1), "26343a", (.4, "6f8790"), (.75, "a5b6bc"), "dfe8ea"), P.is_("lens"), rough=.07, metal=0.)
    s.paint(ramp(np.clip(.05 + .45 * p.lens + .6 * (g - .5), 0, 1), "18262b", (.5, "4c646c"), "b9cbd0"), P.is_("lens2"), rough=.07, metal=0.)
    s.shade(1 - .85 * p.grime * np.clip(occ, 0, 1) * (1 - lens)); s.shade(1 + .22 * m1 * paint * ss(.55, .9, q1))
    lo, hi = -2., 48.; return s.out(np.clip((h - lo) / (hi - lo), 0, 1), (hi - lo) * U * p.depth, paint=paint, trim=trim, lens=lens)
