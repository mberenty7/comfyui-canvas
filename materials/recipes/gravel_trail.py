from matlib import *
LABEL = "Gravel trail"
VIEW = dict(pitch=54, zoom=1.15)
SHADING = dict(shape="flat")
PARAMS = dict(
    rocks   =("Rocks",          .55, 0, 1),
    size    =("Rock size",      1., .6, 1.5),
    patches =("Bare patches",   .5, 0, 1),
    worn    =("Rounded rocks",  .2, 0, 1),
    gravel  =("Fine gravel",    .6, 0, 1),
    needles =("Pine needles",   .5, 0, 1),
    warmth  =("Rock warmth",    .5, 0, 1),
    dust    =("Dust",           .5, 0, 1),
    damp    =("Dampness",       0., 0, 1),
    relief  =("Height",         1., .4, 1.5))

def build(T, p):
    n = T.noise; big, mid, fine = n(1, 2, 12), n(2, 10, 120, .8), n(3, 80, 500, .2); z = p.size
    area = T.sim.noise(5, 1.5, 7, .9) + .35 * T.sim.noise(6, 8, 30, .7); drift = lerp(1., ss(-.5, 1.1, area), min(1, p.patches * 1.7))          # rocks gather, sand shows between
    clod, _ = grit(T, 7, 150); soil = .0040 * n(5, 1.5, 7, .9) + .0016 * n(4, 5, 60, .9) + .0014 * clod + .0004 * fine
    duff = ss(-.3, 1.3, T.sim.noise(8, 2, 14, .9)); w = (max(0, p.worn - .3), min(1, p.worn + .4))
    s = Scatter(T, 9)
    s.add("grains", ROCK, p.gravel, 60000, (.0026, .0075), (.6, 1), curl=.7, lift=.2, shape=w, layer=(0, .8), sink=.05)
    s.add("gravel", ROCK, p.gravel, 19000, (.0065, .0170), (.55, .95), curl=.85, lift=.25, shape=w, layer=(.05, .9), sink=.05, where=.30 + .70 * drift)
    s.add("rocks",  ROCK, p.rocks, 4800, (.014 * z, .042 * z), (.6, .95), curl=.95, lift=.35, shape=w, layer=(.3, .95), sink=.08, where=.14 + .86 * drift)
    s.add("big",    ROCK, p.rocks, 90, (.040 * z, .070 * z), (.6, .9), curl=.85, lift=.3, shape=w, layer=(.4, .9), sink=.15, where=.15 + .85 * drift)
    s.add("needles", TWIG, p.needles, 27000, (.016, .044), (.020, .034), bend=.22, lift=.45, layer=(.45, 1.02), where=.22 + .78 * duff)
    s.add("twigs",  TWIG, p.needles, 14, (.025, .06), (.08, .13), bend=.06, lift=.5, layer=(.7, 1))
    s.drop(soil); G = s.group; stone = G("rocks") + G("big") + G("gravel") + G("grains"); large = G("rocks") + G("big"); need = G("needles"); twig = G("twigs")
    vein = np.exp(-(n(10, 5, 40, .9) / .05) ** 2) * (s.rand(8) > .7)
    h = s.h + large * (.00035 * mid + .00012 * fine - .0002 * vein) + twig * .00015 * fine
    # colour
    duffy = T.up(duff); S = Surface(ramp(.5 + .20 * mid + .16 * fine + .12 * big - .30 * (duffy - .4) * p.needles * 2, "3f322a", "63544a", (.8, "7c6d62"), "918377"), .94)
    t = .5 + .85 * (s.rand(2) - .5) + .10 * mid + .05 * fine; pick = s.rand(3)
    cool, tan = ramp(t, "746e69", (.4, "979089"), "bcb5ae"), ramp(t, "786859", (.4, "9d8b7b"), "c2b3a4")
    S.paint(np.where((pick < .15 + .6 * p.warmth)[..., None], tan, cool), stone, rough=.86)
    S.paint(ramp(t, "5e5b5a", "8a8887"), stone * (s.rand(4) > .93)).paint("a98a6a", large * .45 * ss(.4, 1.8, n(11, 6, 50, .9)) * (s.rand(5) > .55)).paint("d8d0c6", .35 * vein * large)
    S.paint(ramp(s.rand(6) + .1 * fine, "643c29", (.5, "8b573e"), "ad7a59"), need, rough=.8).paint(ramp(.5 + .25 * mid, "4a382e", "7c6353"), twig, rough=.9)
    S.paint(ramp(t, "5a4b42", (.45, "7f7065"), "a99c90"), G("grains") * .72 + G("gravel") * .32)      # small stones take the soil's colour
    # sand and dust collect low on the rocks
    low = np.clip((blur(h, .010) - h) / .005, 0, 1); S.paint(ramp(.5 + .2 * mid, "715d50", "8f7a6b"), stone * p.dust * np.clip(.9 * low - .05 + .12 * mid, 0, .7), rough=.95)
    S.paint("3a2c25", .40 * low * (1 - stone))
    if p.damp: wet = ss(1.4, -.4, big + 1.8 - 3 * p.damp) * p.damp ** .5; S.shade(1 - .26 * wet); S.r = lerp(S.r, .38, .8 * wet)
    S.c = s.soften(S.c); h = s.soften(h); lo, hi = h.min(), h.max()
    return S.out((h - lo) / (hi - lo), float(hi - lo) * p.relief, rocks=stone)
