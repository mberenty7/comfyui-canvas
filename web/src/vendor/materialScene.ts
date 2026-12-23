// @ts-nocheck
// Three.js scene that shows one tiling PBR material on a draped cloth, a sphere or flat ground.
// Plain JavaScript on purpose: the same file runs unbundled in a standalone page.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

const CLOTH = 3.7; // cloth width; the ball under it has radius 1

/** Drop a square of cloth over a ball (verlet), then smooth it. Takes about a second, once per page. */
let draped = null;
function drapeCloth() {
  if (draped) return draped;
  const N = 76, R = 1.012, cell = CLOTH / (N - 1);
  const p = new Float32Array(N * N * 3), q = new Float32Array(N * N * 3);
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const k = (j * N + i) * 3;
      p[k] = (i / (N - 1) - 0.5) * CLOTH + 0.05;
      p[k + 1] = R + 0.01 + rnd() * 0.02;
      p[k + 2] = (j / (N - 1) - 0.5) * CLOTH - 0.08;
    }
  q.set(p);
  const links = [];
  const link = (a, b, len, k) => links.push(a * 3, b * 3, len, k);
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const a = j * N + i;
      if (i + 1 < N) link(a, a + 1, cell, 0.5);
      if (j + 1 < N) link(a, a + N, cell, 0.5);
      if (i + 1 < N && j + 1 < N) { link(a, a + N + 1, cell * Math.SQRT2, 0.12); link(a + 1, a + N, cell * Math.SQRT2, 0.12); }
      for (const d of [2, 5]) { // resist bending, so folds stay broad
        if (i + d < N) link(a, a + d, cell * d, d === 2 ? 0.2 : 0.05);
        if (j + d < N) link(a, a + N * d, cell * d, d === 2 ? 0.2 : 0.05);
      }
    }
  for (let step = 0; step < 330; step++) {
    for (let k = 0; k < p.length; k += 3)
      for (let c = 0; c < 3; c++) {
        const v = (p[k + c] - q[k + c]) * 0.975;
        q[k + c] = p[k + c];
        p[k + c] += v - (c === 1 ? 0.0011 : 0);
      }
    for (let it = 0; it < 7; it++) {
      for (let m = 0; m < links.length; m += 4) {
        const a = links[m], b = links[m + 1];
        const x = p[b] - p[a], y = p[b + 1] - p[a + 1], z = p[b + 2] - p[a + 2];
        const d = Math.sqrt(x * x + y * y + z * z) || 1e-6, f = ((d - links[m + 2]) / d) * links[m + 3];
        p[a] += x * f; p[a + 1] += y * f; p[a + 2] += z * f;
        p[b] -= x * f; p[b + 1] -= y * f; p[b + 2] -= z * f;
      }
      for (let k = 0; k < p.length; k += 3) {
        const d = Math.hypot(p[k], p[k + 1], p[k + 2]);
        if (d < R) {
          for (let c = 0; c < 3; c++) {
            p[k + c] *= R / d;
            q[k + c] += (p[k + c] - q[k + c]) * 0.35; // friction
          }
        }
      }
    }
  }
  // cubic B-spline through the grid: smooth folds, 3x the points
  const M = (N - 1) * 3 + 1, out = new Float32Array(M * M * 3), uv = new Float32Array(M * M * 2);
  const w = (t) => [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t * t + 4) / 6, (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6, t ** 3 / 6];
  const at = (i, j, c) => { // extend past the edge in a straight line so the hem keeps its place
    const I = Math.min(N - 1, Math.max(0, i)), J = Math.min(N - 1, Math.max(0, j));
    let v = p[(J * N + I) * 3 + c];
    if (i !== I) v += v - p[(J * N + 2 * I - i) * 3 + c];
    if (j !== J) v += p[(J * N + I) * 3 + c] - p[((2 * J - j) * N + I) * 3 + c];
    return v;
  };
  for (let j = 0; j < M; j++)
    for (let i = 0; i < M; i++) {
      const a = Math.min(N - 2, Math.floor(i / 3)), b = Math.min(N - 2, Math.floor(j / 3)), wx = w(i / 3 - a), wy = w(j / 3 - b), k = j * M + i;
      for (let c = 0; c < 3; c++) {
        let s = 0;
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) s += wx[x] * wy[y] * at(a + x - 1, b + y - 1, c);
        out[k * 3 + c] = s;
      }
      uv[k * 2] = i / (M - 1);
      uv[k * 2 + 1] = 1 - j / (M - 1);
    }
  const index = [];
  for (let j = 0; j + 1 < M; j++) for (let i = 0; i + 1 < M; i++) { const a = j * M + i; index.push(a, a + M, a + 1, a + 1, a + M, a + M + 1); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  g.computeTangents();
  return (draped = g);
}

