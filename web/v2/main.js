// Okemo 3D map, v2: a stylized low-poly "game board" mountain in three.js.
// Data comes from prep/prep_v2.py (web/data/v2/). Static for now: lifts and trails are built so
// chairs and little skiers can be animated along them later (see `world.lifts` / `scene.trails`).
import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createTrailLabels } from './trail-labels.js';
import { createVillage, villageLabels } from './village.js';
import { PROP_SCALE } from './scale.js';
import { createSignposts } from './signposts.js';
import { createPeople } from './people.js';
import { QUALITY, adaptiveDpr } from './quality.js';

const $ = (id) => document.getElementById(id);
const status = (msg) => { $('status').textContent = msg || ''; };
const DATA = 'data/v2/';

// ---------------------------------------------------------------------------------------
// Load data
// ---------------------------------------------------------------------------------------
const texLoader = new THREE.TextureLoader();
const [sceneData, heightsBuf, insideBuf, treesBuf, surfaceTex, floorTex, sdfA, sdfB, sdfC, sdfD] = await Promise.all([
  fetch(DATA + 'scene.json').then((r) => r.json()),
  fetch(DATA + 'heights.bin').then((r) => r.arrayBuffer()),
  fetch(DATA + 'inside.bin').then((r) => r.arrayBuffer()),
  fetch(DATA + 'trees.bin').then((r) => r.arrayBuffer()),
  texLoader.loadAsync(DATA + 'surface.png'),
  texLoader.loadAsync(DATA + 'floor.png'),
  texLoader.loadAsync(DATA + 'sdf_a.png'),
  texLoader.loadAsync(DATA + 'sdf_b.png'),
  texLoader.loadAsync(DATA + 'sdf_c.png'),
  texLoader.loadAsync(DATA + 'sdf_d.png'), // second shades of green and blue
]).catch((err) => {
  status('Could not load data/v2. Run prep/prep_v2.py first, and serve the web folder with a local server.');
  throw err;
});

const G = sceneData.grid;              // nx, ny, cell, x0, z0 (local metres; z grows to the south)
const H = new Float32Array(heightsBuf); // row-major, row 0 = north
const INSIDE = new Uint8Array(insideBuf);
const TREES = new Float32Array(treesBuf);
const MIN_H = sceneData.min_h;
const SKIRT = 70;                       // depth of the earthy sides under the board's edge (m)

let exag = Number($('exag').value);

// Height of the low-poly surface (metres above MIN_H, not exaggerated) at local x, z.
// Uses the same triangles as the mesh, so things sit exactly on the facets.
function surfaceH(x, z) {
  const fi = (x - G.x0) / G.cell, fj = (z - G.z0) / G.cell;
  const i = Math.min(Math.max(Math.floor(fi), 0), G.nx - 2);
  const j = Math.min(Math.max(Math.floor(fj), 0), G.ny - 2);
  const fx = Math.min(Math.max(fi - i, 0), 1), fz = Math.min(Math.max(fj - j, 0), 1);
  const a = H[j * G.nx + i], b = H[j * G.nx + i + 1], c = H[(j + 1) * G.nx + i], d = H[(j + 1) * G.nx + i + 1];
  let h;
  if ((i + j) % 2 === 0) { // diagonal a-d
    h = fz > fx ? a + fx * (d - c) + fz * (c - a) : a + fx * (b - a) + fz * (d - b);
  } else {                 // diagonal b-c
    h = fx + fz < 1 ? a + fx * (b - a) + fz * (c - a) : d + (1 - fx) * (c - d) + (1 - fz) * (b - d);
  }
  return h - MIN_H;
}
const groundY = (x, z) => surfaceH(x, z) * exag;
const isInside = (x, z) => {
  const i = Math.round((x - G.x0) / G.cell), j = Math.round((z - G.z0) / G.cell);
  return i >= 0 && j >= 0 && i < G.nx && j < G.ny && INSIDE[j * G.nx + i] === 1;
};
// True where the board's surface actually exists: the triangle under (x, z) is part of the mesh
// (a triangle is drawn only when all three corners are inside the crop).
function onBoard(x, z) {
  const fi = (x - G.x0) / G.cell, fj = (z - G.z0) / G.cell;
  const i = Math.floor(fi), j = Math.floor(fj);
  if (i < 0 || j < 0 || i >= G.nx - 1 || j >= G.ny - 1) return false;
  const fx = fi - i, fz = fj - j;
  const a = j * G.nx + i, b = a + 1, c = a + G.nx, d = c + 1;
  const tri = (i + j) % 2 === 0 ? (fz > fx ? [a, c, d] : [a, d, b]) : (fx + fz < 1 ? [a, c, b] : [b, c, d]);
  return INSIDE[tri[0]] === 1 && INSIDE[tri[1]] === 1 && INSIDE[tri[2]] === 1;
}
// ...and stays on the board within radius r (checks the centre and four points around it).
const onBoardWithin = (x, z, r) => onBoard(x, z) && onBoard(x + r, z) && onBoard(x - r, z) && onBoard(x, z + r) && onBoard(x, z - r);

// ---------------------------------------------------------------------------------------
// Renderer, scene, camera, lights
// ---------------------------------------------------------------------------------------
const canvas = $('scene');
// Phones skip preserveDrawingBuffer (it costs a full-screen copy per frame on tiled GPUs).
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: !QUALITY.low,
  powerPreference: 'high-performance' });
let dprNow = Math.min(window.devicePixelRatio, QUALITY.maxDpr);
renderer.setPixelRatio(dprNow);
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
// On phones the shadow map is drawn only when the board changes (the sun is fixed); see layoutAll.
renderer.shadowMap.autoUpdate = !QUALITY.staticShadows;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const HORIZON = new THREE.Color('#e4eff7');
scene.fog = new THREE.Fog(HORIZON, 12000, 30000);

const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 10, 40000);

scene.add(new THREE.HemisphereLight('#dff0ff', '#7d8c74', 1.25));
const sun = new THREE.DirectionalLight('#fff4e0', 2.4);
sun.position.set(-2600, 3200, 1800); // low afternoon sun from the south-west-ish, long shadows
sun.castShadow = true;
sun.shadow.mapSize.set(QUALITY.shadowSize, QUALITY.shadowSize);
Object.assign(sun.shadow.camera, { left: -3400, right: 3400, top: 3400, bottom: -3400, near: 100, far: 9000 });
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 3;
scene.add(sun, sun.target);

// ---------------------------------------------------------------------------------------
// Terrain board: flat-shaded low-poly surface + earthy sides + a snowy "table"
// ---------------------------------------------------------------------------------------
const maxAniso = renderer.capabilities.getMaxAnisotropy();
for (const t of [surfaceTex, floorTex]) { t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = maxAniso; }
// Distance fields are data, not colours: no colour conversion, no mipmaps (only used up close).
for (const t of [sdfA, sdfB, sdfC, sdfD]) {
  t.colorSpace = THREE.NoColorSpace;
  t.generateMipmaps = false;
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
}

