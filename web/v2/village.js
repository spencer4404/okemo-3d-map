// Villages for the v2 board: houses, condos and base lodges from real footprints, snowy village
// roads, a few cars pottering along them, and names for the base areas.
// Footprints, roads and places come from prep/prep_village.py (Overture Maps) via prep_v2.py,
// which puts them in scene.json as local metres (x east, z south).
//
// Scale: the ground is life size but props are PROP_SCALE x life (scale.js), so people read next
// to the pines. Buildings sit on their real spots, so a footprint only grows as far as the gap
// to its neighbours allows (up to FOOTPRINT_MAX); heights take HEIGHT_SCALE.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { PROP_SCALE } from './scale.js';

const FOOTPRINT_MAX = 1.4;              // most a footprint is widened (condo rows are tight)
const HEIGHT_SCALE = PROP_SCALE * 0.8;  // GUESS: a touch under 2x, so tall footprints don't turn into towers
const ROAD_SCALE = 1.4;                 // roads a bit wider than life so 2x cars fit
const CAR_COUNT = 36;

// Stylized palette: warm wood, painted clapboard and barn red, with snow on every roof.
const WALLS = ['#8b5a3c', '#a0522d', '#6f4e37', '#c9b28f', '#e8dcc2', '#7a8b99', '#5d7052', '#9c3d34',
  '#d8cfc0', '#b7895b', '#4e6a7d', '#c4a484', '#3f6e5a', '#e3c565', '#b4c7d6', '#8e4f6a', '#d98e5a',
  '#f0e6d2', '#5b4a6b'];
const ROOFS = ['#3b3f46', '#7a2e2a', '#2f4f3f', '#4a3b30', '#5a6a7a', '#6b2f2f', '#1f4e79', '#8a5a2b'];
const STONE = '#8d8a84', SNOW = '#f7fafc', TRIM = '#f1ece2';
const CARS = ['#c0392b', '#2e86c1', '#f4f6f7', '#1c2833', '#7f8c8d', '#d4ac0d', '#196f3d', '#784212'];

// Little seeded random generator, so the village looks the same on every load.
function rand(seed) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length) % arr.length];

function paint(geo, hex) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  g.deleteAttribute('uv');
  const c = new THREE.Color(hex), n = g.attributes.position.count, a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) a.set([c.r, c.g, c.b], i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  if (g.attributes.normal) g.deleteAttribute('normal');
  return g;
}

