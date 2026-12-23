from matlib import *
LABEL = "Forest floor"
VIEW = dict(pitch=54, zoom=1.15)
SHADING = dict(shape="flat")
PARAMS = dict(
    leaves  =("Leaves",         .50, 0, 1),
    leafsize=("Leaf size",      1., .6, 1.6),
    curl    =("Leaf curl",      .5, 0, 1),
    twigs   =("Twigs",          .5, 0, 1),
    chips   =("Bark chips",     .5, 0, 1),
    litter  =("Fine litter",    .7, 0, 1),
    warmth  =("Leaf color",     .5, 0, 1),
    standout=("Standout pieces", .35, 0, 1),
    damp    =("Dampness",       .25, 0, 1),
    relief  =("Height",         1., .4, 1.6))

def build(T, p):
    n = T.noise; big, mid, fine = n(1, 2, 12), n(2, 10, 120, .8), n(3, 80, 500, .2)
    clod, _ = grit(T, 5, 120); soil = .0022 * n(4, 3, 40, 1.) + .0016 * clod + .0006 * fine
    z = p.leafsize; c = p.curl
    s = Scatter(T, 9)
    s.add("litter", TWIG, p.litter, 42000, (.010, .046), (.05, .13), bend=.12, lift=.3, layer=(0, .95))
    s.add("bits",   CHIP, p.litter, 24000, (.008, .030), (.12, .34), bend=.05, curl=.3, lift=.35, layer=(0, 1))
    s.add("chips",  CHIP, p.chips, 3000, (.020, .070), (.08, .22), bend=.08, curl=.3, lift=.35, layer=(.2, 1))
    s.add("small",  LEAF, p.leaves, 6400, (.016 * z, .046 * z), (.26, .50), bend=.12, curl=1.2 * c, lift=.4, shape=(0, 1), layer=(.2, 1.03))
    s.add("big",    LEAF, p.leaves * (.4 + 1.2 * p.standout), 150, (.050 * z, .096 * z), (.24, .42), bend=.12, curl=.8 * c, lift=.45, shape=(0, 1.12), layer=(.45, 1))
    s.add("twigs",  TWIG, p.twigs, 700, (.045, .17), (.025, .055), bend=.14, lift=.5, layer=(.35, 1))
    s.drop(soil); G = s.group; even = .6 + .8 * p.standout          # low = no piece much lighter or darker than the rest
    x, y = s.x, s.y
    leaf = G("small") + G("big"); wood = G("twigs") + G("chips"); fluff = G("litter") + G("bits")
    # fine surface relief on the pieces
    fib = np.sin(y * 9 + s.rand(1, 0, 40) + 1.5 * np.sin(x * 4)); vein = np.exp(-(y / .06) ** 2); side = np.clip(np.sin((abs(y) * 1.3 - x) * 24), 0, 1) ** 6 * (1 - vein)
    h = s.h + .00008 * fib * wood + .00012 * side * leaf + .00016 * mid * wood + .00007 * fine
    # colour: soil, then each kind with its own per-piece shade
    S = Surface(ramp(.5 + .2 * mid + .15 * fine, "231917", "342624", "48362f"), .95)
    S.paint(ramp(s.rand(2) + .10 * mid, "3a2a26", (.35, "5a413a"), (.7, "755a4f"), "927769"), fluff, rough=.9)
    S.paint(ramp(.5 + (s.rand(3) - .5) * even + .05 * fib + .10 * mid, "46332d", (.4, "674e44"), (.75, "836959"), "a18b7b"), wood, rough=.86)
    t = .5 + (s.rand(4) - .5) * even; w = p.warmth
    dry = ramp(t, "4d362e", (.3, "6d4f43"), (.65, "876657"), "a08475"); hot = ramp(t, "5e3424", (.35, "87503a"), (.7, "a36a4e"), "b4876f"); grey = ramp(t, "54463f", "77665c", "95867a")
    pick = s.rand(5); lc = np.where((pick < .95 * w)[..., None], hot, dry); lc = np.where((pick > .96 - .4 * (1 - w))[..., None], grey, lc)
    S.paint(lc, leaf, rough=.62)
    S.shade(1 + leaf * (.13 * mid + .22 * vein - .10 * side - .22 * ss(.45, 1, abs(y)) - .12 * ss(.5, 1, abs(x))) + (wood + fluff) * .05 * fib)
    S.paint("2a1b16", leaf * .35 * ss(.6, 2.6, n(6, 14, 90, .8) + 1.2 * (s.rand(6) - .5)))
    # depth: buried pieces sit in shade and pick up dirt
    deep = np.clip((blur(h, .012) - h) / .006, 0, 1); S.paint("1f1614", .55 * deep)
    wet = ss(1.4, -.4, big + 1.8 - 3 * p.damp) * p.damp; S.shade(1 - .42 * wet); S.r = lerp(S.r, .38, .8 * wet)
    S.c = s.soften(S.c); h = s.soften(h); lo, hi = h.min(), h.max()
    return S.out((h - lo) / (hi - lo), float(hi - lo) * p.relief, leaves=leaf)