const nV = G.nx * G.ny;
const terrainGeo = new THREE.BufferGeometry();
const tPos = new Float32Array(nV * 3);
const tUv = new Float32Array(nV * 2);
for (let j = 0; j < G.ny; j++) {
  for (let i = 0; i < G.nx; i++) {
    const k = j * G.nx + i;
    tPos[k * 3] = G.x0 + i * G.cell;
    tPos[k * 3 + 2] = G.z0 + j * G.cell;
    tUv[k * 2] = i / (G.nx - 1);
    tUv[k * 2 + 1] = 1 - j / (G.ny - 1);
  }
}
const tris = [];
for (let j = 0; j < G.ny - 1; j++) {
  for (let i = 0; i < G.nx - 1; i++) {
    const a = j * G.nx + i, b = a + 1, c = a + G.nx, d = c + 1;
    const cand = (i + j) % 2 === 0 ? [[a, c, d], [a, d, b]] : [[a, c, b], [b, c, d]];
    for (const t of cand) if (INSIDE[t[0]] && INSIDE[t[1]] && INSIDE[t[2]]) tris.push(...t);
  }
}
terrainGeo.setAttribute('position', new THREE.BufferAttribute(tPos, 3));
terrainGeo.setAttribute('uv', new THREE.BufferAttribute(tUv, 2));
terrainGeo.setIndex(tris);
// Ground material. From afar it shows the painted surface.png (mipmapped, so no shimmer).
// Up close, where one screen pixel is smaller than a texel, the shader redraws snow, edges,
// stripes and lift clearings from distance fields, so they stay razor sharp at any zoom.
const SDF = sceneData.sdf;
const terrainMat = new THREE.MeshLambertMaterial({ map: surfaceTex, flatShading: true });
const roadMap = { value: null }; // village roads painted into the ground (village.js), set once it exists
terrainMat.onBeforeCompile = (sh) => {
  Object.assign(sh.uniforms, {
    floorMap: { value: floorTex }, sdfA: { value: sdfA }, sdfB: { value: sdfB }, sdfC: { value: sdfC }, sdfD: { value: sdfD },
    sdfSize: { value: new THREE.Vector2(sdfA.image.width, sdfA.image.height) },
    uRange: { value: SDF.range_m }, uStripe: { value: SDF.stripe_width_m },
    uDiamond: { value: (SDF.diamond_m || [4.2, 3.0])[1] },
    cSnow: { value: new THREE.Color('#fafcff') }, cEdge: { value: new THREE.Color('#e2ebf5') },
    cLift: { value: new THREE.Color('#e8eef0') }, cGreen: { value: new THREE.Color('#2ea043') },
    cBlue: { value: new THREE.Color('#2062d6') }, cBlack: { value: new THREE.Color('#19191c') },
    cUnknown: { value: new THREE.Color('#828282') },
    cGreen2: { value: new THREE.Color(SDF.colors?.green2 || '#80c426') },
    cBlue2: { value: new THREE.Color(SDF.colors?.blue2 || '#40a0ec') },
    roadMap, cRoad: { value: new THREE.Color('#8f979f') }, cBank: { value: new THREE.Color('#f3f7fa') },
    cDash: { value: new THREE.Color('#e9c46a') },
  });
  sh.fragmentShader = sh.fragmentShader.replace('#include <common>', `#include <common>
    uniform sampler2D floorMap, sdfA, sdfB, sdfC, sdfD, roadMap;
    uniform vec3 cRoad, cBank, cDash;
    // road channels are anti-aliased coverage ramps: sharpen them at 0.5, about one pixel wide
    float ramp(float v) { float w = max(fwidth(v), 0.02) * 0.75; return smoothstep(0.5 - w, 0.5 + w, v); }
    uniform vec2 sdfSize;
    uniform float uRange, uStripe, uDiamond;
    uniform vec3 cSnow, cEdge, cLift, cGreen, cBlue, cBlack, cUnknown, cGreen2, cBlue2;
    // 1 inside (d < hw), 0 outside, anti-aliased over about one screen pixel.
    float cover(float d, float hw) { float aa = max(fwidth(d), 1e-4) * 0.75; return 1.0 - smoothstep(hw - aa, hw + aa, d); }
  `).replace('#include <map_fragment>', `#include <map_fragment>
    {
      vec2 tex = vMapUv * sdfSize;
      float tpp = max(length(dFdx(tex)), length(dFdy(tex)));   // distance-field texels per pixel
      float near = 1.0 - smoothstep(0.7, 1.4, tpp);
      {
        vec3 sa = (texture2D(sdfA, vMapUv).rgb * 255.0 - 128.0) * (uRange / 127.0); // snow, glade, lift
        vec3 sb = texture2D(sdfB, vMapUv).rgb * (2.0 * uRange);                      // green, blue, black
        vec3 sc = texture2D(sdfC, vMapUv).rgb * (2.0 * uRange);                      // double black, unknown, diamonds
        vec3 sd = texture2D(sdfD, vMapUv).rgb * (2.0 * uRange);                      // green 2, blue 2
        vec3 col = texture2D(floorMap, vMapUv).rgb;
        col = mix(col, cLift, 0.9 * cover(sa.z, 0.0));
        col = mix(col, cEdge, cover(sa.x, 2.5));
        col = mix(col, cSnow, 0.85 * cover(sa.y, 0.0));
        col = mix(col, cSnow, cover(sa.x, 0.0));
        float hw = 0.5 * uStripe;
        col = mix(col, cUnknown, cover(sc.y, hw));
        col = mix(col, cGreen, cover(sb.x, hw));
        col = mix(col, cGreen2, cover(sd.x, hw));
        col = mix(col, cBlue, cover(sb.y, hw));
        col = mix(col, cBlue2, cover(sd.y, hw));
        col = mix(col, cBlack, cover(sb.z, hw));
        col = mix(col, cBlack, cover(abs(sc.x - 0.8 * uStripe), 0.4 * uStripe));
        col = mix(col, cBlack, cover(sc.z, uDiamond));                                // expert glades
        diffuseColor.rgb = mix(diffuseColor.rgb, col, near);
      }
      {
        vec3 rd = texture2D(roadMap, vMapUv).rgb;
        diffuseColor.rgb = mix(diffuseColor.rgb, cBank, ramp(rd.r));
        diffuseColor.rgb = mix(diffuseColor.rgb, cRoad, ramp(rd.g));
        diffuseColor.rgb = mix(diffuseColor.rgb, cDash, ramp(rd.b) * ramp(rd.g));
      }
    }
  `);
};
const terrain = new THREE.Mesh(terrainGeo, terrainMat);
terrain.receiveShadow = true;
scene.add(terrain);

// Board sides: one wall quad under every outside edge of the surface.
const edgeCount = new Map();
for (let t = 0; t < tris.length; t += 3) {
  for (const [p, q] of [[tris[t], tris[t + 1]], [tris[t + 1], tris[t + 2]], [tris[t + 2], tris[t]]]) {
    const key = p < q ? p * nV + q : q * nV + p;
    const e = edgeCount.get(key);
    edgeCount.set(key, e ? { n: e.n + 1, p, q } : { n: 1, p, q });
  }
}
const boundary = [...edgeCount.values()].filter((e) => e.n === 1);
const wallGeo = new THREE.BufferGeometry();
const wPos = new Float32Array(boundary.length * 12 * 3);
const wCol = new Float32Array(boundary.length * 12 * 3);
wallGeo.setAttribute('position', new THREE.BufferAttribute(wPos, 3));
wallGeo.setAttribute('color', new THREE.BufferAttribute(wCol, 3));
const walls = new THREE.Mesh(wallGeo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide }));
walls.castShadow = true;
scene.add(walls);

// Underside: a copy of the surface hung SKIRT metres lower, so the board is a solid slab.
const underGeo = new THREE.BufferGeometry();
const uPos = new Float32Array(nV * 3);
const uUv = new Float32Array(nV * 2);
{
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const k of tris) {
    minX = Math.min(minX, tPos[k * 3]); maxX = Math.max(maxX, tPos[k * 3]);
    minZ = Math.min(minZ, tPos[k * 3 + 2]); maxZ = Math.max(maxZ, tPos[k * 3 + 2]);
  }
  for (let k = 0; k < nV; k++) {
    uPos[k * 3] = tPos[k * 3]; uPos[k * 3 + 2] = tPos[k * 3 + 2];
    uUv[k * 2] = (tPos[k * 3] - minX) / (maxX - minX);
    uUv[k * 2 + 1] = (tPos[k * 3 + 2] - minZ) / (maxZ - minZ); // seen from below, so mirrored
  }
}
const underIdx = [];
for (let t = 0; t < tris.length; t += 3) underIdx.push(tris[t], tris[t + 2], tris[t + 1]); // flipped to face down
underGeo.setAttribute('position', new THREE.BufferAttribute(uPos, 3));
underGeo.setAttribute('uv', new THREE.BufferAttribute(uUv, 2));
underGeo.setIndex(underIdx);

const under = new THREE.Mesh(underGeo, new THREE.MeshLambertMaterial({ color: '#5a4230', flatShading: true }));
scene.add(under);
// Soft light from below so the underside isn't pitch black.
const fill = new THREE.DirectionalLight('#fff1dd', 1.1);
fill.position.set(1500, -3000, 2000);
scene.add(fill);

