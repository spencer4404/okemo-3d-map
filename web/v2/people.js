// Life on the mountain: skiers and snowboarders on the trails, chairs and riders on the lifts.
//
// Everything is modelled in real metres and drawn PROP_SCALE times life size (see scale.js).
// Each kind of figure is one InstancedMesh; per-person colours (jacket, pants, helmet, skis or
// board) come from instanced attributes, so hundreds of people cost a handful of draw calls.
//
// Skiers: each one picks a trail it can handle, skis down it with its own speed, turn rhythm and
// line, now and then pulls over to rest, and at the bottom either flows onto a connecting trail
// or rides a lift (it disappears for the ride and reappears near that lift's top). Some ski in
// small groups that follow a leader. Nothing is on a fixed loop, so the motion doesn't repeat.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { PROP_SCALE } from './scale.js';

const S = PROP_SCALE;
const UNITS = 1400;           // independent skiers or groups (groups add ~1.4 followers each): ~1,800 people
                              // (phones pass fewer; see quality.js)
const GROUP_P = 0.22;         // share of units that are a group
const BOARD_P = 0.3;          // share of riders on snowboards
const HIDE_DIST = 5200;       // beyond this camera distance (m) people are hidden
const MIN_PX = 9;             // zoomed out, people grow (up to MAX_BOOST) so they stay this many pixels tall
const MAX_BOOST = 2.5;        // ...so the slopes look busy from afar; zoomed in they are true PROP_SCALE size
const STEP = 4;               // trail resample spacing (m)
const CHAIR_GAP = 34;         // metres of cable between chairs (GUESS, typical for quads)
const TBAR_GAP = 16;
const CARPET_GAP = 5.5;

// --- random -------------------------------------------------------------------------------
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rnd = Math.random;
const R = (a, b) => a + (b - a) * rnd();
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
function pickW(items, w) {
  let tot = 0;
  for (const x of w) tot += x;
  if (tot <= 0) return -1;
  let r = rnd() * tot;
  for (let i = 0; i < items.length; i++) { r -= w[i]; if (r <= 0) return items[i]; }
  return items[items.length - 1];
}

// --- palettes -----------------------------------------------------------------------------
const hex = (list) => list.map((h) => new THREE.Color(h));
const JACKETS = hex(['#e63946', '#f77f00', '#fcbf49', '#2a9d8f', '#1d6fd8', '#14213d', '#7b2cbf', '#ff5d8f',
  '#222222', '#f1f1f1', '#8ac926', '#2d6a4f', '#9d0208', '#00b4d8', '#ffb703', '#6c757d', '#ef476f', '#3a86ff']);
const PANTS = hex(['#1b1b1f', '#2b2d42', '#1d3557', '#3a3a3a', '#6b705c', '#c2b280', '#f1f1f1', '#9d0208',
  '#264653', '#5c677d', '#1b1b1f', '#2b2d42']);
const HELMETS = hex(['#f4f4f4', '#1b1b1f', '#6c757d', '#e63946', '#1d6fd8', '#2d6a4f', '#ff5d8f', '#fcbf49',
  '#f4f4f4', '#1b1b1f']);
const GEAR = hex(['#e63946', '#1d6fd8', '#fcbf49', '#f4f4f4', '#1b1b1f', '#2a9d8f', '#ff5d8f', '#8ac926', '#f77f00']);
const SKIN = hex(['#f1c7a5', '#e0ac69', '#c68642', '#8d5524', '#ffdbac', '#d9a066']);

