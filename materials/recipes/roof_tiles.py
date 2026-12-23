from matlib import *
LABEL = "Weathered roof tiles"
VIEW = dict(pitch=54, zoom=1., yaw=52)
SHADING = dict(shape="flat")
PARAMS = dict(
    courses =("Rows",             4, 2, 10),
    across  =("Tiles per row",    8, 3, 16),
    tail    =("Rounded ends",     0., 0, 1),
    uneven  =("Uneven laying",    .3, 0, 1),
    roll    =("Rolled side",      .5, 0, 1),
    grooves =("Grooves",          .5, 0, 1),
    variety =("Color variety",    .4, 0, 1),
    grime   =("Grime",            .5, 0, 1),
    lichen  =("Dark lichen",      .6, 0, 1),
    pale    =("Pale lichen",      .4, 0, 1),
    moss    =("Moss clumps",      .25, 0, 1),
    hue     =("Color shift",      0., -.5, .5),
    relief  =("Height",           .045, .01, .08))

def build(T, p):
    n = T.noise; mid, fine = n(20, 10, 120, .8), n(21, 90, 500, .2); big = n(22, 1.5, 9, 1.)
    c = overlap(T, 1, p.courses, p.across, .0032 * (1 - .8 * p.tail), .5, p.tail, .05 + .22 * p.uneven, .0004 + .0009 * p.uneven)
    own = lambda id, lo, hi, b, st=(1, 1): sample(n(id, lo, hi, b, st), T.u + c.rand(30), T.v + c.rand(31))        # each tile weathers on its own
    body = c.edge > 0; W = 1 / (2 * p.across); x = c.x + .012 * own(23, 2, 14, 1., (1, 3))
    # section across a tile: a rolled band on the left, thin grooves by the right joint
    roll = p.roll * (1 - ss(-.62, -.50, x)) * np.sqrt(np.clip((c.side + .001) / .010, 0, 1)); line = p.roll * np.exp(-((x + .50) / .035) ** 2)
    gv = lambda at, wd: np.exp(-((x - at) / wd) ** 2); groove = p.grooves * (.8 * gv(.60, .022) + gv(.70, .026) + .7 * gv(.80, .020) + .45 * gv(-.40, .018)) * ss(-.9, .3, own(24, 2, 12, .8, (1, 2)) + 1.)
    rnd = np.sqrt(np.clip(1 - (1 - np.clip(c.edge / .0035, 0, 1)) ** 2, 0, 1)); chip = np.clip(own(25, 30, 220, .5) - 1.2, 0, 2) * (1 - ss(0, .008, c.edge))
    k = .045 / max(p.relief, .001) * .045                                                                        # surface detail keeps its real size as Height changes
    h = .86 * c.lift + (k / .045) * (.125 * roll - .050 * line - .050 * groove + .05 * rnd - .035 * chip + .0035 * mid + .0040 * fine) + (c.rand(3, -.03, .03) + c.tilt(4, .35)) * p.uneven
    h = np.where(body, h, .30)
    # clay
    t = .5 + (c.rand(5) - .5) * 1.1 * p.variety + .07 * own(26, 8, 90, .6); clay = ramp(t, "6f4334", (.3, "86503d"), (.6, "965d48"), "a56e57")
    s = Surface(tint(clay, p.hue, 1., 1.), .86 + .03 * fine).shade(1 + .05 * mid + .045 * fine)
    worn = ss(.2, 1.3, own(27, 9, 120, .6, (1, 1.7)) + .5 * mid) ; s.paint(tint(ramp(.5 + .2 * mid, "a16852", "b5826d"), p.hue, 1., 1.), .42 * worn); s.paint("c39a86", .30 * ss(1., 2.2, n(34, 160, 500, 0.) + .5 * worn)).paint("4a2f24", .40 * ss(1.2, 2.3, n(35, 120, 480, 0.) + .4 * mid))
    dirt = ss(.35, 1.35, .95 * own(28, 5, 160, .45, (1, 1.8)) + .30 * fine + .35 * big + 1.8 * (p.grime - .5)) * ss(0, .15, p.grime); s.paint("5f4133", .55 * dirt)
    s.paint("4a3323", np.clip(.75 * line * p.roll * 1.6 + .55 * groove, 0, .85) * (.5 + .5 * ss(-1, 1, own(29, 3, 40, .8)))).paint("c98a6c", .30 * (1 - ss(0, .003, c.tail)) * body)
    # lichen gathers in loose colonies, more on some tiles
    col = lambda id, amt: ss(.3, 1.9, .8 * own(id, 4, 26, .7) + .5 * n(id + 1, 2, 10, 1.) + 1.3 * (c.rand(id) - .5) + 2.4 * (amt - .5)) * ss(0, .1, amt)
    d1, q1, c1 = spots(T, 40, 74, (.16, .52), .9 * col(60, p.lichen), .035); d2, q2, c2 = spots(T, 45, 150, (.15, .55), .75 * col(60, p.lichen), .04)
    dark = np.maximum(d1 * (.75 + .25 * ss(.2, .9, q1)), .85 * d2); s.paint(ramp(.5 + .25 * fine + .3 * (c1.rand(4) - .5), "332c1e", "4e4634"), .88 * dark, rough=.95)
    g1, r1, k1 = spots(T, 50, 30, (.10, .48), .45 * col(63, p.pale), .016); ring = .45 + .55 * ss(.25, .8, r1)
    s.paint(ramp(.5 + .3 * fine + .25 * mid, "7f7d68", "a5a48e"), .72 * g1 * ring * (.7 + .3 * k1.rand(5)), rough=.93)
    g2, r2, k2 = spots(T, 55, 52, (.06, .26), .25 * col(66, p.pale), .012); s.paint("d3cdbd", .85 * g2 * (.5 + .5 * ss(.2, .7, r2)), rough=.92)
    film = ss(1.0, 2.6, own(33, 3, 50, .8) + .8 * (roll > .3) + 1.2 * (p.pale - .5)) * p.pale; s.paint("7d7660", .38 * film * (.6 + .4 * ss(-1, 1, mid + fine)))
    m, q, km = spots(T, 58, 24, (.10, .27), .20 * ss(0, .3, p.moss) * (.3 + 1.6 * p.moss) * ss(.0, .8, c.y + .3 * big), .05); dome = m * np.sqrt(np.clip(1 - q * q, 0, 1)); tuft = n(59, 130, 480, 0.)
    h = h + (k / .045) * (dome * (.095 + .018 * tuft) + .010 * dark + .012 * g1 * ring)
    s.paint(ramp(.5 + .16 * tuft, "4d4233", "6b5e48", "8d7f63"), m, rough=.97)
    # the joints, the cut end of each tile, and the damp strip it shelters
    s.paint("3a281d", .70 * np.exp(-c.below / .012) * body).paint("241d17", (1 - ss(.0010, .0024, c.tail + .0004 * mid)) * .92 * body).paint("4a2e22", .5 * (1 - ss(0, .0025, c.side)) * body).paint("17120e", 1. - body, rough=.97)
    return s.out(np.clip((h + .06) / 1.22, 0, 1), p.relief, tiles=body.astype(np.float32), lichen=np.maximum(dark, g1))