const C_LIP = new THREE.Color('#eef3f5'), C_TOP = new THREE.Color('#9a7754'), C_BOT = new THREE.Color('#5a4230');
function layoutTerrain() {
  for (let k = 0; k < nV; k++) tPos[k * 3 + 1] = (H[k] - MIN_H) * exag;
  terrainGeo.attributes.position.needsUpdate = true;
  terrainGeo.computeVertexNormals();
  terrainGeo.computeBoundingSphere();
  // A floating-island slab: the sides hang a fixed depth under the edge, with a thin snowy lip.
  let o = 0;
  const put = (x, y, z, col) => { wPos.set([x, y, z], o * 3); wCol.set([col.r, col.g, col.b], o * 3); o++; };
  const d = SKIRT * Math.sqrt(exag);
  for (const { p, q } of boundary) {
    const px = tPos[p * 3], py = tPos[p * 3 + 1], pz = tPos[p * 3 + 2];
    const qx = tPos[q * 3], qy = tPos[q * 3 + 1], qz = tPos[q * 3 + 2];
    // lip (top 4 m), then earth
    put(px, py, pz, C_LIP); put(px, py - 4, pz, C_LIP); put(qx, qy, qz, C_LIP);
    put(qx, qy, qz, C_LIP); put(px, py - 4, pz, C_LIP); put(qx, qy - 4, qz, C_LIP);
    put(px, py - 4, pz, C_TOP); put(px, py - d, pz, C_BOT); put(qx, qy - 4, qz, C_TOP);
    put(qx, qy - 4, qz, C_TOP); put(px, py - d, pz, C_BOT); put(qx, qy - d, qz, C_BOT);
  }
  for (let k = 0; k < nV; k++) uPos[k * 3 + 1] = tPos[k * 3 + 1] - d;
  underGeo.attributes.position.needsUpdate = true;
  underGeo.computeVertexNormals();
  underGeo.computeBoundingSphere();
  wallGeo.attributes.position.needsUpdate = true;
  wallGeo.attributes.color.needsUpdate = true;
  wallGeo.computeVertexNormals();
  wallGeo.computeBoundingSphere();
}

// ---------------------------------------------------------------------------------------
// Low-poly pines (one instanced mesh, ~50k trees)
// ---------------------------------------------------------------------------------------
function colored(geo, hex) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set([c.r, c.g, c.b], i * 3);
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo.toNonIndexed ? geo.toNonIndexed() : geo;
}
function pineGeometry() {
  // GUESS: about 22 m tall, a bit bigger than real spruce so the forest reads at board scale.
  const parts = [
    colored(new THREE.CylinderGeometry(0.9, 1.3, 5, 5).translate(0, 2.5, 0), '#6b4a32'),
    colored(new THREE.ConeGeometry(6.2, 9, 7).translate(0, 7.5, 0), '#1f5a3e'),
    colored(new THREE.ConeGeometry(4.9, 7.5, 7).translate(0, 12.5, 0), '#24684a'),
    colored(new THREE.ConeGeometry(3.4, 6.5, 7).translate(0, 17.2, 0), '#2d7a55'),
    colored(new THREE.ConeGeometry(1.3, 2.2, 7).translate(0, 20.3, 0), '#f2f7f7'), // snowy tip
  ].map((g) => { g.deleteAttribute('uv'); g.deleteAttribute('normal'); return g; });
  const geo = mergeGeometries(parts);
  geo.computeVertexNormals();
  return geo;
}
function pineGeometryLow() {
  // The far-away pine: same silhouette and snowy tip, ~1/4 of the triangles (no trunk, open cones).
  const parts = [
    colored(new THREE.ConeGeometry(6.2, 13, 6, 1, true).translate(0, 9.5, 0), '#1f5a3e'),
    colored(new THREE.ConeGeometry(4.2, 8, 6, 1, true).translate(0, 15.5, 0), '#2d7a55'),
    colored(new THREE.ConeGeometry(1.3, 2.2, 6, 1, true).translate(0, 20.3, 0), '#f2f7f7'),
  ].map((g) => { g.deleteAttribute('uv'); g.deleteAttribute('normal'); return g; });
  const geo = mergeGeometries(parts);
  geo.computeVertexNormals();
  return geo;
}
// Pines are split into a grid of patches so patches off screen are skipped (one mesh would always
// draw all ~50k). Each patch has a detailed and a simple mesh sharing the same instance data;
// on phones, patches far from the camera draw the simple one.
const nTrees = TREES.length / 5;
const TREE_PATCH = 520; // metres
const trees = new THREE.Group();
const treePatches = [];
{
  const hiGeo = pineGeometry(), loGeo = QUALITY.low ? pineGeometryLow() : null;
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const byPatch = new Map();
  for (let k = 0; k < nTrees; k++) {
    const key = `${Math.floor(TREES[k * 5] / TREE_PATCH)},${Math.floor(TREES[k * 5 + 1] / TREE_PATCH)}`;
    if (!byPatch.has(key)) byPatch.set(key, []);
    byPatch.get(key).push(k);
  }
  const tint = new THREE.Color(), dark = new THREE.Color('#c9d8cc'), light = new THREE.Color('#ffffff');
  for (const idx of byPatch.values()) {
    const hi = new THREE.InstancedMesh(hiGeo, mat, idx.length);
    for (let i = 0; i < idx.length; i++) hi.setColorAt(i, tint.copy(dark).lerp(light, TREES[idx[i] * 5 + 4]));
    hi.castShadow = true;
    hi.receiveShadow = true;
    trees.add(hi);
    let lo = null;
    if (loGeo) {
      lo = new THREE.InstancedMesh(loGeo, mat, idx.length);
      lo.instanceMatrix = hi.instanceMatrix; // same trees, same colours
      lo.instanceColor = hi.instanceColor;
      lo.castShadow = true;
      lo.receiveShadow = true;
      lo.visible = false;
      trees.add(lo);
    }
    treePatches.push({ idx, hi, lo, center: new THREE.Vector3() });
  }
}
scene.add(trees);

let treeBlocked = null; // set once the village exists: no pines through roofs (village.js grows footprints)
function layoutTrees() {
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  for (const patch of treePatches) {
    const { idx, hi, lo } = patch;
    for (let i = 0; i < idx.length; i++) {
      const k = idx[i];
      const x = TREES[k * 5], z = TREES[k * 5 + 1];
      // no pines through roofs, and none hanging over the board's edge (crown ~6 m)
      const sc = (treeBlocked && treeBlocked(x, z)) || !onBoardWithin(x, z, 5) ? 0 : TREES[k * 5 + 2];
      p.set(x, groundY(x, z) - 0.8, z);
      q.setFromAxisAngle(up, TREES[k * 5 + 3]);
      s.set(sc, sc * (0.9 + 0.2 * TREES[k * 5 + 4]), sc);
      hi.setMatrixAt(i, m.compose(p, q, s));
    }
    hi.instanceMatrix.needsUpdate = true;
    hi.computeBoundingSphere();
    if (lo) lo.boundingSphere = hi.boundingSphere;
    patch.center.copy(hi.boundingSphere.center);
    patch.radius = hi.boundingSphere.radius;
  }
}
// Phones: near patches get the detailed pine, far ones the simple pine. While the shadow map is
// being redrawn, every patch uses the detailed pine so the (static) shadows match.
function lodTrees() {
  if (!QUALITY.low) return;
  const all = renderer.shadowMap.needsUpdate;
  for (const { hi, lo, center, radius } of treePatches) {
    const near = all || camera.position.distanceTo(center) - radius < QUALITY.treeLodDist;
    hi.visible = near; lo.visible = !near;
  }
}

// ---------------------------------------------------------------------------------------
// Lifts: terminals, towers and cables. Static for now; `world.lifts[i].cable` holds the
// cable polyline (world coords) so chairs can ride it later.
// ---------------------------------------------------------------------------------------
const liftGroup = new THREE.Group();
scene.add(liftGroup);
const MAT = {
  steel: new THREE.MeshLambertMaterial({ color: '#59636e', flatShading: true }),
  cable: new THREE.MeshBasicMaterial({ color: '#2b2f36' }),
  wall: new THREE.MeshLambertMaterial({ color: '#d9c7a5', flatShading: true }),
  roof: new THREE.MeshLambertMaterial({ color: '#b8352b', flatShading: true }),
  belt: new THREE.MeshLambertMaterial({ color: '#3d4652', flatShading: true }),
};
const world = { lifts: [] };

