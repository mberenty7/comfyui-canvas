from matlib import *
LABEL = "Eroded rock"
VIEW = dict(pitch=54, zoom=1.)
SHADING = dict(shape="flat")
#          label               default  min  max
PARAMS = dict(
    water   =("Water coverage",     .15, 0, .40),
    flow    =("Channel direction",  36, -90, 90),
    bend    =("Channel bend",       30, 0, 60),
    channels=("Channel count",      7, 3, 12),
    relief  =("Height",             .036, .01, .06),
    erosion =("Erosion",            .45, 0, 1.2),
    sediment=("Sediment",           1., 0, 1.5),
    patina  =("Green staining",     1., 0, 1.4))

def build(T, p):
    S, w, n = T.sim, p.water, T.noise
    q = rank(flow_channels(S, 1, p.flow, p.bend, p.channels))
    h = profile(q, [(0, 0), (w, .15), (w + .13, .27), (w + .21, .62), (w + .42, .78), (1, 1)])
    h = blur(h, .0012) + .06 * S.noise(8, 4, 40, 1.1) * ss(.3, .7, h)
    h, dirt = erode(S, h, p.relief, p.erosion * 1e6)
    broad = blur(h, .006); h, slope, fl = flutes(S, h, 9)
    h, slope, dirt, fl, broad = T.up(h, slope, blur(dirt, .0015), fl, broad)
    # surface detail: polished slabs vs broken rubble
    top = ss(.62, .82, broad) * (1 - slope); smooth = ss(-.8, .8, n(23, 2, 14)) * top; rough = lambda k: 1 - k * smooth
    chip, crag, mid = chips(T, 2), abs(n(20, 18, 420, .75)), n(22, 10, 120, .8)
    h = h + .06 * chip * rough(.72) * (.25 + .75 * ss(.18, .5, broad)) - .034 * crag * rough(.8) + .018 * n(21, 60, 500, .35) * rough(.6) + .04 * mid * rough(.7)
    pit = pits(T, 24) * rough(.7); crack = cracks(T, 1, where=ss(-.1, .9, n(27, 3, 20, .8)) * top)
    h, wet, depth, above = pool(T, h - .09 * pit - .08 * crack, w)
    # colour
    big, spk = n(30, 1.5, 10), n(32, 80, 500, .1); streak = slope * ss(-.6, 1.4, -fl)
    pat = np.clip(ss(0, 1.5, n(31, 2, 18, .9) + .35 * mid) * (.35 + .65 * ss(.35, .75, broad)) * p.patina, 0, 1)
    silt = ss(np.quantile(dirt, .55), np.quantile(dirt, .97), dirt)
    sed = ss(.12, .75, np.clip(1.05 * np.exp(-above / .17) + .55 * silt * (1 - .6 * top) + .22 * n(33, 12, 200, .6) * rough(.8) - .2, 0, 1) * p.sediment) * (1 - .55 * streak)
    damp = np.exp(-above / .035) * (1 - wet)
    s = Surface(ramp(.48 + .17 * big + .1 * mid + .06 * spk, "2e3237", (.35, "4c5057"), (.6, "696a71"), (.85, "88868c"), "a09da2"),
                .80 - .36 * smooth - .10 * pat + .025 * spk + .10 * sed + .06 * slope)
    s.paint(ramp(.5 + .2 * mid + .12 * spk, "36433f", "5a6c68", "8c9c97"), .72 * pat)
    s.paint("a5a1a8", .42 * smooth * ss(.2, 1.6, big + .5 * mid)).paint("2a2b2d", .42 * streak)
    s.paint(ramp(.5 + .2 * n(34, 6, 90, .7) + .1 * spk, "746b62", "9d9184", "c4b9ac"), .88 * sed)
    s.paint("1c1c1e", np.clip(.75 * crack + .5 * pit, 0, 1)).shade(1 + .1 * np.clip(chip, -2, 2) * (1 - wet)).shade(1 - .12 * np.clip(crag - .5, 0, 1.2)).shade(1 - .3 * damp)
    s.r = lerp(s.r, .34, .8 * damp); col, rim = water_color(T, depth, 35, big); s.paint(col, wet, rough=.07 + .1 * rim)
    return s.out(h, p.relief, water=wet)