// --- figure geometry ----------------------------------------------------------------------
// Parts are boxes in real metres, figure facing +z, feet at y = 0. Each vertex carries a
// fixed colour plus a one-hot "slot" (jacket, pants, helmet, gear) that, when set, swaps
// the fixed colour for that person's own.
const SLOT = { fixed: [0, 0, 0, 0], jacket: [1, 0, 0, 0], pants: [0, 1, 0, 0], helmet: [0, 0, 1, 0], gear: [0, 0, 0, 1] };
const DARK = '#24262b', SKINC = '#e8b98f';
function part(w, h, d, [x, y, z], slot, color = DARK, rot = [0, 0, 0]) {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  g.deleteAttribute('uv');
  g.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'YXZ')));
  g.translate(x, y, z);
  const n = g.attributes.position.count, c = new THREE.Color(color);
  const col = new Float32Array(n * 3), sl = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) { col.set([c.r, c.g, c.b], i * 3); sl.set(SLOT[slot], i * 4); }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('slot', new THREE.BufferAttribute(sl, 4));
  return g;
}
function finish(parts) {
  const g = mergeGeometries(parts);
  g.computeVertexNormals();
  return g;
}
// Heads are a skin box plus helmet and goggles; shared by every figure.
function head(x, y, z, yaw = 0) {
  const fz = Math.cos(yaw), fx = Math.sin(yaw);
  return [
    part(0.22, 0.24, 0.24, [x, y, z], 'fixed', SKINC, [0, yaw, 0]),
    part(0.27, 0.15, 0.29, [x, y + 0.1, z - 0.01 * fz], 'helmet', DARK, [0, yaw, 0]),
    part(0.22, 0.07, 0.05, [x + 0.12 * fx, y + 0.02, z + 0.12 * fz], 'fixed', '#33363d', [0, yaw, 0]),
  ];
}
function skierGeo() {
  // A skier in a relaxed athletic stance: knees bent, leaning a little forward, poles back.
  const p = [];
  for (const sx of [-0.13, 0.13]) {
    p.push(part(0.1, 0.035, 1.7, [sx, 0.02, 0.05], 'gear'));
    p.push(part(0.13, 0.2, 0.3, [sx, 0.12, 0.05], 'fixed', DARK));
    p.push(part(0.14, 0.48, 0.16, [sx, 0.42, 0.11], 'pants', DARK, [0.35, 0, 0]));
    p.push(part(0.16, 0.44, 0.18, [sx, 0.82, 0.1], 'pants', DARK, [-0.4, 0, 0]));
  }
  p.push(part(0.44, 0.62, 0.28, [0, 1.25, 0.14], 'jacket', DARK, [0.3, 0, 0]));
  for (const sx of [-1, 1]) {
    p.push(part(0.12, 0.5, 0.13, [0.29 * sx, 1.22, 0.3], 'jacket', DARK, [-0.75, 0, 0.12 * sx]));
    p.push(part(0.1, 0.1, 0.1, [0.31 * sx, 1.04, 0.5], 'fixed', '#1b1b1f'));
    p.push(part(0.03, 1.15, 0.03, [0.34 * sx, 0.6, 0.32], 'fixed', '#9aa1ab', [-0.35, 0, 0.08 * sx])); // pole
  }
  p.push(...head(0, 1.68, 0.3));
  return finish(p);
}
function boarderGeo() {
  // Travel is +z along the board; the rider stands sideways (facing +x), knees bent, arms out.
  const p = [];
  p.push(part(0.3, 0.035, 1.55, [0, 0.02, 0], 'gear'));
  for (const sz of [-0.27, 0.27]) {
    p.push(part(0.3, 0.18, 0.14, [0, 0.11, sz], 'fixed', DARK));
    p.push(part(0.16, 0.48, 0.15, [0.08, 0.42, sz * 0.95], 'pants', DARK, [0, 0, -0.35]));
    p.push(part(0.18, 0.46, 0.17, [0.06, 0.82, sz * 0.8], 'pants', DARK, [0, 0, 0.35]));
  }
  p.push(part(0.3, 0.62, 0.46, [0.08, 1.27, 0], 'jacket', DARK, [0, -0.35, -0.2]));
  p.push(part(0.13, 0.5, 0.13, [0.12, 1.25, 0.38], 'jacket', DARK, [0.9, 0, 0]));   // front arm out
  p.push(part(0.13, 0.5, 0.13, [0.08, 1.22, -0.38], 'jacket', DARK, [-0.8, 0, 0])); // back arm
  p.push(...head(0.14, 1.7, 0.08, 1.1));
  return finish(p);
}
function sitterGeo(board) {
  // Seated on a chair: the seat top is at y = 0, the rider faces +z (the way the chair travels).
  const p = [];
  for (const sx of [-0.12, 0.12]) {
    p.push(part(0.16, 0.16, 0.45, [sx, 0.09, 0.2], 'pants', DARK));                   // thighs
    p.push(part(0.14, 0.45, 0.15, [sx, -0.15, 0.44], 'pants', DARK, [0.1, 0, 0]));    // shins
    p.push(part(0.13, 0.16, 0.28, [sx, -0.4, 0.5], 'fixed', DARK));                   // boots
    if (!board) p.push(part(0.09, 0.035, 1.7, [sx, -0.5, 0.55], 'gear', DARK, [0.35, 0, 0])); // skis
  }
  if (board) p.push(part(0.28, 0.035, 1.5, [0, -0.52, 0.5], 'gear', DARK, [0.3, Math.PI / 2 - 0.3, 0]));
  p.push(part(0.42, 0.6, 0.27, [0, 0.42, -0.04], 'jacket', DARK, [-0.08, 0, 0]));
  for (const sx of [-1, 1]) p.push(part(0.1, 0.45, 0.12, [0.24 * sx, 0.35, 0.06], 'jacket', DARK, [-0.5, 0, 0]));
  p.push(...head(0, 0.86, 0.0));
  return finish(p);
}
function chairGeo(seats) {
  // A fixed-back chair hanging from its grip at y = 0. Seats ~0.6 m apart (real size).
  const w = seats * 0.68, hang = 2.3, steel = '#3d4652', pad = '#2f4f7a';
  const p = [
    part(0.12, 0.12, 0.12, [0, -0.06, 0], 'fixed', steel),
    part(0.08, hang - 0.7, 0.08, [0, -(hang - 0.7) / 2, -0.25], 'fixed', steel),            // hanger
    part(w + 0.1, 0.07, 0.07, [0, -(hang - 0.7), -0.25], 'fixed', steel),                     // top bar
    part(0.07, 0.75, 0.07, [-w / 2, -hang + 0.35, -0.25], 'fixed', steel),
    part(0.07, 0.75, 0.07, [w / 2, -hang + 0.35, -0.25], 'fixed', steel),
    part(w, 0.1, 0.55, [0, -hang, 0.02], 'fixed', pad),                                       // seat
    part(w, 0.55, 0.08, [0, -hang + 0.3, -0.27], 'fixed', pad),                               // back
    part(w, 0.05, 0.05, [0, -hang + 0.38, 0.45], 'fixed', steel),                             // safety bar
    part(0.05, 0.05, 0.7, [-w / 2, -hang + 0.38, 0.1], 'fixed', steel),
    part(0.05, 0.05, 0.7, [w / 2, -hang + 0.38, 0.1], 'fixed', steel),
    part(w * 0.8, 0.05, 0.05, [0, -hang - 0.55, 0.55], 'fixed', steel),                       // footrest
  ];
  const g = finish(p);
  g.userData.seatY = -hang + 0.05;
  g.userData.seatX = (i) => (i - (seats - 1) / 2) * 0.68;
  return g;
}
// Orange-tinted bubble cover for Sunburst Six and Evergreen Summit Express: a front half-dome
// hinged at the top of the chair's back. Built around its hinge (y = 0), real metres.
const BUBBLE_HINGE = new THREE.Vector3(0, -1.0, -0.25); // chair-local, from the grip
function bubbleGeo(seats) {
  const w = seats * 0.68;
  const g = new THREE.SphereGeometry(1, 14, 6, 0, Math.PI, 0, Math.PI / 2 + 0.35);
  g.scale(w / 2 + 0.12, 1.15, 1.0).translate(0, -1.15, 0);
  g.deleteAttribute('uv');
  return g.toNonIndexed();
}
const BUBBLE_MAT = new THREE.MeshLambertMaterial({ color: '#ff8a1f', transparent: true, opacity: 0.5,
  side: THREE.DoubleSide, depthWrite: false, flatShading: true });
const BUBBLE_LIFTS = /sunburst|evergreen/i;
const BUBBLE_OPEN = -2.5; // radians: swung up and back over the riders' heads