function beam(a, b, w, h = w) {
  const len = a.distanceTo(b);
  const g = new THREE.BoxGeometry(w, h, len);
  const m = new THREE.Matrix4().lookAt(a, b, new THREE.Vector3(0, 1, 0));
  m.setPosition(a.clone().add(b).multiplyScalar(0.5));
  return g.applyMatrix4(m);
}
function hut(pos, dir, size, roofColor) {
  const [w, h, d] = size;
  const yaw = Math.atan2(dir.x, dir.z);
  const body = new THREE.BoxGeometry(w, h, d).translate(0, h / 2, 0);
  const roof = new THREE.ConeGeometry(Math.max(w, d) / 2 * Math.SQRT2 * 1.08, h * 0.6, 4).rotateY(Math.PI / 4)
    .scale(w / Math.max(w, d), 1, d / Math.max(w, d)).translate(0, h + h * 0.3, 0);
  const g = new THREE.Group();
  const mb = new THREE.Mesh(body, MAT.wall), mr = new THREE.Mesh(roof, roofColor || MAT.roof);
  for (const mm of [mb, mr]) { mm.castShadow = true; mm.receiveShadow = true; g.add(mm); }
  g.position.copy(pos);
  g.rotation.y = yaw;
  return g;
}

// Lift parts are PROP_SCALE x life, like the buildings and skiers. GUESS: real chair towers are
// ~9-12 m; at 2x the cable clears the 2x chairs' feet comfortably.
const PS = PROP_SCALE;
const CABLE_GAP = 3.4;                  // half the distance between the up and down cables (m)
const TOWER_H = { chair_lift: 9 * PS, 't-bar': 5.5 * PS };
const STATION_H = 6 * PS;               // cable height at the bull wheels (2x chairs clear the snow)
const SAG = 0.012;                      // cable sag, as a share of the span between towers
MAT.housing = new THREE.MeshLambertMaterial({ color: '#2c3e50', flatShading: true });
MAT.snow = new THREE.MeshLambertMaterial({ color: '#f7fafc', flatShading: true });
MAT.concrete = new THREE.MeshLambertMaterial({ color: '#a3a39b', flatShading: true });
MAT.cover = new THREE.MeshLambertMaterial({ color: '#9ecbe8', transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false });

function layoutLifts() {
  liftGroup.traverse((o) => o.geometry?.dispose()); // materials are shared and kept
  liftGroup.clear();
  world.lifts = [];
  const steel = [], cables = [], belts = [], housings = [], snow = [], concrete = [], covers = [];
  const UPV = new THREE.Vector3(0, 1, 0);
  for (const L of sceneData.lifts) {
    const pts = L.path.map(([x, z]) => new THREE.Vector3(x, groundY(x, z), z));
    if (pts.length < 2) continue;
    const bottom = pts[0], top = pts[pts.length - 1];
    const dir = top.clone().sub(bottom).setY(0).normalize();
    const side = new THREE.Vector3(dir.z, 0, -dir.x);
    if (L.type === 'magic_carpet') {
      // the belt, and the clear tunnel that covers Okemo's carpets
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i].clone().setY(pts[i].y + 0.6), b = pts[i + 1].clone().setY(pts[i + 1].y + 0.6);
        belts.push(beam(a, b, 1.3 * PS, 1));
        const len = a.distanceTo(b);
        const g = new THREE.CylinderGeometry(1.25 * PS, 1.25 * PS, len + 0.3, 10, 1, true, -Math.PI / 2, Math.PI)
          .rotateX(-Math.PI / 2); // axis along z, open side down
        const m = new THREE.Matrix4().lookAt(a, b, UPV);
        m.setPosition(a.clone().add(b).multiplyScalar(0.5));
        covers.push(g.applyMatrix4(m));
      }
      world.lifts.push({ ...L, cable: pts });
      continue;
    }
    // Towers every ~80 m along the line (GUESS: real spacing varies), bull wheels at both ends.
    const total = pts.reduce((sum, p, i) => (i ? sum + p.distanceTo(pts[i - 1]) : 0), 0);
    const flatLen = Math.hypot(top.x - bottom.x, top.z - bottom.z);
    const nSpan = Math.max(2, Math.round(flatLen / 80));
    const towerH = TOWER_H[L.type] || TOWER_H.chair_lift;
    const tbar = L.type === 't-bar';
    // wide chairs need the up and down cables further apart (a 2x six-pack is ~8 m wide)
    const gap = Math.max(CABLE_GAP, (L.seats || 0) * 0.68 * PS / 2 + 1.5);
    const tops = [];
    for (let si = 0; si <= nSpan; si++) {
      const t = si / nSpan;
      const x = bottom.x + (top.x - bottom.x) * t, z = bottom.z + (top.z - bottom.z) * t;
      const g = groundY(x, z);
      const isEnd = si === 0 || si === nSpan;
      const hgt = isEnd ? STATION_H : towerH;
      tops.push(new THREE.Vector3(x, g + hgt, z));
      if (isEnd) continue;
      // footing, a tapered pole, the crossarm and a sheave train under each cable
      concrete.push(new THREE.BoxGeometry(1.7 * PS, 1.2 * PS, 1.7 * PS).translate(x, g, z));
      const pole = new THREE.CylinderGeometry(0.32 * PS, 0.5 * PS, hgt + 1, 8).translate(x, g + hgt / 2, z);
      steel.push(pole);
      const armHalf = gap + 0.8;
      const arm0 = new THREE.Vector3(x, g + hgt + 0.3, z).addScaledVector(side, -armHalf);
      const arm1 = new THREE.Vector3(x, g + hgt + 0.3, z).addScaledVector(side, armHalf);
      steel.push(beam(arm0, arm1, 0.45 * PS, 0.6 * PS));
      for (const off of [-gap, gap]) {
        const c = new THREE.Vector3(x, g + hgt - 0.25 * PS, z).addScaledVector(side, off);
        housings.push(beam(c.clone().addScaledVector(dir, -1.4 * PS), c.clone().addScaledVector(dir, 1.4 * PS), 0.35 * PS, 0.45 * PS));
      }
      // a little maintenance ladder up the pole's downhill face
      const lad = new THREE.Vector3(x, g, z).addScaledVector(dir, -0.55 * PS);
      steel.push(beam(lad, lad.clone().setY(g + hgt - 0.5), 0.12 * PS, 0.12 * PS));
    }
    // Cables sag a little between towers. `cable.up/down` keep one point per tower plus the sag
    // points in between, bottom to top.
    const cable = { up: [], down: [] };
    for (const [key, off] of [['up', -gap], ['down', gap]]) {
      const line = cable[key];
      for (let si = 0; si < tops.length; si++) {
        const p = tops[si].clone().addScaledVector(side, off).setY(tops[si].y - 0.6);
        if (si) {
          const prev = line[line.length - 1];
          const span = Math.hypot(p.x - prev.x, p.z - prev.z);
          for (let k = 1; k < 6; k++) {
            const u = k / 6;
            const q = prev.clone().lerp(p, u);
            q.y -= 4 * SAG * span * u * (1 - u);
            line.push(q);
          }
        }
        line.push(p);
      }
      for (let i = 1; i < line.length; i++) cables.push(beam(line[i - 1], line[i], 0.22 * PS));
    }
    // Bull wheels: a flat wheel in a dark housing at each end, with the cable looping round it.
    for (const [end, d] of [[tops[0], -1], [tops[tops.length - 1], 1]]) {
      const c = end.clone().setY(end.y - 0.6);
      const r = gap;
      for (let k = 0; k < 10; k++) {
        const a0 = (k / 10) * Math.PI, a1 = ((k + 1) / 10) * Math.PI;
        const p0 = c.clone().addScaledVector(side, -r * Math.cos(a0)).addScaledVector(dir, d * r * Math.sin(a0));
        const p1 = c.clone().addScaledVector(side, -r * Math.cos(a1)).addScaledVector(dir, d * r * Math.sin(a1));
        cables.push(beam(p0, p1, 0.22 * PS));
      }
      const g = groundY(c.x, c.z);
      // the hood: a round end over the wheel plus a straight section towards the line, like a
      // detachable lift terminal, on a solid column
      const hh = 1.6 * PS, R = r + 1.6, run = 7 * PS;
      const yaw = Math.atan2(dir.x, dir.z);
      housings.push(new THREE.CylinderGeometry(R, R, hh, 20).translate(c.x, c.y + 0.9 * PS, c.z));
      const mid = c.clone().addScaledVector(dir, -d * run / 2);
      housings.push(new THREE.BoxGeometry(2 * R, hh, run).rotateY(yaw).translate(mid.x, c.y + 0.9 * PS, mid.z));
      snow.push(new THREE.CylinderGeometry(R - 0.1, R + 0.1, 0.4, 20).translate(c.x, c.y + 1.7 * PS + 0.2, c.z));
      snow.push(new THREE.BoxGeometry(2 * R - 0.2, 0.4, run).rotateY(yaw).translate(mid.x, c.y + 1.7 * PS + 0.2, mid.z));
      const colAt = c.clone().addScaledVector(dir, -d * run * 0.45);
      const cg = groundY(colAt.x, colAt.z);
      concrete.push(new THREE.BoxGeometry(2.2 * PS, c.y - cg + 1, 2.6 * PS).rotateY(yaw)
        .translate(colAt.x, (c.y + cg) / 2, colAt.z));
      concrete.push(new THREE.BoxGeometry(2 * r + 4, 0.8, 2 * r + 4).translate(c.x, g + 0.1, c.z));
    }
    // Operator huts beside the stations (offset to the side so they don't sit on the line).
    const big = L.type === 'chair_lift' && /express|six|quad|summit/i.test(L.name || '');
    const hs = PS / 1.5; // huts were drawn 1.5x life before PROP_SCALE
    const hutAt = (p, size) => {
      const q = p.clone().addScaledVector(side, -(gap + size[0] * hs / 2 + 3));
      q.y = groundY(q.x, q.z);
      return hut(q, dir, size.map((v) => v * hs * 0.6));
    };
    liftGroup.add(hutAt(bottom, big ? [26, 11, 18] : [18, 9, 14]));
    liftGroup.add(hutAt(top, big ? [22, 10, 16] : [15, 8, 12]));
    world.lifts.push({ ...L, cable, towers: tops, length: total });
  }
  const add = (geos, mat, shadow = true) => {
    if (!geos.length) return;
    const mesh = new THREE.Mesh(mergeGeometries(geos.map((g) => (g.index ? g.toNonIndexed() : g))
      .map((g) => { g.deleteAttribute('uv'); return g; })), mat);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    liftGroup.add(mesh);
  };
  add(steel, MAT.steel);
  add(cables, MAT.cable, false);
  add(belts, MAT.belt);
  add(housings, MAT.housing);
  add(snow, MAT.snow);
  add(concrete, MAT.concrete);
  add(covers, MAT.cover, false);
}

