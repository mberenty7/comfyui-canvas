from matlib import *
LABEL = "Washed-out painted planks"
VIEW = dict(pitch=54, zoom=1., yaw=63)
SHADING = dict(shape="flat")
PARAMS = dict(
    count   =("Planks",            4, 2, 8),
    gap     =("Gap width",         .0035, .001, .012),
    ends    =("Board ends",        0., 0, 1),
    broken  =("Chipped edges",     .5, 0, 1),
    grain   =("Grain",             .5, 0, 1),
    knots   =("Knots",             .5, 0, 1),
    paint   =("Paint left",        .45, 0, 1),
    bare    =("Bare wood streaks", .4, 0, 1),
    green   =("Green tint",        .5, 0, 1),
    grime   =("Grime",             .4, 0, 1),
    marks   =("Dents and scratches", .4, 0, 1),
    relief  =("Height",            .013, .004, .03))

def build(T, p):
    n = T.noise; c = planks(T, 1, p.count, p.gap, p.ends); line, knot, bend, tone = wood(T, 10, c, .0056, p.knots)
    # every board samples the noise somewhere else, and fibres bend round knots
    U, V = T.u + c.rand(1) + .5 * bend, T.v + c.rand(2); own = lambda id, lo, hi, b, s: sample(n(id, lo, hi, b, (1, s)), U, V)
    fib = .45 * grain(T, 20, c.rand(1) + 1.2 * bend, c.rand(2), 44) + .75 * sample(n(22, 170, 800, .1, (1, 40)), T.u + c.rand(1) + 1.2 * bend, V); streak, cloud, big = own(24, 5, 90, .7, 9), n(25, 3, 50, 1.), n(26, 1.4, 8, 1.)
    fine = own(27, 90, 500, .2, 5)
    # gap: splinters bite in steps along the edge, debris fills bits of it
    step = sample(n(30, 14, 90, .4, (3, 1)), np.sign(c.du) * .2 + c.rand(3), np.floor(T.v * 170 + 1.5 * n(31, 4, 30)) / 170)
    e = c.edge - p.broken * (.0022 * np.clip(step + .3, 0, 2.2) + .0010 * np.clip(fib + .5 * fine, 0, 3)) + .0022 * np.clip(-step - .3, 0, 2)
    body = ss(-.0004, .0008, e); fill = ss(.9, 1.3, n(32, 10, 120, .5, (.5, 1)))
    # bare wood: long soft-ended streaks where the skin peeled off, with a raised lip
    f = own(35, 5, 20, 1.7, 26) + .05 * fine + .08 * own(36, 14, 160, .8, 8); f = f - np.quantile(f, 1 - .12 * p.bare)
    skin = 1 - ss(-.05, .20, f) * (p.bare > .01); lip = np.exp(-((f + .10) / .07) ** 2) * (p.bare > .01) * ss(-.2, .8, cloud)
    # leftover paint: ragged flecks that sit on the ridges, caught by the grain
    g = .60 * own(40, 5, 40, .8, 5) + .62 * own(41, 30, 380, .3, 9) + .34 * fib + .16 * fine - .5 * line + .42 * n(42, 2, 8, 1.)
    left = lambda f, cover: ss(-.05, .75, f - np.quantile(f, 1 - cover)) * skin * body if cover > .001 else 0 * f
    white = left(g, .26 * p.paint); dark = left(.55 * own(44, 6, 50, .8, 4) + .55 * own(45, 26, 280, .3, 6) + .55 * g + .2 * fib, .12 * p.paint)
    sc = scratches(T, 50, int(60 * p.marks), .0006, 0, (.004, .024)) * ss(-.4, .8, n(51, 4, 20, .8)) if p.marks > .04 else 0 * f
    dent = ss(1.9, 2.4, n(52, 60, 260, .3)) * ss(.6, 1.6, n(53, 3, 14, .8) + p.marks) * p.marks
    G = .4 + 1.2 * p.grain; round = np.sqrt(np.clip(1 - (1 - np.clip(e / .006, 0, 1)) ** 2, 0, 1))
    face = .74 + .10 * round + c.rand(5, -.03, .03) + c.rand(6, -.25, .25) * c.du + G * (-.062 * line * lerp(.55, 1, skin) + .013 * fib * lerp(.5, 1, skin) + .011 * fine) + .012 * cloud + .05 * knot + .020 * (white + dark) + .055 * lip - .035 * (1 - skin) - .10 * sc - .09 * dent
    h = lerp(.10 + .38 * fill + .03 * fine, face, body)
    # colour: faded paint soaked into wood
    s = Surface(ramp(.5 + .15 * cloud + .15 * streak + .05 * fib + c.rand(7, -.12, .12), "776856", (.3, "8f7f6a"), (.55, "a08e78"), (.8, "ae9983"), "bca690"), .82 + .03 * fine)
    gr = ss(-.5, 1.7, .75 * big + .55 * cloud + .35 * streak + 2.2 * (p.green - .5)) * ss(0, .15, p.green)
    s.paint(ramp(.5 + .22 * streak + .12 * cloud, "4c5446", "6b7361", "848a76"), .55 * gr).paint("8fa58f", .34 * ss(1., 2.4, own(47, 6, 60, .8, 5) + .3 * big) * ss(0, .4, p.green))
    s.paint("4c4d3e", .75 * p.grime * ss(.5, 2., n(29, 2, 24, 1.1) + .25 * streak)).paint("5b4c4a", .55 * p.grime * ss(.5, 2., n(28, 3, 60, .8) + .2 * streak))
    s.paint(ramp(.5 + .22 * fib + .15 * fine + .1 * cloud, "a58470", "b89a85", "c9ae9a"), .9 * (1 - skin), rough=.78)
    s.paint("39443d", .72 * dark, rough=.7).paint(ramp(.5 + .2 * cloud + .15 * fib, "98a3a6", "b4bdc0", "cdd2d2"), .80 * white * (1 - .6 * dark), rough=.68)
    s.paint("57412f", .70 * knot).paint("b29f77", .45 * lip + .22 * p.grain * ss(.6, 1.6, fib) * skin)
    s.shade(1 + .035 * fib + .035 * fine + .10 * (tone - .5) * p.grain).paint("3d382c", np.clip(line * (.24 + .52 * p.grain) * ss(-1.6, 1.2, n(48, 3, 30, .9) + .4 * fib) * lerp(.35, 1, skin), 0, .8)).paint("2b251d", np.clip(.5 * sc + .55 * dent, 0, .8))
    s.paint("2a231a", .42 * (1 - ss(0, .003, e)) * body).paint(ramp(.4 + .3 * fill + .1 * fine, "15110c", "3a2f1f", "66563a"), 1 - body, rough=.95)
    return s.out(h, p.relief, boards=body, paint=np.maximum(white, dark))
