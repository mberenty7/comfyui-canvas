# matlib cheat sheet (v0.1) - read this, not the source
Recipe = `PARAMS = dict(key=("Artist label", default, min, max))` + `build(T, p)` returning `Surface.out(height, relief, name=mask)`.
Run (inside materials/, with .venv Python): `python -m matlib preview|cook|sweep recipes/x.py --size 1024 [--set k=v] [--ref photo.jpg] [--zoom 1] [--pitch 54=ground, 68=wall] [--yaw 0]`
Loop: preview against --ref, fix, repeat; then `sweep` every slider; then `cook --size 2048`.

Units: u,v and widths are fractions of the tile (v down). Heights 0..1, multiplied by relief. noise() is mean 0, std 1. Masks 0..1.
Every random element takes an `id`; reusing an id gives the same pattern. Leave gaps of 5+ between ids.

FIELDS   T.noise(id, lo, hi, beta=1, stretch=(1,1))  lo..hi = features per tile; beta 0.1 gritty, 1 cloudy. T.u T.v
MATHS    ss(a,b,x) smoothstep | lerp | rank(x) -> even 0..1, so thresholds are exact area fractions | profile(x, [(in,out)..]) | blur(x, .004) | warp(x,du,dv) | std
SIM      S = T.sim: flow_channels, erode, flutes run on S, then `T.up(a, b)` to output size. Do detail after T.up.
LAYOUT   stones(T,id,nu,nv,jitter,round) irregular cells | bricks(T,id,courses(even),per_row,gap,round) -> Cells .edge .du .dv .rand(k,lo,hi) .tilt(k,amt)
         planks(T,id,count,gap,ends=chance of butt joints) boards along V -> Cells. Give each board its own noise: sample(noise, T.u+c.rand(1), T.v+c.rand(2))
         overlap(T,id,courses(even),per_row,gap,stagger,tail 0 square..1 round,uneven,ragged) roof tiles, slates, scales, feathers -> Cells + .x .y .lift .tail .side .below.
            Height = .lift * most of the range + surface detail; shade with exp(-.below/.012); scales: per_row ~ courses * 1.2, tail 1.
         flow_channels(S,id,angle,swing,count) -> rank() it, low = bed
PANELS   P = Panel(T,(W,H),reps); P.add(part,(cx,cy),(half w,half h),top,bevel|(bx,by),bottom=,corner=chamfer,round=True|r,dome=,every=(dx,dy),count=(nx,ny),line=); P.cut(...depth...); P.done()
         -> P.h (design units: relief = range/(W*reps)), P.is_(part,..), P.line edge highlights, P.edge distance to nearest edge, P.cell. Measure a straightened photo and write the parts like a blueprint; order = stacking.
SHAPE    erode(S,h,relief,drops=450000) -> h, silt | flutes(S,h,id) -> h, slope, grooves   (steep walls only)
DETAIL   chips(T,id,warp_id,size) -2..2, use x.02-.06 | cracks(T,id,cells,width,where=) | pits(T,id,scale,cover) | grit(T,id,scale) -> h, Cells | grain(T,id,u,v,stretch)
         wood(T,id,cells,spacing,knots,arch) -> line (ring edges), knot, bend, tone. Add bend to u when sampling fibres so they flow round knots.
FABRIC   weave(T,id,warps,wefts,(over,under,step),warp,weft,vary,wobble,puff) -> h, is_warp, along, across, cu, cv, hole. (1,1,1) plain, (2,2,1) twill, (3,1,1) denim, (4,1,2) satin.
         Fibres: long thin noise sampled at (u + cu*7.3, v) for warp, its transpose for weft. Loose fibres: Scatter TWIG, 20k+, width .02-.04. Holes: s.out(..., opacity=mask), 1 solid 0 hole.
         knit(T,id,wales,courses,width,lean,wobble) -> h (0 = hole), along, across, cu, cv. sample(noise, cu, cv) colours whole stitches; noise stretch (k,1) runs along the yarn.
         Set SHADING = dict(kind="fabric", sheen, sheen_roughness, sheen_tint 0 white..1 cloth colour, specular, shape="cloth", repeat). Other materials: SHADING = dict(shape="flat"|"sphere").
