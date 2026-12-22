from matlib import *
LABEL = "Aged brick"
VIEW = dict(pitch=68, zoom=1.3)
PARAMS = dict(
    mortar_width=("Mortar width",   .011, .004, .02),
    mortar_depth=("Mortar depth",   .45, 0, 1),
    wear    =("Edge wear",          .5, 0, 1),
    spall   =("Broken faces",       .10, 0, .4),
    variety =("Brick color variety", .6, 0, 1),
    lime    =("Lime staining",      .35, 0, 1),
    soot    =("Soot",               .35, 0, 1),
    moss    =("Moss",               .25, 0, 1),
    relief  =("Height",             .022, .005, .04))

def build(T, p):
    n = T.noise; mid, fine, big = n(20, 8, 120, .8), n(21, 60, 500, .3), n(22, 1.5, 10)
    b = bricks(T, 1, 12, 4, p.mortar_width); chip = chips(T, 40, 45, .8)
    # worn outline: noise eats the edge, more on some bricks
    bite = p.wear * (.35 + .65 * b.rand(1)) * np.clip(.6 * n(23, 14, 160, .7) + .5 * chip - .1, 0, None) * .0075
    e = b.edge - bite; body = ss(0, .0016, e); bev = np.sqrt(np.clip(1 - (1 - np.clip(e / .008, 0, 1)) ** 2, 0, 1))
    fl, deep = flakes(T, 50, p.spall, 48); fl = fl * body * (b.rand(2) > .25)
    face = .62 + .22 * bev + b.rand(3, -.05, .05) + b.tilt(4, 1.3) + .022 * mid + .016 * fine + .02 * chip
    pit = pits(T, 26, 28, 1.5) * body
    face = face - .07 * pit - fl * (.13 + .05 * chip + .03 * mid)
    bed, peb = grit(T, 60, 110)
    joint = .66 - .42 * p.mortar_depth + .05 * n(24, 4, 60, .9) + .05 * bed + .02 * fine
    h = lerp(joint, np.maximum(face, joint - .02), body)
    low = 1 - body * ss(.2, .9, bev)
    ms, tuft = moss(T, 70, h, .25 + .5 * p.moss, low); ms = ms * (p.moss > .01) * ss(-.3, 1.2, big + 1.6 * p.moss - .4); h = h + ms * (.05 + .02 * tuft)
    # colour
    t = .5 + (b.rand(5) - .5) * p.variety * 1.5
    s = Surface(ramp(t, "45302c", (.25, "68402f"), (.5, "7c4a3a"), (.75, "8b5a47"), "9c7560"), .86 + .03 * fine)
    s.shade(1 + .10 * mid + .06 * fine + .05 * np.clip(chip, -2, 2)).paint("35211f", .75 * (b.rand(6) < .12 * p.variety) * ss(-.8, 1, mid + big))
    s.paint(ramp(.5 + .2 * mid + .1 * chip, "74452f", "935e44", "aa7d5f"), fl, rough=.94).paint("2b1a17", .6 * pit)
    limy = ss(.5, 1.9, .7 * big + .7 * n(27, 5, 90, .8) + 1.5 * p.lime) * p.lime
    s.paint("c9bfb0", .75 * limy * (1 - .5 * fl)).paint("b9ab98", .35 * body * (1 - ss(0, .006, e)))
    s.paint(ramp(.5 + .18 * n(25, 6, 90, .7) + .25 * (bed - .4), "4f4840", "7c7367", "a0978a"), 1 - body, rough=.95)
    drip = runs((1 - body) * ss(.3, 1.5, n(28, 6, 60, .5)), .10, 2.2)
    s.paint("231f1d", np.clip(p.soot * (.55 * drip + .55 * ss(-.4, 1.8, big + .4 * mid)), 0, .85)).shade(.72 + .28 * ss(0, .35, bev + 1 - body))
    s.paint(moss_color(T, 75, tuft), .95 * ms, rough=.96)
    return s.out(h, p.relief, brick=body)