function tbarGeo() {
  // Grip at y = 0, a spring-box rod down to the T. Rod drawn to 1 m and stretched per frame.
  const p = [
    part(0.05, 1, 0.05, [0, -0.5, 0], 'fixed', '#5b636e'),
  ];
  return finish(p);
}
function tGeo() {
  return finish([part(1.1, 0.07, 0.07, [0, 0, 0], 'fixed', '#5b636e'), part(0.06, 0.25, 0.06, [0, 0.12, 0], 'fixed', '#5b636e')]);
}

// Lambert material that colours each vertex from its slot and the instance's palette.
function figureMaterial() {
  const m = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace('#include <common>', `#include <common>
      attribute vec4 slot;
      attribute vec3 iJacket; attribute vec3 iPants; attribute vec3 iHelmet; attribute vec3 iGear;
    `).replace('#include <color_vertex>', `#include <color_vertex>
      {
        float own = slot.x + slot.y + slot.z + slot.w;
        vColor.rgb = color.rgb * (1.0 - own) + iJacket * slot.x + iPants * slot.y + iHelmet * slot.z + iGear * slot.w;
      }
    `);
  };
  return m;
}
const FIGURE_MAT = figureMaterial();
const PLAIN_MAT = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });

class Crowd {
  // An InstancedMesh with per-instance palette attributes, posed by index each frame.
  constructor(geo, max, mat = FIGURE_MAT) {
    this.geo = geo;
    this.attrs = {};
    for (const k of ['iJacket', 'iPants', 'iHelmet', 'iGear']) {
      this.attrs[k] = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3);
      geo.setAttribute(k, this.attrs[k]);
    }
    this.mesh = new THREE.InstancedMesh(geo, mat, max);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.raycast = () => {};
    this.mesh.count = 0;
    this.n = 0;
  }
  begin() { this.n = 0; }
  push(matrix, look) {
    const i = this.n++;
    this.mesh.setMatrixAt(i, matrix);
    if (look) {
      this.attrs.iJacket.setXYZ(i, look.jacket.r, look.jacket.g, look.jacket.b);
      this.attrs.iPants.setXYZ(i, look.pants.r, look.pants.g, look.pants.b);
      this.attrs.iHelmet.setXYZ(i, look.helmet.r, look.helmet.g, look.helmet.b);
      this.attrs.iGear.setXYZ(i, look.gear.r, look.gear.g, look.gear.b);
    }
  }
  end() {
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
    for (const a of Object.values(this.attrs)) a.needsUpdate = true;
  }
}

function newLook(kid) {
  const jacket = pick(JACKETS);
  let pants = pick(PANTS);
  if (rnd() < 0.12) pants = jacket; // one-piece suits
  return { jacket, pants, helmet: rnd() < 0.08 ? pick(JACKETS) : pick(HELMETS), gear: pick(GEAR),
    skin: pick(SKIN), kid };
}

// --- trails -------------------------------------------------------------------------------
const ABILITY = {
  // How much each kind of skier likes each rating (relative weights), speed (m/s) and turn period (s).
  beginner: { w: { green: 1, blue: 0.12, black: 0.0, double_black: 0, unknown: 0.3 }, v: [4.5, 8], period: [3.2, 5] },
  intermediate: { w: { green: 0.7, blue: 1, black: 0.25, double_black: 0.03, unknown: 0.4 }, v: [8, 13], period: [2.2, 3.6] },
  advanced: { w: { green: 0.3, blue: 0.8, black: 1, double_black: 0.6, unknown: 0.4 }, v: [11, 19], period: [1.4, 3.2] },
};

function buildPieces(sceneData, surfaceH) {
  const pieces = [];
  for (const t of sceneData.trails) {
    if (!t.path || t.path.length < 2) continue;
    let path = t.path;
    if (surfaceH(...path[0]) < surfaceH(...path[path.length - 1])) path = path.slice().reverse(); // run downhill
    const pts = [];
    for (let i = 0; i < path.length - 1; i++) {
      const [x0, z0] = path[i], [x1, z1] = path[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / STEP));
      for (let k = 0; k < n; k++) pts.push([x0 + (x1 - x0) * (k / n), z0 + (z1 - z0) * (k / n)]);
    }
    pts.push(path[path.length - 1]);
    // Smooth the centreline a little so skiers carve instead of following each OSM kink.
    let cur = pts;
    for (let pass = 0; pass < 2; pass++) {
      const out = cur.map((p, i) => {
        if (i === 0 || i === cur.length - 1) return p;
        let sx = 0, sz = 0, n = 0;
        for (let k = -3; k <= 3; k++) { const q = cur[Math.min(cur.length - 1, Math.max(0, i + k))]; sx += q[0]; sz += q[1]; n++; }
        return [sx / n, sz / n];
      });
      cur = out;
    }
    const n = cur.length;
    const xs = new Float32Array(n), zs = new Float32Array(n), cum = new Float32Array(n), hs = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      xs[i] = cur[i][0]; zs[i] = cur[i][1]; hs[i] = surfaceH(xs[i], zs[i]);
      if (i) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
    }
    const len = cum[n - 1];
    if (len < 40) continue;
    pieces.push({ name: t.name, diff: t.difficulty || 'unknown', gladed: !!t.gladed,
      halfW: Math.max(8, (t.width_m || 30) / 2), xs, zs, cum, hs, len, next: [], id: pieces.length });
  }
  return pieces;
}

// Index of the segment containing arc length s (binary search).
function seg(pc, s) {
  let lo = 0, hi = pc.cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pc.cum[m] <= s) lo = m; else hi = m; }
  return lo;
}
// Centreline point, unit tangent and local downhill grade at arc length s.
function sample(pc, s, out) {
  s = Math.min(Math.max(s, 0), pc.len);
  const i = Math.min(seg(pc, s), pc.cum.length - 2);
  const f = (s - pc.cum[i]) / Math.max(1e-6, pc.cum[i + 1] - pc.cum[i]);
  out.x = pc.xs[i] + (pc.xs[i + 1] - pc.xs[i]) * f;
  out.z = pc.zs[i] + (pc.zs[i + 1] - pc.zs[i]) * f;
  // tangent and grade over a ~16 m window, so they change smoothly
  const a = Math.max(0, i - 2), b = Math.min(pc.cum.length - 1, i + 3);
  const dx = pc.xs[b] - pc.xs[a], dz = pc.zs[b] - pc.zs[a], dl = Math.hypot(dx, dz) || 1;
  out.tx = dx / dl; out.tz = dz / dl;
  out.grade = (pc.hs[a] - pc.hs[b]) / Math.max(1, pc.cum[b] - pc.cum[a]);
  return out;
}