WEAR     spots(T,id,across,(rmin,rmax),where=0..1 field,ragged .015 round ... .05 blotchy) -> mask, q (0 centre..1 rim), Cells: lichen, droplets, pits, moss clumps (dome = sqrt(1-q*q))
         worn(T,id,streaky,size,speckle) -> rank, streak mask: thin finish rubbing off metal; threshold twice (finish, then a wider frosted halo)
         flakes(T,id,cover,size) -> mask, depth | scratches(T,id,count,width,angle,length) | runs(src,length,gain) drips down | moss(T,id,h,amount,low) -> mask, tuft ; moss_color(T,id,tuft)
SCATTER  s = Scatter(T, id); s.add(name, LEAF|TWIG|CHIP|ROCK, density 0..1, most, (len lo,hi), (width/length lo,hi), bend, curl, lift, shape, layer=(0 bottom..1 top), angle=(deg, spread), sink=burial depth, where=0..1 field: chance a piece stays); s.drop(ground)
         -> s.h s.hit s.x s.y (-1..1 on the piece) s.rand(k,lo,hi) s.group(name). Pieces settle on the pile. Ground and s.h are in TILE WIDTHS, not 0..1: end with (h-lo)/(hi-lo) and relief hi-lo.
         Raising density adds pieces without moving the others. Cost is mostly piece count: ~50k pieces = ~3 s per change.
WATER    pool(T,h,coverage) -> h, wet, depth, above | water_color(T,depth,id) -> colour, rim
COLOUR   tint(colour, hue -.5...5, sat, val) for colour sliders | ramp(field,"hex",(pos,"hex"),..) | s=Surface(colour,rough,metal); s.paint(colour|"hex", mask, rough=, metal=); s.shade(field)

Lessons
- Colour must follow form (edges, recesses, deposits). Free-floating cloudy colour looks fake.
- Palettes: sample the photo, then go darker and less saturated than it looks. Oranges and greens run hot.
- Relief: ground .02-.04, brick .02, painted metal under .01. Too tall is the usual first mistake.
- Big one-off features (large rust patch, one odd stone) give the repeat away.
- After changing a mask, check whether it used the raw or blurred height; erosion magnifies small differences.
- Wood: rings mostly straight and faint, fibres long and thin (stretch 40+), relief .013. Threshold leftover paint with fibres + rings in the mix so it breaks along the grain. Layouts: keep an element edge off u=0 or seams() raises a false alarm.
- Per-piece weathering: sample(noise, T.u+c.rand(1), T.v+c.rand(2)) so stains stop at each piece's edge; mix in some shared noise for stains that cross.
- Tiny cells (over ~30 per tile): pass stones(..., wobble=.0005) or the default warp shreds them.
- Hard surface: bottom= gives a part its own footing (steep sides); trim over a body uses the same bevel so it wraps. Depth reads from grooves cut near 0, edge lines 1.5-2 px, and blur(h)-h grime. Dents about 1 unit deep, or they look like bullet holes.
- Metal: SHADING kind="metal" (softbox studio). Contrast comes from roughness (polished .3, frosted .55), so judge it on the sphere, never the flat preview. Relief under .005.
- Chipped paint: paint rough .1-.2 metal 0; chip = crisp rank, steel only where the blurred rank is deep, rust crumbs on the rim. Blur coat edges ~.0008 in height or they sparkle.
- Worn finishes: a hard threshold looks like a stencil. Threshold the crisp rank for the ragged edge, and blur(rank) for a soft grey veil and paler outlying specks; then sprinkle dust and flecks over every layer, mostly in roughness.
- Fabric: stitches need 25+ px each at the output size; relief .005. Judge it on the cloth in the 3D view, not the flat preview.
- Rocks: ROCK with curl .7-1 (tallness), shape 0 sharp .. 1 river-worn, sink .05-.15. Use 3-4 size groups; one large-scale field in where= makes drifts and bare patches. Small stones take the soil's colour.
- Scatter edges: finish with s.soften(colour) and s.soften(height) or pieces show pixel stairs.
- Scatter: many small dull pieces + few large bright ones. Keep piece colours close together (contrast comes from shadow), twigs nearly straight, tilt small.
- References named popup_far_* are Substance Source renders sharing one camera: preview with --zoom 1 --pitch 54 lines up; add --yaw (planks: 63) if the material was turned. Their light patches are lighting, not material: flatten before sampling colour.