/** width: how wide the material area is in scene units, per axis, so a tile stays square on every shape. */
const SHAPES = {
  cloth: { make: () => drapeCloth().clone(), width: CLOTH, tiles: [1, 1], camera: [0.5, 1.2, 4.75], target: [0, -0.3, 0] },
  sphere: { make: () => new THREE.SphereGeometry(1, 768, 384), width: Math.PI, tiles: [2, 1], camera: [0, 0.55, 3.9], target: [0, 0, 0] },
  flat: { make: () => new THREE.PlaneGeometry(3, 3, 1400, 1400).rotateX(-Math.PI / 2).translate(0, -0.35, 0), width: 3, tiles: [1, 1], camera: [0, 1.7, 2.7], target: [0, -0.35, 0.05] },
};

/** What metal reflects: pale floor, dark ceiling, two softboxes. Metal has no colour of its own to show without this. */
function studio() {
  const room = new THREE.Scene();
  const dome = new THREE.SphereGeometry(20, 48, 32), at = dome.attributes.position, tone = [];
  for (let i = 0; i < at.count; i++) {
    const y = at.getY(i) / 20, t = Math.min(1, Math.max(0, (y + 0.32) / 0.42)), v = 0.78 + (0.2 - 0.78) * t * t * (3 - 2 * t);
    tone.push(v, v, v * 0.97);
  }
  dome.setAttribute('color', new THREE.Float32BufferAttribute(tone, 3));
  room.add(new THREE.Mesh(dome, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
  const box = (x, y, z, w, h, power) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(power, power, power), side: THREE.DoubleSide }));
    m.position.set(x, y, z).normalize().multiplyScalar(10);
    m.lookAt(0, 0, 0);
    room.add(m);
  };
  box(-0.85, 0.5, 0.05, 7, 5, 6);
  box(0.45, 0.72, -0.6, 10, 6, 6);
  box(0.9, 0.2, -0.45, 4, 8, 2.5);
  return room;
}