// --- footprint geometry helpers ------------------------------------------------------------
function area(fp) {
  let a = 0;
  for (let i = 0; i < fp.length; i++) { const [x1, z1] = fp[i], [x2, z2] = fp[(i + 1) % fp.length]; a += x1 * z2 - x2 * z1; }
  return a / 2;
}
function hull(pts) {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (const q of p.reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
// Smallest rotated rectangle around a footprint: centre, length (long side), width, angle of the long side.
function minRect(fp) {
  const h = hull(fp);
  let best = null;
  for (let i = 0; i < h.length; i++) {
    const [x1, z1] = h[i], [x2, z2] = h[(i + 1) % h.length];
    const a = Math.atan2(z2 - z1, x2 - x1), c = Math.cos(a), s = Math.sin(a);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, z] of h) {
      const u = x * c + z * s, v = -x * s + z * c;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const ar = (u1 - u0) * (v1 - v0);
    if (!best || ar < best.area) {
      const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
      best = { area: ar, cx: uc * c - vc * s, cz: uc * s + vc * c, len: u1 - u0, wid: v1 - v0, ang: a };
    }
  }
  if (best.wid > best.len) { [best.len, best.wid] = [best.wid, best.len]; best.ang += Math.PI / 2; }
  return best;
}

// --- one building ----------------------------------------------------------------------------
// A pitched-roof building on a rotated rectangle, in its own frame (x = long side, y up, z across):
// stone foundation, painted walls, gable ends, coloured roof slabs with a snow layer on top.
function gabledParts(len, wid, wallH, base, r, opts = {}) {
  const parts = [];
  const wall = opts.wall || pick(r, WALLS), roof = opts.roof || pick(r, ROOFS);
  const ov = 0.7 * PROP_SCALE;                 // eave overhang
  const rh = wid * (opts.pitch || (0.32 + r() * 0.2)); // roof rise
  parts.push(paint(new THREE.BoxGeometry(len * 1.02, base + 0.8, wid * 1.02).translate(0, (0.8 - base) / 2, 0), STONE));
  parts.push(paint(new THREE.BoxGeometry(len, wallH, wid).translate(0, wallH / 2, 0), wall));
  const tri = new THREE.Shape([new THREE.Vector2(-wid / 2, 0), new THREE.Vector2(wid / 2, 0), new THREE.Vector2(0, rh)]);
  parts.push(paint(new THREE.ExtrudeGeometry(tri, { depth: len, bevelEnabled: false })
    .rotateY(Math.PI / 2).translate(-len / 2, wallH, 0), wall));
  const half = wid / 2 + ov, pitch = Math.atan2(rh, wid / 2), slope = half / Math.cos(pitch);
  for (const s of [1, -1]) {
    for (const [hex, th, lift] of [[roof, 0.7, 0], [SNOW, 0.55, 0.55]]) {
      const n = new THREE.Vector3(0, Math.cos(pitch), s * Math.sin(pitch));
      const mid = new THREE.Vector3(0, wallH + rh - (rh * (half / 2)) / (wid / 2), s * half / 2)
        .addScaledVector(n, th / 2 + lift);
      parts.push(paint(new THREE.BoxGeometry(len + 2 * ov - lift, th, slope).rotateX(s * pitch)
        .translate(mid.x, mid.y, mid.z), hex));
    }
  }
  if (opts.chimney) {
    const cw = 0.75 * PROP_SCALE, ch = rh + 1.6 * PROP_SCALE, cx = len * (r() < 0.5 ? 0.3 : -0.3), cz = wid * 0.18;
    parts.push(paint(new THREE.BoxGeometry(cw, ch, cw).translate(cx, wallH + ch / 2, cz), STONE));
    parts.push(paint(new THREE.BoxGeometry(cw * 1.25, 0.5, cw * 1.25).translate(cx, wallH + ch + 0.25, cz), SNOW));
  }
  return parts;
}

// A big irregular building (base lodges, hotels): its real outline extruded, a flat snowy roof
// with a coloured fascia, in world coordinates around (0, 0, 0) = centroid at floor level.
function flatParts(ring, wallH, base, r) {
  const shape = new THREE.Shape(ring.map(([x, z]) => new THREE.Vector2(x, -z)));
  const ext = (dep, sc = 1) => new THREE.ExtrudeGeometry(sc === 1 ? shape
    : new THREE.Shape(ring.map(([x, z]) => new THREE.Vector2(x * sc, -z * sc))), { depth: dep, bevelEnabled: false })
    .rotateX(-Math.PI / 2);
  const parts = [];
  parts.push(paint(ext(base + 0.8).translate(0, -base, 0), STONE));
  parts.push(paint(ext(wallH).translate(0, 0, 0), pick(r, WALLS)));
  parts.push(paint(ext(0.9, 1.03).translate(0, wallH, 0), pick(r, ROOFS)));
  parts.push(paint(ext(0.6, 1.0).translate(0, wallH + 0.9, 0), SNOW));
  return parts;
}

// A generic clock tower (Okemo's main base is the Clock Tower base): square tower, clock faces, spire.
function clockTowerParts(h) {
  const w = 3.2 * PROP_SCALE, parts = [];
  parts.push(paint(new THREE.BoxGeometry(w, h, w).translate(0, h / 2, 0), '#e8dcc2'));
  parts.push(paint(new THREE.BoxGeometry(w * 1.15, 0.6, w * 1.15).translate(0, h - 4.5 * PROP_SCALE, 0), TRIM));
  for (let k = 0; k < 4; k++) {
    const face = new THREE.CylinderGeometry(w * 0.34, w * 0.34, 0.3, 20).rotateX(Math.PI / 2)
      .translate(0, h - 2.4 * PROP_SCALE, w / 2 + 0.15).rotateY(k * Math.PI / 2);
    parts.push(paint(face, '#fdfdf8'));
    const cy = h - 2.4 * PROP_SCALE, fz = w / 2 + 0.35;
    // ten past ten: minute hand up-right, hour hand up-left, and four hour marks
    const minute = new THREE.BoxGeometry(0.22, w * 0.28, 0.15).translate(0, w * 0.13, 0).rotateZ(-Math.PI / 3);
    const hour = new THREE.BoxGeometry(0.3, w * 0.18, 0.15).translate(0, w * 0.08, 0).rotateZ(Math.PI / 3);
    for (const g of [minute, hour]) parts.push(paint(g.translate(0, cy, fz).rotateY(k * Math.PI / 2), '#1c2833'));
    for (let t = 0; t < 4; t++) {
      const mark = new THREE.BoxGeometry(0.25, w * 0.06, 0.12).translate(0, w * 0.28, 0).rotateZ(t * Math.PI / 2);
      parts.push(paint(mark.translate(0, cy, fz - 0.05).rotateY(k * Math.PI / 2), '#1c2833'));
    }
  }
  parts.push(paint(new THREE.ConeGeometry(w * 0.82, 4.5 * PROP_SCALE, 4).rotateY(Math.PI / 4).translate(0, h + 2.25 * PROP_SCALE, 0), '#2f4f3f'));
  parts.push(paint(new THREE.ConeGeometry(w * 0.84, 1.6 * PROP_SCALE, 4).rotateY(Math.PI / 4).translate(0, h + 3.9 * PROP_SCALE, 0), SNOW));
  return parts;
}

export function createVillage({ scene, sceneData, groundY }) {
  const B = sceneData.buildings || [], R = sceneData.roads || [];
  const group = new THREE.Group();
  group.name = 'village';
  scene.add(group);

  // Pre-compute footprints: rectangle, real height, kind and how much room there is to grow.
  const recs = B.map((b, i) => {
    const fp = b.fp;
    const ar = Math.abs(area(fp));
    const rect = minRect(fp);
    const cx = fp.reduce((s, p) => s + p[0], 0) / fp.length, cz = fp.reduce((s, p) => s + p[1], 0) / fp.length;
    let h = b.h || (b.floors ? b.floors * 3.2 + 2 : ar < 150 ? 6 : ar < 400 ? 8 : 10.5);
    h = THREE.MathUtils.clamp(h, 4, 24);
    const rectness = ar / Math.max(rect.area, 1);
    const flat = ar > 700 && rectness < 0.78;
    return { b, i, fp, ar, rect, cx, cz, h, flat, r: 0.5 * Math.hypot(rect.len, rect.wid), grow: FOOTPRINT_MAX };
  });
  // Grow footprints only into free space: nearest neighbours via a coarse grid.
  {
    const cell = 60, grid = new Map(), key = (x, z) => `${Math.floor(x / cell)},${Math.floor(z / cell)}`;
    for (const a of recs) { const k = key(a.cx, a.cz); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(a); }
    for (const a of recs) {
      const gx = Math.floor(a.cx / cell), gz = Math.floor(a.cz / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        for (const o of grid.get(`${gx + dx},${gz + dz}`) || []) {
          if (o === a) continue;
          const d = Math.hypot(o.cx - a.cx, o.cz - a.cz);
          a.grow = Math.min(a.grow, Math.max(1, (0.92 * d) / (a.r + o.r)));
        }
      }
    }
  }

  // Keep clear of lift terminals: small buildings in the way go, big ones don't grow.
  const ends = (sceneData.lifts || []).filter((l) => l.type !== 'magic_carpet' && l.path.length > 1)
    .flatMap((l) => [l.path[0], l.path[l.path.length - 1]]);
  for (const a of recs) {
    for (const [ex, ez] of ends) {
      const d = Math.hypot(a.rect.cx - ex, a.rect.cz - ez);
      if (d < a.r * a.grow + 22) {
        if (a.ar < 300) a.skip = true;
        else a.grow = Math.max(1, Math.min(a.grow, (d - 22) / a.r));
      }
    }
  }
  const shown = recs.filter((a) => !a.skip);

  // Is (x, z) under a (grown) building or within `margin` of one? Used to keep pines off roofs.
  const blockGrid = new Map(), BC = 40;
  for (const a of shown) {
    const rr = a.r * a.grow + 12;
    for (let gx = Math.floor((a.rect.cx - rr) / BC); gx <= Math.floor((a.rect.cx + rr) / BC); gx++) {
      for (let gz = Math.floor((a.rect.cz - rr) / BC); gz <= Math.floor((a.rect.cz + rr) / BC); gz++) {
        const k = gx + ',' + gz;
        if (!blockGrid.has(k)) blockGrid.set(k, []);
        blockGrid.get(k).push(a);
      }
    }
  }
  function blocked(x, z, margin = 5) {
    for (const a of blockGrid.get(Math.floor(x / BC) + ',' + Math.floor(z / BC)) || []) {
      const c = Math.cos(a.rect.ang), s = Math.sin(a.rect.ang), dx = x - a.rect.cx, dz = z - a.rect.cz;
      const u = Math.abs(dx * c + dz * s), v = Math.abs(-dx * s + dz * c);
      const g = a.flat ? a.grow : a.grow; // flat buildings: their rectangle is a safe outer bound
      if (u < (a.rect.len * g) / 2 + margin && v < (Math.max(a.rect.wid * g, 4)) / 2 + margin) return true;
    }
    return false;
  }

  // Lit windows: one instanced pane mesh for the whole village.
  const paneGeo = new THREE.PlaneGeometry(1, 1);
  const panes = [];

  const bMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const roadMat = new THREE.MeshLambertMaterial({ color: '#8f979f', polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
  const bankMat = new THREE.MeshLambertMaterial({ color: '#f3f7fa', polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const lineMat = new THREE.MeshBasicMaterial({ color: '#e9c46a', polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
  let windows = null;

  // Roads, resampled once (4 m) so the ribbons hug the low-poly facets.
  const roads = R.map((rd) => {
    const pts = [];
    for (let i = 0; i < rd.path.length - 1; i++) {
      const [x1, z1] = rd.path[i], [x2, z2] = rd.path[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, z2 - z1) / 4));
      for (let k = 0; k < n; k++) pts.push([x1 + (x2 - x1) * k / n, z1 + (z2 - z1) * k / n]);
    }
    pts.push(rd.path[rd.path.length - 1]);
    let len = 0;
    const cum = pts.map((p, i) => (i ? (len += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1])) : 0));
    return { ...rd, pts, cum, len, w: (rd.width_m || 6) * ROAD_SCALE };
  });

  function ribbon(pts, w, lift) {
    const pos = [], idx = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let dx = b[0] - a[0], dz = b[1] - a[1];
      const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
      const nx = -dz * w / 2, nz = dx * w / 2;
      const [x, z] = pts[i];
      // ride on the highest of centre and edges, so cross-slopes don't swallow the road
      const y = Math.max(groundY(x, z), groundY(x + nx, z + nz), groundY(x - nx, z - nz)) + lift;
      pos.push(x + nx, y, z + nz, x - nx, y, z - nz);
      if (i) { const k = i * 2; idx.push(k - 2, k, k - 1, k - 1, k, k + 1); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }
  // Dashed centre line on the bigger roads.
  function dashes(rd, lift) {
    const geos = [];
    for (let d = 3; d < rd.len - 3; d += 9 * ROAD_SCALE) {
      const a = along(rd, d), b = along(rd, Math.min(rd.len, d + 4 * ROAD_SCALE));
      const seg = [[a.x, a.z], [b.x, b.z]];
      geos.push(ribbon(seg, 0.35 * ROAD_SCALE, lift));
    }
    return geos;
  }
  function along(rd, d) {
    let i = 1;
    while (i < rd.cum.length - 1 && rd.cum[i] < d) i++;
    const t = (d - rd.cum[i - 1]) / Math.max(1e-6, rd.cum[i] - rd.cum[i - 1]);
    const p = rd.pts[i - 1], q = rd.pts[i];
    return { x: p[0] + (q[0] - p[0]) * t, z: p[1] + (q[1] - p[1]) * t, dx: q[0] - p[0], dz: q[1] - p[1] };
  }

  // Cars: a body and a cabin, tinted per instance, driving back and forth on the longer streets.
  const carGeo = mergeGeometries([
    paint(new THREE.BoxGeometry(4.4, 1.0, 1.9).translate(0, 0.75, 0), '#ffffff'),
    paint(new THREE.BoxGeometry(2.4, 0.8, 1.7).translate(-0.3, 1.65, 0), '#ffffff'),
    paint(new THREE.BoxGeometry(2.0, 0.55, 1.75).translate(-0.3, 1.6, 0), '#2a3440'),
    paint(new THREE.BoxGeometry(2.3, 0.18, 1.6).translate(-0.3, 2.14, 0), SNOW),
  ]).scale(PROP_SCALE, PROP_SCALE, PROP_SCALE);
  carGeo.computeVertexNormals();
  const carRoads = roads.filter((r) => r.len > 120 && r.class !== 'service').sort((a, b) => b.len - a.len);
  const cars = new THREE.InstancedMesh(carGeo, new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }),
    carRoads.length ? CAR_COUNT : 0);
  cars.castShadow = true;
  cars.frustumCulled = false; // they move, so a bounding sphere from the first frame would go stale
  const carState = [];
  {
    const r = rand(99);
    for (let k = 0; k < cars.count; k++) {
      // longer streets get more cars
      const rd = carRoads[Math.floor(Math.pow(r(), 1.6) * carRoads.length)];
      carState.push({ rd, off: r() * rd.len * 2, speed: 7 + r() * 6, side: r() < 0.5 ? 1 : -1 });
      cars.setColorAt(k, new THREE.Color(pick(r, CARS)));
    }
  }
  group.add(cars);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), pv = new THREE.Vector3(), sv = new THREE.Vector3(1, 1, 1);
  const UP = new THREE.Vector3(0, 1, 0);
  function update(timeSec) {
    if (!cars.count) return;
    for (let k = 0; k < cars.count; k++) {
      const c = carState[k], L = c.rd.len;
      // ping-pong along the street; keep right
      let d = (c.off + c.speed * timeSec) % (2 * L);
      const back = d > L;
      if (back) d = 2 * L - d;
      const a = along(c.rd, THREE.MathUtils.clamp(d, 0, L));
      const l = Math.hypot(a.dx, a.dz) || 1;
      const dir = back ? -1 : 1;
      const keep = c.rd.w * 0.22 * dir;
      const x = a.x + (-a.dz / l) * keep, z = a.z + (a.dx / l) * keep;
      pv.set(x, groundY(x, z) + 0.6, z);
      q.setFromAxisAngle(UP, Math.atan2(-a.dz * dir, a.dx * dir));
      cars.setMatrixAt(k, m4.compose(pv, q, sv));
    }
    cars.instanceMatrix.needsUpdate = true;
  }

  function layout() {
    for (const o of [...group.children]) if (o !== cars) { o.geometry?.dispose(); group.remove(o); }
    panes.length = 0;
    const parts = [];
    for (const a of shown) {
      const r = rand(a.i + 1);
      const g = a.grow, H = a.h * HEIGHT_SCALE;
      const named = a.b.name || '';
      let floor, base;
      if (a.flat) {
        const ring = a.fp.map(([x, z]) => [(x - a.cx) * g, (z - a.cz) * g]);
        const ys = ring.map(([x, z]) => groundY(a.cx + x, a.cz + z));
        floor = (Math.max(...ys) + Math.min(...ys)) / 2; base = floor - Math.min(...ys) + 1.2;
        const wallH = H;
        for (const p of flatParts(ring, wallH, base, r)) parts.push(p.translate(a.cx, floor, a.cz));
        // windows along each long edge
        for (let i = 0; i < ring.length; i++) {
          const [x1, z1] = ring[i], [x2, z2] = ring[(i + 1) % ring.length];
          addWindows(a.cx + x1, a.cz + z1, a.cx + x2, a.cz + z2, floor, wallH, r, area(a.fp) > 0 ? 1 : -1);
        }
      } else {
        const len = a.rect.len * g, wid = Math.max(a.rect.wid * g, 4);
        const c = Math.cos(a.rect.ang), s = Math.sin(a.rect.ang);
        const corners = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([u, v]) =>
          groundY(a.rect.cx + (u * len * c - v * wid * s) / 2, a.rect.cz + (u * len * s + v * wid * c) / 2));
        // floor between the high and low corners: dug in uphill, a short stone plinth downhill
        floor = (Math.max(...corners) + Math.min(...corners)) / 2; base = floor - Math.min(...corners) + 1.2;
        const wallH = H * 0.62;
        const local = gabledParts(len, wid, wallH, base, r, { chimney: a.ar < 400 && r() < 0.7 });
        const m = new THREE.Matrix4().makeRotationY(-a.rect.ang).setPosition(a.rect.cx, floor, a.rect.cz);
        for (const p of local) parts.push(p.applyMatrix4(m));
        // windows on the two long walls (and one per floor on the short ones)
        const P = (u, v) => [a.rect.cx + u * c - v * s, a.rect.cz + u * s + v * c];
        addWindows(...P(-len / 2, wid / 2), ...P(len / 2, wid / 2), floor, wallH, r, -1);
        addWindows(...P(len / 2, -wid / 2), ...P(-len / 2, -wid / 2), floor, wallH, r, -1);
        addWindows(...P(len / 2, wid / 2), ...P(len / 2, -wid / 2), floor, wallH, r, -1);
        addWindows(...P(-len / 2, -wid / 2), ...P(-len / 2, wid / 2), floor, wallH, r, -1);
        // a front door in the middle of one long wall
        const [dx, dz] = P(len * (r() - 0.5) * 0.5, wid / 2 + 0.15);
        const dw = 1.0 * PROP_SCALE, dh = 2.1 * PROP_SCALE;
        panes.push({ m: new THREE.Matrix4().compose(new THREE.Vector3(dx, floor + dh / 2, dz),
          new THREE.Quaternion().setFromAxisAngle(UP, Math.atan2(-s, c)), new THREE.Vector3(dw, dh, 1)), kind: 'door' });
      }
      if (/clock tower/i.test(named)) {
        const tH = H + 12 * PROP_SCALE;
        // the tower stands at the footprint's downhill-most corner, facing the slopes
        const fx = a.cx + (a.rect.cx - a.cx), fz = a.cz + (a.rect.cz - a.cz);
        for (const p of clockTowerParts(tH)) parts.push(p.rotateY(-a.rect.ang).translate(fx, floor - 1, fz));
      }
    }
    if (parts.length) {
      const geo = mergeGeometries(parts);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, bMat);
      mesh.castShadow = true; mesh.receiveShadow = true;
      group.add(mesh);
    }
    // windows
    windows = new THREE.InstancedMesh(paneGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), panes.length);
    const lit = new THREE.Color('#ffd27a'), dark = new THREE.Color('#34495e'), door = new THREE.Color('#4a2c1a');
    panes.forEach((p, k) => { windows.setMatrixAt(k, p.m); windows.setColorAt(k, p.kind === 'door' ? door : p.lit ? lit : dark); });
    group.add(windows);
    // roads: a white plowed bank, the grey road, and centre dashes on the main roads
    const bank = [], road = [], line = [];
    for (const rd of roads) {
      bank.push(ribbon(rd.pts, rd.w + 3.5 * ROAD_SCALE, 0.35));
      road.push(ribbon(rd.pts, rd.w, 0.55));
      if (/primary|trunk|secondary|tertiary/.test(rd.class)) line.push(...dashes(rd, 0.7));
    }
    for (const [geos, mat] of [[bank, bankMat], [road, roadMat], [line, lineMat]]) {
      if (!geos.length) continue;
      const mesh = new THREE.Mesh(mergeGeometries(geos), mat);
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    update(performance.now() / 1000);
  }

  // Window panes along a wall from (x1, z1) to (x2, z2), floors stacked up to wallH.
  // `out` flips the outward side for clockwise outlines.
  function addWindows(x1, z1, x2, z2, floor, wallH, r, out) {
    const L = Math.hypot(x2 - x1, z2 - z1);
    const storey = 3.1 * HEIGHT_SCALE;
    const nF = Math.max(1, Math.floor((wallH - 0.5) / storey));
    const pitch = 3.4 * PROP_SCALE;
    const nW = Math.floor(L / pitch);
    if (nW < 1) return;
    const ux = (x2 - x1) / L, uz = (z2 - z1) / L;
    const nx = uz * out, nz = -ux * out; // outward normal for a counter-clockwise ring in x/z
    const yaw = Math.atan2(nx, nz);
    const w = 1.1 * PROP_SCALE, h = 1.3 * PROP_SCALE;
    for (let f = 0; f < nF; f++) {
      for (let i = 0; i < nW; i++) {
        const t = (i + 0.5) / nW;
        const x = x1 + (x2 - x1) * t + nx * 0.12, z = z1 + (z2 - z1) * t + nz * 0.12;
        const y = floor + storey * (f + 0.55);
        if (y + h / 2 > floor + wallH - 0.3) continue;
        const m = new THREE.Matrix4().compose(new THREE.Vector3(x, y, z),
          new THREE.Quaternion().setFromAxisAngle(UP, yaw), new THREE.Vector3(w, h, 1));
        panes.push({ m, lit: r() < 0.55 });
      }
    }
  }

  return { group, layout, update, recs, roads, blocked };
}