// Connect each trail's bottom to the trails it flows into, and to nearby lifts.
function linkPieces(pieces, lifts) {
  const CELL = 40, grid = new Map();
  const key = (x, z) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
  for (const pc of pieces) {
    for (let i = 0; i < pc.xs.length; i += 2) {
      const k = key(pc.xs[i], pc.zs[i]);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push([pc, i]);
    }
  }
  const near = (x, z, r) => {
    const out = [];
    const cx = Math.floor(x / CELL), cz = Math.floor(z / CELL), n = Math.ceil(r / CELL);
    for (let a = -n; a <= n; a++) for (let b = -n; b <= n; b++) {
      for (const it of grid.get(`${cx + a},${cz + b}`) || []) {
        const [pc, i] = it;
        const d = Math.hypot(pc.xs[i] - x, pc.zs[i] - z);
        if (d <= r) out.push([pc, i, d]);
      }
    }
    return out;
  };
  for (const pc of pieces) {
    const n = pc.xs.length - 1, ex = pc.xs[n], ez = pc.zs[n], eh = pc.hs[n];
    const best = new Map();
    for (const [q, i, d] of near(ex, ez, 32)) {
      if (q === pc || q.len - q.cum[i] < 80 || q.hs[i] > eh + 4) continue;
      if (!best.has(q) || best.get(q).d > d) best.set(q, { pc: q, s: q.cum[i], d });
    }
    pc.next = [...best.values()];
    pc.lifts = lifts.filter((L) => Math.hypot(L.bottom[0] - ex, L.bottom[1] - ez) < 140);
  }
  for (const L of lifts) {
    // Where people get off: trail points near the top station, with a good run below them.
    L.starts = near(L.top[0], L.top[1], 110).filter(([q, i]) => q.len - q.cum[i] > 150)
      .map(([q, i]) => ({ pc: q, s: q.cum[i] }));
  }
}