// ---------------------------------------------------------------------------------------
// Floating labels (HTML), decluttered every frame
// ---------------------------------------------------------------------------------------
const ICON = { green: 'green', blue: 'blue', black: 'black', double_black: 'dblack', unknown: 'unknown' };
const iconHtml = (kind) => (kind === 'dblack' ? '<i class="ic dblack"><b></b><b></b></i>' : `<i class="ic ${kind}"></i>`);
const labels = [];
for (const l of sceneData.labels) {
  // A run is often several OSM pieces: total their length and drop, rate it by the longest piece.
  const pieces = sceneData.trails.filter((t) => t.name === l.name);
  const longest = pieces.reduce((a, b) => ((b.length_m || 0) > (a.length_m || 0) ? b : a), pieces[0] || {});
  const trail = { ...longest,
    length_m: pieces.reduce((acc, t) => acc + (t.length_m || 0), 0) || null,
    vertical_m: pieces.reduce((acc, t) => acc + (t.vertical_m || 0), 0) || null };
  labels.push({ name: l.name, kind: 'trail', icon: ICON[l.difficulty] || 'unknown', at: l.at, priority: l.priority, info: trail });
}
for (const L of sceneData.lifts) {
  if (!L.name || L.type === 'magic_carpet') continue;
  const mid = L.path[Math.floor(L.path.length / 2)];
  labels.push({ name: L.name, kind: 'lift', icon: 'lift', at: mid, priority: 1e6 + (L.length_m || 0), info: L });
}
for (const v of villageLabels(sceneData)) {
  labels.push({ name: v.name, kind: 'village', icon: 'village', at: v.at, priority: 5e5, info: { village: true } });
}
labels.sort((a, b) => b.priority - a.priority);
for (const l of labels) {
  const el = document.createElement('div');
  el.className = `lbl ${l.kind}`;
  el.innerHTML = `${iconHtml(l.icon)}<span>${l.name}</span>`;
  el.style.display = 'none';
  el.addEventListener('click', () => showCard(l));
  $('labels').appendChild(el);
  l.el = el;
  l.w = 30 + l.name.length * 7;
  l.pos = new THREE.Vector3();
}
function layoutLabels() {
  const lift = { lift: 34, village: 30 };
  for (const l of labels) l.pos.set(l.at[0], groundY(l.at[0], l.at[1]) + (lift[l.kind] || 20), l.at[1]);
}
let labelsOn = true;
let trailLabels = null; // names painted along the trails when zoomed in (trail-labels.js), set up below
const v = new THREE.Vector3();
function updateLabels() {
  // Keep names off the panels and minimap.
  const ui = ['panel', 'minimap', 'card', 'nav'].map((id) => $(id)).filter((e) => !e.hidden)
    .map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; });
  const placed = ui.slice();
  const W = innerWidth, Hh = innerHeight;
  const camDist = camera.position.distanceTo(controls.target);
  // Zoomed in, show fewer names so they don't cover the slopes.
  const maxShown = camDist < 700 ? 8 : camDist < 1600 ? 14 : camDist < 3500 ? 22 : 30;
  let shown = 0;
  trailLabels.begin();
  for (const l of labels) {
    // Zoomed in, trail names slide down onto their trail (t: 0 floating .. 1 on the trail).
    const above = camera.position.y > controls.target.y;
    const rb = l.kind === 'trail' ? trailLabels.place(l, placed, ui, labelsOn && above, W, Hh) : { t: 0, screen: null };
    if (rb.t >= 1 || (rb.hide && !rb.t)) { if (l.el.style.display !== 'none') l.el.style.display = 'none'; continue; }
    let show = labelsOn && above && (shown < maxShown || rb.t > 0);
    let sx = 0, sy = 0, sc = 1;
    if (show) {
      v.copy(l.pos).project(camera);
      show = v.z < 1 && v.x > -1.05 && v.x < 1.05 && v.y > -1.05 && v.y < 1.05;
    }
    if (show) {
      sx = (v.x + 1) / 2 * W; sy = (1 - v.y) / 2 * Hh;
      const d = camera.position.distanceTo(l.pos);
      // Names shrink as you get closer (like signs seen from above), and vanish right under the camera.
      sc = THREE.MathUtils.clamp(0.45 + d / 5000, 0.65, 1);
      if (d < 160 && !rb.t) show = false;
      // Far away, only the big ones: lifts and long runs.
      if (d > 4500 && l.kind === 'trail' && l.priority < 900) show = false;
      if (camDist > 6000 && l.kind === 'trail' && l.priority < 1300) show = false;
      const hw = (l.w * sc) / 2 + 6, hh = 26 * sc + 4;
      const box = [sx - hw, sy - hh - 6, sx + hw, sy];
      if (!rb.t && show && placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) show = false;
      if (show && !rb.t) { placed.push(box); shown++; }
    }
    if (show && rb.t > 0 && rb.screen) {
      // Sliding onto the trail: glide from the floating spot to the ribbon's centre and fade out.
      const e = rb.t * rb.t * (3 - 2 * rb.t);
      sx += (rb.screen[0] - sx) * e;
      sy += (rb.screen[1] + 13 * sc - sy) * e; // the tag's tip points down, so aim its middle at the trail
    }
    if (show) {
      l.el.style.display = '';
      l.el.style.opacity = rb.t > 0 ? (1 - rb.t).toFixed(3) : '';
      l.el.style.transform = `translate(${sx.toFixed(1)}px, ${(sy - 7).toFixed(1)}px) translate(-50%, -100%) scale(${sc.toFixed(3)})`;
    } else if (l.el.style.display !== 'none') {
      l.el.style.display = 'none';
    }
  }
}