export function createMaterialScene(host) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;touch-action:none';
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#17181a');
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = pmrem.fromScene(new RoomEnvironment(), 0.03);
  let metalRoom = null; // made the first time a metal is shown
  const camera = new THREE.PerspectiveCamera(34, 1, 0.05, 50);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.minDistance = 1.15;
  controls.maxDistance = 9;
  const key = new THREE.DirectionalLight('#fff3e2', 2.5);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -2.6, right: 2.6, top: 2.6, bottom: -2.6, near: 0.5, far: 14 });
  key.shadow.normalBias = 0.02;
  key.shadow.radius = 5;
  const rim = new THREE.DirectionalLight('#dbe8ff', 1.6);
  scene.add(key, key.target, rim);

  const material = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide, roughness: 1, metalness: 1 });
  let mesh = null;
  const ball = new THREE.Mesh(new THREE.SphereGeometry(0.985, 64, 48), new THREE.MeshStandardMaterial({ color: '#202123', roughness: 0.9 }));
  scene.add(ball);

  const s = { shape: '', repeat: 2, light: 40, sheen: null, cloth: null, height: 1, displacement: 0, shading: { kind: 'standard' }, average: new THREE.Color(1, 1, 1) };
  let textures = [], dirty = true, frame = 0, loadId = 0;

  function apply() {
    const shape = SHAPES[s.shape];
    if (!shape) return;
    for (const t of textures) t.repeat.set(s.repeat * shape.tiles[0], s.repeat * shape.tiles[1]);
    // Real displacement on shapes with enough vertices. On cloth the bumps are far finer than the mesh, so the normal map carries them.
    const amount = s.displacement * (shape.width / s.repeat) * s.height;
    material.displacementScale = s.shape === 'cloth' ? 0 : amount;
    material.displacementBias = -material.displacementScale / 2;
    material.normalScale.setScalar(s.height);
    const x = s.shading, fabric = s.cloth ?? x.kind === 'fabric';
    // Cloth: weak surface reflection plus sheen, the soft edge glow from loose fibres. Everything else is standard metal/rough.
    const sheen = fabric ? s.sheen ?? x.sheen ?? 1 : 0;
    if (!!material.sheen !== !!sheen) material.needsUpdate = true;
    material.sheen = sheen;
    material.sheenRoughness = x.sheen_roughness ?? 0.5;
    material.sheenColor.copy(s.average).lerp(new THREE.Color(1, 1, 1), 1 - (x.sheen_tint ?? 0.5));
    material.specularIntensity = fabric ? x.specular ?? 0.3 : 1;
    const metal = x.kind === 'metal';
    if (metal) metalRoom ??= pmrem.fromScene(studio(), 0.01);
    scene.environment = (metal ? metalRoom : room).texture;
    scene.environmentIntensity = metal ? 1 : 0.38; // others: mostly the key light, so folds and bumps read
    scene.environmentRotation.y = metal ? ((40 - s.light) * Math.PI) / 180 : 0;
    key.intensity = metal ? 0.25 : 2.5;
    rim.intensity = metal ? 0.3 : 1.6;
    const a = (s.light * Math.PI) / 180;
    key.position.set(-Math.sin(a) * 5, 4.2, Math.cos(a) * 5);
    rim.position.set(Math.sin(a) * 4, 2.4, -Math.cos(a) * 5);
    dirty = true;
  }

  function setShape(name) {
    if (!SHAPES[name] || name === s.shape) return;
    const shape = SHAPES[name];
    if (mesh) { scene.remove(mesh); mesh.geometry.dispose(); }
    mesh = new THREE.Mesh(shape.make(), material);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    ball.visible = name === 'cloth';
    s.shape = name;
    camera.position.set(...shape.camera);
    controls.target.set(...shape.target);
    fit();
    apply();
  }

  const load = (url, srgb) =>
    new THREE.TextureLoader().loadAsync(url).then((t) => {
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = renderer.capabilities.getMaxAnisotropy();
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      return t;
    });

  /** maps: { color, normal, orm, height, opacity? } URLs. info: { displacement, shading }. Resolves false if a newer call overtook it. */
  async function setMaps(maps, info) {
    const mine = ++loadId;
    const next = await Promise.all([load(maps.color, true), load(maps.normal), load(maps.orm), load(maps.height), ...(maps.opacity ? [load(maps.opacity)] : [])]);
    if (mine !== loadId) { next.forEach((t) => t.dispose()); return false; }
    const first = !material.map;
    textures.forEach((t) => t.dispose());
    textures = next;
    [material.map, material.normalMap, material.aoMap, material.displacementMap] = next;
    material.roughnessMap = material.metalnessMap = next[2];
    // Holes (open weave): multisampled coverage, so threads stay smooth and draw order doesn't matter.
    if (first || !!material.alphaMap !== !!next[4]) material.needsUpdate = true;
    material.alphaMap = next[4] ?? null;
    material.alphaToCoverage = !!next[4];
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(next[0].image, 0, 0, 1, 1);
    const d = g.getImageData(0, 0, 1, 1).data;
    s.average.setRGB(d[0] / 255, d[1] / 255, d[2] / 255, THREE.SRGBColorSpace);
    // Displacement can't be sharper than the mesh, or steps (tile edges) look frayed; the normal map keeps the crisp detail.
    const small = document.createElement('canvas');
    small.width = small.height = Math.min(512, next[3].image.width);
    const q = small.getContext('2d');
    q.imageSmoothingQuality = 'high';
    q.drawImage(next[3].image, 0, 0, small.width, small.height);
    const soft = new THREE.CanvasTexture(small);
    soft.wrapS = soft.wrapT = THREE.RepeatWrapping;
    next[3].dispose();
    next[3] = material.displacementMap = soft;
    s.displacement = info.displacement;
    s.shading = info.shading || { kind: 'standard' };
    apply();
    return true;
  }

  function fit() {
    const w = host.clientWidth || 1, h = host.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.fov = w < h ? Math.min(75, (2 * Math.atan(Math.tan((17 * Math.PI) / 180) * (h / w)) * 180) / Math.PI) : 34; // keep the whole shape in on tall screens
    camera.updateProjectionMatrix();
    dirty = true;
  }
  const watch = new ResizeObserver(fit);
  watch.observe(host);
  controls.addEventListener('change', () => (dirty = true));
  function tick() {
    frame = requestAnimationFrame(tick);
    controls.update();
    if (!dirty) return; // idle costs nothing
    dirty = false;
    renderer.render(scene, camera);
  }
  tick();

  return {
    setMaps,
    setShape,
    /** repeat (tiles across), light (degrees), sheen (0..1.5 or null = the material's own), cloth (force cloth shading on/off, null = the material's own), height (0..2) */
    set(patch) { Object.assign(s, patch); apply(); },
    get state() { return { ...s, sheenNow: material.sheen }; },
    dispose() {
      cancelAnimationFrame(frame);
      watch.disconnect();
      controls.dispose();
      loadId++;
      textures.forEach((t) => t.dispose());
      mesh?.geometry.dispose();
      ball.geometry.dispose();
      ball.material.dispose();
      material.dispose();
      room.dispose();
      metalRoom?.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