// ---------------------------------------------------------------------------------------
export function createPeople({ scene, sceneData, world, groundY, surfaceH, camera, controls, units: nUnits = UNITS }) {
  const seedParam = new URLSearchParams(location.search).get('seed');
  if (seedParam != null) rnd = mulberry32(Number(seedParam) || 1);

  const group = new THREE.Group();
  group.name = 'people';
  scene.add(group);

  const liftInfo = sceneData.lifts.filter((L) => L.type !== 'magic_carpet' && L.path.length > 1)
    .map((L) => ({ name: L.name, bottom: L.path[0], top: L.path[L.path.length - 1] }));
  const pieces = buildPieces(sceneData, surfaceH);
  linkPieces(pieces, liftInfo);

  // --- figures ---
  const skiers = new Crowd(skierGeo(), 2000);
  const boarders = new Crowd(boarderGeo(), 2000);
  const sitSki = new Crowd(sitterGeo(false), 4000);
  const sitBoard = new Crowd(sitterGeo(true), 4000);
  const chairsBySeats = new Map();
  const tbars = new Crowd(tbarGeo(), 300, PLAIN_MAT);
  const ts = new Crowd(tGeo(), 300, PLAIN_MAT);
  // Soft round shadow under each person so they sit on the snow instead of floating.
  const blobGeo = new THREE.CircleGeometry(0.4, 16).rotateX(-Math.PI / 2);
  const blobs = new THREE.InstancedMesh(blobGeo, new THREE.MeshBasicMaterial({
    color: '#1d2a3a', transparent: true, opacity: 0.16, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }), 4000);
  blobs.frustumCulled = false;
  blobs.raycast = () => {};
  blobs.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const peopleGroup = new THREE.Group();
  peopleGroup.add(skiers.mesh, boarders.mesh, blobs);
  group.add(peopleGroup, sitSki.mesh, sitBoard.mesh, tbars.mesh, ts.mesh);
  const bubblesBySeats = new Map();
  const bubbleCrowd = (seats) => {
    if (!bubblesBySeats.has(seats)) {
      const c = new Crowd(bubbleGeo(seats), 600, BUBBLE_MAT);
      c.mesh.renderOrder = 2; // after the riders, so they show through the tint
      bubblesBySeats.set(seats, c);
      group.add(c.mesh);
    }
    return bubblesBySeats.get(seats);
  };
  const chairCrowd = (seats) => {
    if (!chairsBySeats.has(seats)) {
      const c = new Crowd(chairGeo(seats), 1500, PLAIN_MAT);
      chairsBySeats.set(seats, c);
      group.add(c.mesh);
    }
    return chairsBySeats.get(seats);
  };

  // --- skiers ---
  function chooseRun(options, ability) {
    // options: [{pc, s}], weighted by how much this skier likes the rating
    const w = options.map((o) => (ABILITY[ability].w[o.pc.diff] ?? 0.3) * (o.pc.gladed ? 0.35 : 1));
    return pickW(options, w);
  }
  const allStarts = pieces.map((pc) => ({ pc, s: 0 }));
  function randomStart(ability) {
    // anywhere on the mountain, weighted by trail length so long runs get more people
    const w = pieces.map((pc) => pc.len * (ABILITY[ability].w[pc.diff] ?? 0.3) * (pc.gladed ? 0.35 : 1));
    const pc = pickW(pieces, w);
    return { pc, s: R(0, pc.len - 30) };
  }
  const units = [];
  const people = [];
  function newPerson(kid, ability, lead) {
    const board = !kid && rnd() < BOARD_P || kid && rnd() < 0.12;
    const A = ABILITY[ability];
    const p = {
      look: newLook(kid), board, kid,
      size: kid ? R(0.58, 0.72) : R(0.92, 1.06),
      // the line: lane bias across the trail, turn size and rhythm
      bias: R(-0.45, 0.45),
      // half-width of the turns in metres (some ski almost straight)
      amp: rnd() < 0.12 ? R(0.3, 1) : board ? R(3, 7) : R(1.8, 5.5),
      period: R(...A.period) * (board ? 1.35 : 1),
      phase: R(0, Math.PI * 2),
      gap: lead ? 0 : R(5, 11),
      last: null, off: new THREE.Vector2(), lean: 0, lat: 0,
    };
    people.push(p);
    return p;
  }
  function newUnit() {
    const isGroup = rnd() < GROUP_P;
    const ability = isGroup ? (rnd() < 0.5 ? 'beginner' : 'intermediate')
      : pickW(['beginner', 'intermediate', 'advanced'], [0.22, 0.46, 0.32]);
    const u = {
      ability, members: [],
      vBase: R(...ABILITY[ability].v), v: 0,
      state: 'ski', timer: 0, restSide: 0, restAmt: 0,
      vis: 0, hist: [], histT: 0, pc: null, s: 0,
    };
    u.members.push(newPerson(false, ability, true));
    if (isGroup) {
      const n = rnd() < 0.65 ? 1 : 2;
      const family = rnd() < 0.6;
      for (let k = 0; k < n; k++) u.members.push(newPerson(family, ability, false));
      u.members.slice(1).forEach((m, k) => { m.gap *= k + 1; });
    }
    const st = randomStart(ability);
    u.pc = st.pc; u.s = st.s; u.v = u.vBase * 0.7;
    u.vis = 1;
    units.push(u);
    return u;
  }
  for (let i = 0; i < nUnits; i++) newUnit();
  // Stagger so not everyone rests or reaches a bottom at once.
  for (const u of units) u.timer = R(0, 40);

  function endOfRun(u) {
    // Flow onto a connected trail, or go ride a lift (vanish, reappear near its top).
    const pc = u.pc;
    const opts = pc.next.slice();
    const liftP = pc.lifts.length ? (opts.length ? 0.45 : 1) : 0;
    if (rnd() < liftP) {
      const L = pick(pc.lifts);
      u.state = 'fadeout'; u.after = { lift: L, wait: R(25, 70) };
      return;
    }
    const nxt = opts.length ? chooseRun(opts, u.ability) : null;
    if (nxt) { u.pc = nxt.pc; u.s = nxt.s; return; }
    u.state = 'fadeout'; u.after = { lift: null, wait: R(5, 30) };
  }
  function respawn(u) {
    const L = u.after?.lift;
    let st = null;
    if (L && L.starts.length) st = chooseRun(L.starts, u.ability);
    // Otherwise come off some lift's top station, so nobody pops up in the middle of a trail.
    if (!st) { const Ls = liftInfo.filter((l) => l.starts.length); if (Ls.length) st = chooseRun(pick(Ls).starts, u.ability); }
    if (!st) st = randomStart(u.ability);
    u.pc = st.pc; u.s = st.s; u.v = 1;
    u.hist.length = 0;
    u.state = 'fadein';
    for (const m of u.members) { m.last = null; m.off.set(0, 0); }
  }

  const HIST_DT = 0.1, HIST_N = 60;
  function stepUnit(u, dt) {
    if (u.state === 'away') {
      u.timer -= dt;
      if (u.timer <= 0) respawn(u);
      return;
    }
    if (u.state === 'fadeout') {
      // The leader fades at the bottom; followers keep coming and fade as they get there.
      u.vis = Math.max(0, u.vis - dt / 0.6);
      u.fadeT = (u.fadeT || 0) + dt;
      const tail = u.members.length > 1 ? Math.max(...u.members.map((m) => m.gap)) / Math.max(3, u.vBase) + 1 : 0;
      if (u.vis <= 0 && u.fadeT > tail + 0.6) { u.state = 'away'; u.timer = u.after.wait; u.fadeT = 0; }
    } else if (u.state === 'fadein') {
      u.vis = Math.min(1, u.vis + dt / 0.6);
      if (u.vis >= 1) u.state = 'ski';
    }
    const here = sample(u.pc, u.s, tmpS);
    // Speed follows the slope: crawl on flats, let it run on the steeps.
    const grade = Math.max(0, here.grade);
    let target = u.vBase * THREE.MathUtils.clamp(0.5 + grade * 2.2, 0.5, 1.2);
    if (u.ability === 'beginner') target = Math.min(target, u.vBase * (grade > 0.35 ? 0.7 : 1));
    u.timer -= dt;
    if (u.state === 'ski' && u.timer <= 0) {
      // Now and then pull over to the side for a breather.
      if (rnd() < 0.35 && u.s < u.pc.len - 80) {
        u.state = 'rest'; u.timer = R(5, 28);
        u.restSide = rnd() < 0.5 ? -1 : 1;
      } else u.timer = R(15, 60);
    }
    if (u.state === 'rest') {
      target = 0;
      u.restAmt = Math.min(1, u.restAmt + dt / 3);
      if (u.timer <= 0) { u.state = 'ski'; u.timer = R(20, 70); }
    } else u.restAmt = Math.max(0, u.restAmt - dt / 4);
    const acc = target > u.v ? 1.6 : 2.5;
    u.v += THREE.MathUtils.clamp(target - u.v, -acc * dt, acc * dt);
    u.s += u.v * dt;
    if (u.s >= u.pc.len - 2 && u.state !== 'fadeout' && u.state !== 'away') endOfRun(u);
    u.s = Math.min(u.s, u.pc.len);
    // History of the leader's place on the trails, for the followers.
    u.histT += dt;
    while (u.histT >= HIST_DT) {
      u.histT -= HIST_DT;
      u.hist.unshift({ pc: u.pc, s: u.s, v: u.v });
      if (u.hist.length > HIST_N) u.hist.pop();
    }
  }

  // Pose matrices.
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(0, 0, 0, 'YXZ');
  const pos = new THREE.Vector3(), scl = new THREE.Vector3(), nrm = new THREE.Vector3();
  const tmpS = {}, tmpP = {}, qYaw = new THREE.Quaternion();
  const UPV = new THREE.Vector3(0, 1, 0);

  function drawPerson(u, p, dt, showFig) {
    let pc = u.pc, s = u.s, v = u.v;
    if (p.gap) {
      // Followers trail the leader by a second or two, keeping a gap when it stops.
      const k = Math.min(u.hist.length - 1, Math.round((p.gap / Math.max(3, u.vBase)) / HIST_DT));
      if (k >= 0 && u.hist[k]) { ({ pc, s, v } = u.hist[k]); }
      if (pc === u.pc && u.state !== 'fadeout') s = Math.min(s, u.s - p.gap);
      s = Math.max(0, s);
    }
    const c = sample(pc, s, tmpP);
    const hw = pc.halfW * (pc.gladed ? 0.6 : 1);
    // Turns: a sideways wave whose size and rhythm are this person's own. Resting skiers
    // drift to the edge and stand still.
    const moving = Math.min(1, v / 2);
    p.phase += dt * (Math.PI * 2 / p.period) * moving;
    const rest = u.restAmt;
    // Turn width is limited by speed, so slow skiers make small turns instead of zig-zagging sideways.
    const A = Math.min(p.amp, hw * 0.55, 0.55 * Math.max(v, 0.5) * p.period / (Math.PI * 2));
    p.A = (p.A ?? A) + (A - (p.A ?? A)) * Math.min(1, dt * 0.8);
    const latT = (p.bias * (1 - rest) + u.restSide * 0.72 * rest) * hw + Math.sin(p.phase) * p.A * (1 - rest);
    const lat = THREE.MathUtils.clamp(latT, -hw + 2, hw - 2);
    const dLat = (lat - p.lat) / Math.max(dt, 1e-3);
    p.lat = lat;
    // right-hand normal of the tangent
    const nx = -c.tz, nz = c.tx;
    let x = c.x + nx * lat, z = c.z + nz * lat;
    // Smooth any jump (switching trails, catching up to the history) over about a second.
    if (p.last) {
      const jx = p.last.x - (x + p.off.x), jz = p.last.z - (z + p.off.y); // jump not already covered by the offset
      if (jx * jx + jz * jz > 9) p.off.set(p.off.x + jx, p.off.y + jz);
    }
    const decay = Math.exp(-dt * 2.5);
    p.off.multiplyScalar(decay);
    x += p.off.x; z += p.off.y;
    p.last = { x, z };
    // heading: along the trail, plus the turn's sideways motion
    const fwd = Math.max(v, 0.5);
    const dir = Math.atan2(c.tx * fwd + nx * dLat * 0.9, c.tz * fwd + nz * dLat * 0.9);
    if (p.yaw == null) p.yaw = dir;
    let dy = Math.atan2(Math.sin(dir - p.yaw), Math.cos(dir - p.yaw));
    p.yaw += dy * Math.min(1, dt * (v > 0.5 ? 8 : 1.5));
    // lean into the turn (centripetal), a lot for boarders' heel/toe carves
    const accel = -Math.sin(p.phase) * p.A * (Math.PI * 2 / p.period) ** 2;
    const leanT = THREE.MathUtils.clamp(Math.atan(accel / 9.8) * 0.6 * moving * (1 - rest), -0.45, 0.45);
    p.lean += (leanT - p.lean) * Math.min(1, dt * 6);
    if (!showFig) return;
    const vis = !(p.gap && u.state === 'fadeout') ? u.vis
      : pc === u.pc ? THREE.MathUtils.clamp((pc.len - s - 1) / 4, 0, 1) : 1;
    p.x = x; p.z = z; p.sc = S * p.size * vis * boost;
    if (p.sc > 0.01) drawList.push(p);
  }
  // Keep people from passing through each other: anyone closer than their two "personal
  // space" radii is nudged apart. The nudge goes into the smoothing offset, so it eases
  // in and out instead of jerking, and repeats each frame while they're still close.
  const drawList = [];
  const sepGrid = new Map();
  function separate(dt) {
    const CELL = 10;
    sepGrid.clear();
    for (const p of drawList) {
      p.r = 0.95 * p.sc; // ~1.9 m for an adult at 2x: skis, poles and elbows clear
      const k = Math.floor(p.x / CELL) * 73856093 ^ Math.floor(p.z / CELL) * 19349663;
      let b = sepGrid.get(k);
      if (!b) sepGrid.set(k, (b = []));
      b.push(p);
    }
    for (let iter = 0; iter < 2; iter++) {
      for (const p of drawList) {
        const cx = Math.floor(p.x / CELL), cz = Math.floor(p.z / CELL);
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
          const cell = sepGrid.get((cx + a) * 73856093 ^ (cz + b) * 19349663);
          if (!cell) continue;
          for (const o of cell) {
            if (o === p) continue;
            let dx = p.x - o.x, dz = p.z - o.z;
            const min = p.r + o.r, d2 = dx * dx + dz * dz;
            if (d2 >= min * min) continue;
            let d = Math.sqrt(d2);
            if (d < 1e-3) { dx = Math.sin(p.phase); dz = Math.cos(p.phase); d = 1; } // exactly stacked
            const push = (min - d) / 2;
            dx /= d; dz /= d;
            p.x += dx * push; p.z += dz * push;
            o.x -= dx * push; o.z -= dz * push;
            p.off.x += dx * push; p.off.y += dz * push;
            o.off.x -= dx * push; o.off.y -= dz * push;
          }
        }
      }
    }
    for (const p of drawList) p.last = { x: p.x, z: p.z };
  }
  function emitPerson(p) {
    const x = p.x, z = p.z, sc = p.sc;
    const y = groundY(x, z);
    // Pitch: most of the (stretched) slope, so skis sit on the snow; skiers stand roughly square to it.
    const ahead = 3;
    const ys = groundY(x + Math.sin(p.yaw) * ahead, z + Math.cos(p.yaw) * ahead);
    const pitch = Math.atan2(y - ys, ahead) * 0.85;
    const sideLean = p.board ? p.lean * 1.2 : p.lean;
    e.set(pitch, p.yaw, sideLean); // roll toward the inside of the turn
    m4.compose(pos.set(x, y + 0.05, z), q.setFromEuler(e), scl.set(sc, sc, sc));
    (p.board ? boarders : skiers).push(m4, p.look);
    // shadow, tilted to the ground
    const gx = groundY(x + 1, z) - groundY(x - 1, z), gz = groundY(x, z + 1) - groundY(x, z - 1);
    nrm.set(-gx / 2, 1, -gz / 2).normalize();
    q.setFromUnitVectors(UPV, nrm).multiply(qYaw.setFromAxisAngle(UPV, p.yaw)); // lie on the slope, long along the skis
    const bs = sc * (p.board ? 1.1 : 0.95);
    m4.compose(pos.set(x, y + 0.12, z), q, scl.set(bs * (p.board ? 0.7 : 1), bs, bs * 1.7));
    blobs.setMatrixAt(nBlob++, m4);
  }
  let nBlob = 0;
  let boost = 1;

  // --- lifts: chairs, T-bars and carpets -------------------------------------------------
  let liftsRef = null;
  let lines = [];
  const SEAT_LOOK = [];
  function polyLen(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += pts[i].distanceTo(pts[i - 1]); return L; }
  function buildLines() {
    liftsRef = world.lifts;
    const old = lines;
    lines = [];
    for (const L of world.lifts) {
      const kind = L.type;
      if (kind === 'magic_carpet') {
        const pts = L.cable.map((p) => p.clone());
        const len = polyLen(pts);
        if (len < 8) continue;
        lines.push({ kind, L, pts, len, speed: 0.9, gap: CARPET_GAP, cars: [] });
        continue;
      }
      if (!L.cable?.up) continue;
      // One loop: up the "up" cable, round the top wheel, down the other, round the bottom wheel.
      const up = L.cable.up, down = L.cable.down.slice().reverse();
      const loop = [...up.map((p) => p.clone()), ...down.map((p) => p.clone())];
      loop.push(up[0].clone());
      const cum = [0];
      for (let i = 1; i < loop.length; i++) cum.push(cum[i - 1] + loop[i].distanceTo(loop[i - 1]));
      const upLen = cum[up.length - 1];
      const fast = /express|six|quantum/i.test(L.name || '');
      const seats = Number(L.seats) || 4;
      const line = { kind, L, loop, cum, len: cum[cum.length - 1], upLen, seats,
        bubble: kind === 'chair_lift' && BUBBLE_LIFTS.test(L.name || ''),
        speed: kind === 't-bar' ? 2.4 : fast ? 5 : 2.3, gap: kind === 't-bar' ? TBAR_GAP : CHAIR_GAP, cars: [] };
      lines.push(line);
    }
    // Cars along each line; keep their places (and riders) if this is a rebuild for a new
    // mountain height.
    for (const ln of lines) {
      const prev = old.find((o) => o.L.name === ln.L.name && o.kind === ln.kind);
      if (prev) { ln.cars = prev.cars; ln.t = prev.t; continue; }
      const n = Math.max(1, Math.floor(ln.len / ln.gap));
      ln.t = 0;
      for (let i = 0; i < n; i++) {
        const car = { u: (i / n) * ln.len, riders: [] };
        loadCar(ln, car, ln.kind !== 'magic_carpet' && car.u > ln.upLen);
        ln.cars.push(car);
      }
    }
  }
  function loadCar(ln, car, goingDown) {
    car.riders = [];
    car.keepOpen = rnd() < 0.15;
    if (ln.kind === 'magic_carpet') {
      if (rnd() < 0.8) car.riders.push({ look: newLook(rnd() < 0.7), board: false, kid: true });
      car.riders.forEach((r) => { r.size = r.look.kid ? R(0.55, 0.7) : 1; r.dx = R(-0.4, 0.4); });
      return;
    }
    const seats = ln.kind === 't-bar' ? 2 : ln.seats;
    let n = 0;
    if (goingDown) n = 0; // everyone skis down; chairs come back empty
    else if (rnd() > 0.22) n = 1 + Math.floor(rnd() ** 1.4 * seats);
    n = Math.min(n, seats);
    // A party sits together, sometimes leaving a gap seat.
    const free = [...Array(seats).keys()];
    let start = Math.floor(rnd() * (seats - n + 1));
    for (let k = 0; k < n; k++) {
      const kid = rnd() < 0.15;
      car.riders.push({ look: newLook(kid), kid, board: rnd() < BOARD_P, seat: free[start + k],
        size: kid ? R(0.6, 0.72) : R(0.92, 1.05), turn: R(-0.25, 0.25) });
    }
  }
  function loopPoint(ln, u, out) {
    // position and travel direction at loop distance u
    u = ((u % ln.len) + ln.len) % ln.len;
    let lo = 0, hi = ln.cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ln.cum[m] <= u) lo = m; else hi = m; }
    const a = ln.loop[lo], b = ln.loop[lo + 1];
    const f = (u - ln.cum[lo]) / Math.max(1e-6, ln.cum[lo + 1] - ln.cum[lo]);
    out.p.lerpVectors(a, b, f);
    out.d.subVectors(b, a).setY(0).normalize();
    return out;
  }
  const lp = { p: new THREE.Vector3(), d: new THREE.Vector3() };
  const mBub = new THREE.Matrix4(), mRot = new THREE.Matrix4();
  function stepLifts(dt, showRiders) {
    if (world.lifts !== liftsRef) buildLines();
    for (const c of chairsBySeats.values()) c.begin();
    for (const c of bubblesBySeats.values()) c.begin();
    sitSki.begin(); sitBoard.begin(); tbars.begin(); ts.begin();
    for (const ln of lines) {
      if (ln.kind === 'magic_carpet') { stepCarpet(ln, dt, showRiders); continue; }
      const crowd = ln.kind === 'chair_lift' ? chairCrowd(ln.seats) : null;
      const bubbles = ln.bubble ? bubbleCrowd(ln.seats) : null;
      for (const car of ln.cars) {
        const before = car.u;
        car.u = (car.u + ln.speed * dt) % ln.len;
        // Unload at the top wheel, load at the bottom.
        if (before < ln.upLen && car.u >= ln.upLen) loadCar(ln, car, true);
        if (car.u < before) loadCar(ln, car, false);
        loopPoint(ln, car.u, lp);
        const yaw = Math.atan2(lp.d.x, lp.d.z);
        if (crowd) {
          // The chair hangs 2.3 m (life size) under the grip; keep it clear of the snow.
          const hang = 2.3 * S;
          const gy = groundY(lp.p.x, lp.p.z);
          const gripY = Math.max(lp.p.y, gy + hang + 1.0 * S); // seat never closer than ~2 m to the snow
          q.setFromAxisAngle(UPV, yaw);
          m4.compose(pos.set(lp.p.x, gripY, lp.p.z), q, scl.set(S, S, S));
          crowd.push(m4);
          if (bubbles) {
            // Riders pull the bubble down once clear of the bottom station and lift it again
            // before the top; a few parties leave it up. Empty chairs ride with it open.
            const onUp = car.u < ln.upLen;
            const closed = onUp && car.riders.length && !car.keepOpen && car.u > 30 && car.u < ln.upLen - 35;
            const goal = closed ? 0 : BUBBLE_OPEN;
            if (car.bAng == null) car.bAng = goal;
            car.bAng += THREE.MathUtils.clamp(goal - car.bAng, -1.4 * dt, 1.4 * dt);
            mBub.makeTranslation(BUBBLE_HINGE.x, BUBBLE_HINGE.y, BUBBLE_HINGE.z).multiply(mRot.makeRotationX(car.bAng));
            bubbles.push(mBub.premultiply(m4));
          }
          if (!showRiders) continue;
          for (const r of car.riders) {
            const sx = (r.seat - (ln.seats - 1) / 2) * 0.68 * S;
            const rx = lp.p.x + Math.cos(yaw) * sx, rz = lp.p.z - Math.sin(yaw) * sx;
            q.setFromAxisAngle(UPV, yaw + r.turn * 0.3);
            const sc = S * r.size; // true size: they sit in chairs that don't grow
            m4.compose(pos.set(rx, gripY - hang + 0.05 * S, rz), q, scl.set(sc, sc, sc));
            (r.board ? sitBoard : sitSki).push(m4, r.look);
          }
        } else {
          // T-bar: rod from the cable down to about hip height; riders standing and being pulled.
          const gy = groundY(lp.p.x, lp.p.z);
          const onUp = car.u < ln.upLen;
          const tY = onUp ? gy + 0.95 * S : Math.max(gy + 2.2 * S, lp.p.y - 2.2 * S);
          const rod = Math.max(0.5, lp.p.y - tY);
          q.setFromAxisAngle(UPV, yaw);
          m4.compose(pos.set(lp.p.x, lp.p.y, lp.p.z), q, scl.set(S, rod, S));
          tbars.push(m4);
          m4.compose(pos.set(lp.p.x, tY, lp.p.z), q, scl.set(S, S, S));
          ts.push(m4);
          if (!showRiders || !onUp) continue;
          for (const r of car.riders) {
            const sx = (r.seat ? 0.32 : -0.32) * S;
            const rx = lp.p.x + Math.cos(yaw) * sx, rz = lp.p.z - Math.sin(yaw) * sx;
            const y = groundY(rx, rz);
            const sc = S * r.size;
            const ys = groundY(rx + Math.sin(yaw) * 3, rz + Math.cos(yaw) * 3);
            e.set(Math.atan2(y - ys, 3) * 0.85 - 0.12, yaw, 0); // on the slope, leaning back on the T
            m4.compose(pos.set(rx, y + 0.05, rz), q.setFromEuler(e), scl.set(sc, sc, sc));
            (r.board ? boarders : skiers).push(m4, r.look);
          }
        }
      }
    }
    for (const c of chairsBySeats.values()) c.end();
    for (const c of bubblesBySeats.values()) c.end();
    sitSki.end(); sitBoard.end(); tbars.end(); ts.end();
  }
  function stepCarpet(ln, dt, showRiders) {
    for (const car of ln.cars) {
      const before = car.u;
      car.u = (car.u + ln.speed * dt) % ln.len;
      if (car.u < before) loadCar(ln, car, false);
      if (!showRiders) continue;
      // along the belt polyline
      let u = car.u, i = 0;
      while (i < ln.pts.length - 2 && u > ln.pts[i].distanceTo(ln.pts[i + 1])) { u -= ln.pts[i].distanceTo(ln.pts[i + 1]); i++; }
      const a = ln.pts[i], b = ln.pts[i + 1];
      const f = Math.min(1, u / Math.max(1e-6, a.distanceTo(b)));
      const x = a.x + (b.x - a.x) * f, z = a.z + (b.z - a.z) * f, beltY = a.y + (b.y - a.y) * f + 1.1;
      const yaw = Math.atan2(b.x - a.x, b.z - a.z);
      for (const r of car.riders) {
        const sc = S * r.size;
        const rx = x + Math.cos(yaw) * r.dx, rz = z - Math.sin(yaw) * r.dx;
        // fade in and out at the ends so people don't pop
        const k = Math.min(1, car.u / 3, (ln.len - car.u) / 3);
        m4.compose(pos.set(rx, beltY + 0.05, rz), q.setFromAxisAngle(UPV, yaw), scl.set(sc * k, sc * k, sc * k));
        skiers.push(m4, r.look);
      }
    }
  }

  // --- frame ---
  function update(dt) {
    dt = Math.min(dt, 0.1);
    const camDist = camera.position.distanceTo(controls.target);
    const show = camDist < HIDE_DIST && group.visible;
    peopleGroup.visible = show;
    const pxPerM = innerHeight / (2 * camDist * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    boost = THREE.MathUtils.clamp(MIN_PX / (1.75 * S * pxPerM), 1, MAX_BOOST);
    skiers.begin(); boarders.begin();
    nBlob = 0;
    drawList.length = 0;
    for (const u of units) {
      stepUnit(u, dt);
      if (u.state === 'away') continue;
      for (const p of u.members) drawPerson(u, p, dt, show);
    }
    if (show) {
      separate(dt);
      for (const p of drawList) emitPerson(p);
    }
    stepLifts(dt, show);
    skiers.end(); boarders.end();
    blobs.count = nBlob;
    blobs.instanceMatrix.needsUpdate = true;
    sitSki.mesh.visible = sitBoard.mesh.visible = show;
  }

  return {
    group, update, units, pieces,
    get lines() { return lines; }, // lift lines and their chairs (for debugging and screenshots)
    get count() { return people.length; },
    setVisible(on) { group.visible = on; },
  };
}