// Info card for a clicked label.
const M2FT = 3.28084;
const ft = (m) => (m == null ? '–' : `${Math.round(m * M2FT).toLocaleString()} ft`);
const DIFF = { green: 'Easier', blue: 'More difficult', black: 'Most difficult', double_black: 'Expert', unknown: 'Not rated' };
const LIFT_TYPE = { chair_lift: 'Chairlift', 't-bar': 'T-bar', magic_carpet: 'Carpet' };
function showCard(l, at) { // at: where to fly to (defaults to the name's anchor)
  const p = l.info || {};
  const rows = l.kind === 'village' ? [['Base area', 'Lodges, inns and slopeside homes']] : l.kind === 'lift'
    ? [['Type', `${LIFT_TYPE[p.type] || p.type}${p.seats ? ` (${p.seats} seats)` : ''}`], ['Length', ft(p.length_m)], ['Vertical', ft(p.vertical_m)]]
    : [['Rating', `${DIFF[p.difficulty] || '–'}${p.gladed ? ' (glade)' : ''}`], ['Length', ft(p.length_m)], ['Vertical', ft(p.vertical_m)]];
  const card = $('card');
  card.innerHTML = `<button class="x" title="Close">×</button><h3>${iconHtml(l.icon)}${l.name}</h3><table>${
    rows.map(([k, val]) => `<tr><td>${k}</td><td>${val}</td></tr>`).join('')}</table>`;
  card.hidden = false;
  card.querySelector('.x').onclick = () => { card.hidden = true; };
  const dest = at || l.pos;
  flyTo(new THREE.Vector3(dest.x, groundY(dest.x, dest.z), dest.z), Math.min(camera.position.distanceTo(controls.target), 1400));
}

// ---------------------------------------------------------------------------------------
// Camera controls
// ---------------------------------------------------------------------------------------
const controls = new MapControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.screenSpacePanning = false;
controls.minDistance = 50; // close enough to see the skiers (people are drawn 2x life size, scale.js)
controls.maxDistance = 11000;
controls.maxPolarAngle = THREE.MathUtils.degToRad(80);
controls.zoomToCursor = true;

// "Underside" mode lets the camera go below the board to see its base.
let underMode = false;
const NORMAL_POLAR = THREE.MathUtils.degToRad(80);
const UNDER_POLAR = THREE.MathUtils.degToRad(178);
function setUnder(on) {
  underMode = on;
  // Always followed by a flight. When leaving, the wide range stays until that flight lands
  // (stepAnim calls settlePolar), so the camera doesn't snap up in one frame.
  controls.maxPolarAngle = UNDER_POLAR;
}
function settlePolar() { if (!underMode) controls.maxPolarAngle = NORMAL_POLAR; }
const half = { x: ((G.nx - 1) * G.cell) / 2, z: ((G.ny - 1) * G.cell) / 2 };
// Keep the focus point on the board and resting on the ground, so the camera glides
// up and down the mountain as you pan.
controls.addEventListener('change', () => {
  const t = controls.target;
  const cx = THREE.MathUtils.clamp(t.x, -half.x, half.x), cz = THREE.MathUtils.clamp(t.z, -half.z, half.z);
  const dx = cx - t.x, dz = cz - t.z;
  if (dx || dz) {
    t.x += dx; t.z += dz;
    camera.position.x += dx; camera.position.z += dz;
  }
});
// Every frame, ease the focus point onto the ground so it never hangs in the air.
function followGround(dt) {
  if (underMode || anim) return;
  const t = controls.target;
  const dy = (groundY(t.x, t.z) - t.y) * Math.min(1, dt * 6);
  if (Math.abs(dy) > 0.001) { t.y += dy; camera.position.y += dy; }
}

// Summit and a few bases, found from the data (lift names are OSM's).
let summit = { x: 0, z: 0, h: -1 };
for (let j = 0; j < G.ny; j++) for (let i = 0; i < G.nx; i++) {
  const k = j * G.nx + i;
  if (INSIDE[k] && H[k] > summit.h) summit = { x: G.x0 + i * G.cell, z: G.z0 + j * G.cell, h: H[k] };
}
const liftBottom = (re) => {
  const L = sceneData.lifts.find((l) => re.test(l.name || ''));
  return L ? { x: L.path[0][0], z: L.path[0][1] } : null;
};
const VIEWS = [
  // Okemo's bases are on the east side and the summit on the west, so views look uphill from the east.
  { name: 'Whole mountain', at: { x: 0, z: 0 }, dist: 7000, az: 115, el: 34 },
  { name: 'Summit', at: summit, dist: 1500, az: 100, el: 32 },
  // GUESS: bases located by their main lift's bottom terminal.
  { name: 'Main base', at: liftBottom(/sunburst|black ridge|sachem/i), dist: 1500, az: 120, el: 28 },
  { name: 'Jackson Gore', at: liftBottom(/quantum|coleman/i), dist: 1600, az: 80, el: 28 },
  { name: 'Solitude', at: liftBottom(/solitude/i), dist: 1500, az: 150, el: 28 },
  { name: 'Underside', at: { x: 0, z: 0 }, dist: 6500, az: 90, el: -50, under: true },
].filter((vw) => vw.at);

function viewPose(vw) {
  const target = new THREE.Vector3(vw.at.x, vw.under ? -SKIRT * Math.sqrt(exag) : groundY(vw.at.x, vw.at.z), vw.at.z);
  const az = THREE.MathUtils.degToRad(vw.az), el = THREE.MathUtils.degToRad(vw.el);
  // az measured clockwise from north; camera sits on that side looking back at the target
  const off = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).multiplyScalar(vw.dist);
  return { target, pos: target.clone().add(off) };
}
let anim = null;
function flyTo(target, dist, pos) {
  // Interpolate the camera around the moving focus point (turn, tilt, log distance), so long
  // turns sweep around instead of cutting straight across and swooping overhead.
  zoomGoal = null;
  const fromT = controls.target.clone(), toT = target.clone();
  const fromS = new THREE.Spherical().setFromVector3(camera.position.clone().sub(fromT));
  const toOff = pos ? pos.clone().sub(toT) : camera.position.clone().sub(controls.target).setLength(dist);
  const toS = new THREE.Spherical().setFromVector3(toOff);
  let dTheta = toS.theta - fromS.theta;
  dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta)); // shortest way round
  anim = { t0: performance.now(), dur: 1200, fromT, toT, fromS, toS, dTheta };
}
for (const vw of VIEWS) {
  const b = document.createElement('button');
  b.textContent = vw.name;
  b.onclick = () => { setUnder(!!vw.under); const p = viewPose(vw); flyTo(p.target, vw.dist, p.pos); };
  $('views').appendChild(b);
}
function stepAnim(now) {
  if (!anim) return;
  const k = Math.min(1, (now - anim.t0) / anim.dur);
  const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
  controls.target.lerpVectors(anim.fromT, anim.toT, e);
  const sp = new THREE.Spherical(
    Math.exp(Math.log(anim.fromS.radius) + (Math.log(anim.toS.radius) - Math.log(anim.fromS.radius)) * e),
    anim.fromS.phi + (anim.toS.phi - anim.fromS.phi) * e,
    anim.fromS.theta + anim.dTheta * e);
  camera.position.copy(controls.target).add(new THREE.Vector3().setFromSpherical(sp));
  if (k >= 1) { anim = null; settlePolar(); }
}
canvas.addEventListener('pointerdown', () => { anim = null; settlePolar(); });