// Names for the base areas, from Overture's places: one label per village, at its main lodge.
const VILLAGES = [
  { name: 'Jackson Gore', re: /^jackson gore inn$/i },
  { name: 'Clock Tower Base', re: /^okemo base lodge$|clock tower/i },
  { name: 'Solitude Village', re: /^solitude village$/i },
  // the base lodge at the bottom of the Solitude Express (Overture footprint "Solitude Lodge",
  // ~50 m from the lift's bottom terminal in OSM)
  { name: 'Solitude Base', re: /^solitude lodge$/i },
  { name: 'South Face Village', re: /^southface village/i },
  { name: 'Summit Lodge', re: /^summit lodge$/i },
  { name: 'Sugar House Lodge', re: /^sugar house lodge$/i },
];
export function villageLabels(sceneData) {
  const out = [];
  for (const v of VILLAGES) {
    const p = (sceneData.places || []).find((pl) => v.re.test(pl.name || ''))
      || (sceneData.buildings || []).filter((b) => v.re.test(b.name || ''))
        .map((b) => ({ at: [b.fp.reduce((s, q) => s + q[0], 0) / b.fp.length, b.fp.reduce((s, q) => s + q[1], 0) / b.fp.length] }))[0];
    if (p) out.push({ name: v.name, at: p.at });
  }
  return out;
}