// Keyboard: WASD / arrows to move, Q/E to turn.
const keys = new Set();
const MOVE_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright']);
addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) { keys.clear(); return; } // shortcuts (Cmd+S etc.) never send keyup
  if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
  const k = e.key.toLowerCase();
  if (MOVE_KEYS.has(k)) keys.add(k);
});
addEventListener('keyup', (e) => { keys.delete(e.key.toLowerCase()); if (e.key === 'Meta') keys.clear(); });
addEventListener('blur', () => keys.clear());
document.addEventListener('visibilitychange', () => keys.clear());
function stepKeys(dt) {
  if (!keys.size) return;
  const fwd = controls.target.clone().sub(camera.position).setY(0).normalize();
  const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
  const speed = camera.position.distanceTo(controls.target) * 0.8 * dt;
  const mv = new THREE.Vector3();
  if (keys.has('w') || keys.has('arrowup')) mv.add(fwd);
  if (keys.has('s') || keys.has('arrowdown')) mv.sub(fwd);
  if (keys.has('d') || keys.has('arrowright')) mv.add(right);
  if (keys.has('a') || keys.has('arrowleft')) mv.sub(right);
  if (mv.lengthSq()) { mv.setLength(speed); controls.target.add(mv); camera.position.add(mv); }
  const turn = (keys.has('q') ? 1 : 0) - (keys.has('e') ? 1 : 0);
  if (turn) {
    const off = camera.position.clone().sub(controls.target).applyAxisAngle(new THREE.Vector3(0, 1, 0), turn * dt * 0.9);
    camera.position.copy(controls.target).add(off);
  }
  controls.dispatchEvent({ type: 'change' });
}

// ---------------------------------------------------------------------------------------
// On-screen camera controls (right side), zoom slider and trackpad gestures
// ---------------------------------------------------------------------------------------
const UP = new THREE.Vector3(0, 1, 0);
function camOffset() { return camera.position.clone().sub(controls.target); }
function setOffset(off) { camera.position.copy(controls.target).add(off); controls.dispatchEvent({ type: 'change' }); }
function orbitBy(angle) { setOffset(camOffset().applyAxisAngle(UP, angle)); }
function tiltBy(dPhi) {
  const sph = new THREE.Spherical().setFromVector3(camOffset());
  sph.phi = THREE.MathUtils.clamp(sph.phi + dPhi, 0.08, controls.maxPolarAngle);
  setOffset(new THREE.Vector3().setFromSpherical(sph));
}
function setDistance(d) {
  setOffset(camOffset().setLength(THREE.MathUtils.clamp(d, controls.minDistance, controls.maxDistance)));
}
function panBy(forward, right) { // metres on the ground, camera-relative
  const fwd = controls.target.clone().sub(camera.position).setY(0).normalize();
  const rgt = new THREE.Vector3(-fwd.z, 0, fwd.x);
  const mv = fwd.multiplyScalar(forward).addScaledVector(rgt, right);
  controls.target.add(mv); camera.position.add(mv);
  controls.dispatchEvent({ type: 'change' });
}
const heading = () => { const f = controls.target.clone().sub(camera.position); return Math.atan2(f.x, -f.z); };

// Press and hold a button to keep moving. Speed eases in and out so nothing jumps.
const held = new Set();
const navSpeed = {};
const navDown = {};
const NAV = {
  rotL: (dt) => orbitBy(0.9 * dt), rotR: (dt) => orbitBy(-0.9 * dt),
  tiltUp: (dt) => tiltBy(-0.7 * dt), tiltDown: (dt) => tiltBy(0.7 * dt),
  zoomIn: (dt) => setDistance(camera.position.distanceTo(controls.target) * Math.exp(-1.6 * dt)),
  zoomOut: (dt) => setDistance(camera.position.distanceTo(controls.target) * Math.exp(1.6 * dt)),
  panF: (dt) => panBy(camera.position.distanceTo(controls.target) * 0.7 * dt, 0),
  panB: (dt) => panBy(-camera.position.distanceTo(controls.target) * 0.7 * dt, 0),
  panL: (dt) => panBy(0, -camera.position.distanceTo(controls.target) * 0.7 * dt),
  panR: (dt) => panBy(0, camera.position.distanceTo(controls.target) * 0.7 * dt),
};
for (const b of document.querySelectorAll('#nav [data-act]')) {
  const act = b.dataset.act;
  const stop = () => { held.delete(act); b.classList.remove('held'); };
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    anim = null;
    b.setPointerCapture(e.pointerId);
    held.add(act); b.classList.add('held');
    navDown[act] = performance.now();
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, stop);
}
function stepNav(dt, now) {
  for (const act of Object.keys(NAV)) {
    // A quick tap still moves a little: treat it as held for at least 0.25 s.
    const want = held.has(act) || now - (navDown[act] || -1e9) < 250 ? 1 : 0;
    const v0 = navSpeed[act] || 0;
    const v1 = v0 + (want - v0) * Math.min(1, dt * 7);
    navSpeed[act] = v1 < 0.002 ? 0 : v1;
    if (navSpeed[act]) NAV[act](dt * navSpeed[act]);
  }
  if (zoomGoal != null) {
    const d = camera.position.distanceTo(controls.target);
    const k = Math.min(1, dt * 8);
    const nd = Math.exp(Math.log(d) + (Math.log(zoomGoal) - Math.log(d)) * k);
    setDistance(nd);
    if (Math.abs(Math.log(nd / zoomGoal)) < 0.002) zoomGoal = null;
  }
}

$('compass').addEventListener('click', () => {
  const off = camOffset().applyAxisAngle(UP, heading()); // turn so we look north
  flyTo(controls.target.clone(), 0, controls.target.clone().add(off));
});
$('home').addEventListener('click', () => { setUnder(false); const p = viewPose(VIEWS[0]); flyTo(p.target, VIEWS[0].dist, p.pos); });

// Zoom slider: log scale, right/up = closer.
const zoomEl = $('zoom');
const zMin = Math.log(controls.minDistance), zMax = Math.log(controls.maxDistance);
const distToSlider = (d) => Math.round((1 - (Math.log(d) - zMin) / (zMax - zMin)) * 1000);
let zoomDragging = false;
let zoomGoal = null; // the slider glides the camera to its distance instead of snapping
zoomEl.addEventListener('pointerdown', () => { zoomDragging = true; anim = null; });
addEventListener('pointerup', () => { zoomDragging = false; });
zoomEl.addEventListener('input', () => { zoomGoal = Math.exp(zMax - (Number(zoomEl.value) / 1000) * (zMax - zMin)); });
function syncNav() {
  $('compass').querySelector('.needle').style.transform = `rotate(${(-heading() * 180 / Math.PI).toFixed(1)}deg)`;
  if (!zoomDragging && zoomGoal == null) zoomEl.value = distToSlider(camera.position.distanceTo(controls.target));
}

// Trackpad gestures: two-finger scroll moves, pinch zooms, Shift + scroll turns and tilts.
const trackpadEl = $('trackpad');
trackpadEl.checked = /Mac|iPad/.test(navigator.platform || navigator.userAgent);
const setHelp = () => { $('helpMouse').hidden = trackpadEl.checked; $('helpPad').hidden = !trackpadEl.checked; };
trackpadEl.addEventListener('change', setHelp);
setHelp();
const overMap = (el) => el === canvas || (el instanceof Element && !!el.closest('#labels'));
document.addEventListener('wheel', (e) => {
  if (e.ctrlKey) e.preventDefault(); // pinch never zooms the whole page (that made it blurry)
  if (!overMap(e.target)) return;    // panel, nav, minimap and card scroll normally
  if (!trackpadEl.checked) {
    // Mouse mode: MapControls zooms, but only for wheel events on the canvas itself. A floating
    // name sliding under a still cursor used to swallow the scroll; hand those to the canvas.
    if (e.target !== canvas) {
      e.preventDefault();
      e.stopPropagation();
      canvas.dispatchEvent(new WheelEvent('wheel', {
        deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY,
        ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, bubbles: true, cancelable: true }));
    }
    return;
  }
  e.preventDefault();
  e.stopPropagation(); // keep MapControls' scroll-to-zoom out of it
  anim = null;
  zoomGoal = null;
  const unit = e.deltaMode === 1 ? 16 : 1;
  const dx = e.deltaX * unit, dy = e.deltaY * unit;
  const dist = camera.position.distanceTo(controls.target);
  if (e.ctrlKey) {          // pinch (Chrome and Firefox on macOS report it as ctrl + wheel)
    setDistance(dist * Math.exp(dy * 0.01));
  } else if (e.shiftKey) {  // turn and tilt
    orbitBy(-(dx || 0) * 0.004);
    tiltBy(dy * 0.003);
  } else {                  // move over the ground
    panBy(-dy * dist * 0.0012, dx * dist * 0.0012);
  }
}, { capture: true, passive: false });
// Safari reports trackpad pinch as gesture events instead.
let gestureDist = null;
document.addEventListener('gesturestart', (e) => {
  e.preventDefault();
  gestureDist = overMap(e.target) ? camera.position.distanceTo(controls.target) : null;
});
document.addEventListener('gesturechange', (e) => {
  e.preventDefault();
  if (gestureDist && e.scale) { anim = null; zoomGoal = null; setDistance(gestureDist / e.scale); }
});
document.addEventListener('gestureend', (e) => { e.preventDefault(); gestureDist = null; });

// ---------------------------------------------------------------------------------------
// Minimap
// ---------------------------------------------------------------------------------------
const mini = $('minimap');
const mctx = mini.getContext('2d');
const miniImg = surfaceTex.image;
const MW = 180, MH = 240; // drawing units; the canvas backing store follows the pixel density
function sizeMinimap() {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  mini.width = MW * dpr; mini.height = MH * dpr;
  mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
sizeMinimap();
const mm = (() => {
  const pad = 8, W = MW - pad * 2, Hh = MH - pad * 2;
  const s = Math.min(W / (half.x * 2), Hh / (half.z * 2));
  return { s, ox: MW / 2, oz: MH / 2 };
})();
function drawMinimap() {
  mctx.clearRect(0, 0, MW, MH);
  const w = half.x * 2 * mm.s, h = half.z * 2 * mm.s;
  mctx.drawImage(miniImg, mm.ox - w / 2, mm.oz - h / 2, w, h);
  for (const L of sceneData.lifts) {
    if (L.type === 'magic_carpet') continue;
    mctx.strokeStyle = '#c8372d'; mctx.lineWidth = 1.2; mctx.beginPath();
    L.path.forEach(([x, z], i) => mctx[i ? 'lineTo' : 'moveTo'](mm.ox + x * mm.s, mm.oz + z * mm.s));
    mctx.stroke();
  }
  // View cone: starts at the focus dot and opens in the direction you're looking; the dot sits on top.
  const t = controls.target, c = camera.position;
  const tx = mm.ox + t.x * mm.s, tz = mm.oz + t.z * mm.s;
  const yaw = Math.atan2(t.x - c.x, t.z - c.z);
  const r = 30, spread = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * camera.aspect);
  mctx.fillStyle = 'rgba(42,123,209,0.25)'; mctx.strokeStyle = '#2a7bd1'; mctx.lineWidth = 1.5;
  mctx.beginPath(); mctx.moveTo(tx, tz);
  mctx.lineTo(tx + Math.sin(yaw - spread) * r, tz + Math.cos(yaw - spread) * r);
  mctx.lineTo(tx + Math.sin(yaw + spread) * r, tz + Math.cos(yaw + spread) * r);
  mctx.closePath(); mctx.fill(); mctx.stroke();
  mctx.fillStyle = '#2a7bd1'; mctx.beginPath(); mctx.arc(tx, tz, 4, 0, Math.PI * 2); mctx.fill();
  mctx.strokeStyle = '#fff'; mctx.lineWidth = 1.5; mctx.stroke();
}
mini.addEventListener('click', (e) => {
  const r = mini.getBoundingClientRect();
  const x = ((e.clientX - r.left) * (MW / r.width) - mm.ox) / mm.s;
  const z = ((e.clientY - r.top) * (MH / r.height) - mm.oz) / mm.s;
  flyTo(new THREE.Vector3(x, groundY(x, z), z), camera.position.distanceTo(controls.target));
});

// ---------------------------------------------------------------------------------------
// UI and main loop
// ---------------------------------------------------------------------------------------
const village = createVillage({ scene, sceneData, groundY, onBoard, movingShadows: !QUALITY.staticShadows });
roadMap.value = village.roadTexture();
treeBlocked = (x, z) => village.blocked(x, z, 6);
const signposts = createSignposts({ scene, sceneData, groundY });
function layoutAll() {
  layoutTerrain();
  layoutTrees();
  layoutLifts();
  village.layout();
  layoutLabels();
  signposts.layout();
  renderer.shadowMap.needsUpdate = true; // static shadows (phones) are redrawn after any layout
}
layoutAll();

let pendingExag = null;
$('exag').addEventListener('input', (e) => {
  pendingExag = Number(e.target.value);
  $('exagVal').textContent = `${pendingExag.toFixed(1)}×`;
});
function applyExag() { // rebuilding 50k trees is heavy, so at most once per frame
  if (pendingExag == null || pendingExag === exag) { pendingExag = null; return; }
  const old = exag;
  exag = pendingExag;
  pendingExag = null;
  layoutAll();
  const t = controls.target;
  const dy = underMode ? -SKIRT * (Math.sqrt(exag) - Math.sqrt(old)) : t.y * (exag / old - 1);
  t.y += dy; camera.position.y += dy;
}
$('trees').addEventListener('change', (e) => { trees.visible = e.target.checked; renderer.shadowMap.needsUpdate = true; });
$('villages').addEventListener('change', (e) => { village.group.visible = e.target.checked; renderer.shadowMap.needsUpdate = true; });
$('labelsOn').addEventListener('change', (e) => { labelsOn = e.target.checked; });

function watchDpr() { // fires when the window moves to a screen with a different pixel density
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
    dprNow = Math.min(dprNow, window.devicePixelRatio, QUALITY.maxDpr);
    renderer.setPixelRatio(dprNow);
    sizeMinimap();
    miniKey.fill(Infinity); // resizing cleared it
    watchDpr();
  }, { once: true });
}
watchDpr();
addEventListener('resize', () => {
  renderer.setPixelRatio(dprNow);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// Start: the whole mountain from the north-east-ish side (GUESS: the familiar front face).
{
  const p = viewPose(VIEWS[0]);
  controls.target.copy(p.target);
  camera.position.copy(p.pos);
  // Allow ?view=<n> for screenshots / sharing a viewpoint.
  const qv = new URLSearchParams(location.search).get('view');
  if (qv != null && VIEWS[Number(qv)]) {
    setUnder(!!VIEWS[Number(qv)].under);
    const p2 = viewPose(VIEWS[Number(qv)]);
    controls.target.copy(p2.target); camera.position.copy(p2.pos);
  }
  controls.update();
}

trailLabels = createTrailLabels({ scene, camera, controls, canvas, sceneData, groundY, onPick: showCard });
trailLabels.install();

const people = createPeople({ scene, sceneData, world, groundY, surfaceH, camera, controls, units: QUALITY.peopleUnits });
$('people').addEventListener('change', (e) => people.setVisible(e.target.checked));

const tuneDpr = adaptiveDpr((d) => { dprNow = d; renderer.setPixelRatio(d); }, dprNow);
// The minimap only changes when the camera moves.
const miniKey = new Float64Array(6);
function minimapStale() {
  const a = camera.position, b = controls.target;
  const k = [a.x, a.y, a.z, b.x, b.y, b.z];
  let changed = false;
  for (let i = 0; i < 6; i++) if (Math.abs(k[i] - miniKey[i]) > 0.01) { changed = true; miniKey[i] = k[i]; }
  return changed;
}
let last = performance.now();
renderer.setAnimationLoop((now) => {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  applyExag();
  stepAnim(now);
  followGround(dt);
  stepKeys(dt);
  stepNav(dt, now);
  village.update(now / 1000);
  controls.update();
  people.update(dt);
  lodTrees();
  renderer.render(scene, camera);
  updateLabels();
  if (minimapStale()) drawMinimap();
  tuneDpr(now);
  syncNav();
});
status('');
window.okemo = { THREE, renderer, scene, camera, controls, world, sceneData, groundY, VIEWS, viewPose, trailLabels, village, signposts, people, lodTrees, QUALITY };
