// Trail names printed on the snow, like street names on a road map.
//
// Zoomed out, trail names float above the mountain as HTML tags (main.js). Zoomed in, each tag
// slides down onto its trail and becomes a ribbon of text laid along the trail's centreline.
// While you pan, the ribbon slides along the trail to stay on screen. The text sits on the
// trail's own snow, beside the difficulty stripe (like a street name next to its line), so the
// stripe never strikes through it.
import * as THREE from 'three';

const ENTER_DIST = 1100;  // camera-to-target distance (m) below which names go onto the trails
const EXIT_DIST = 1350;   // ...and above which they lift off again (hysteresis)
const TEXT_PX = 22;       // wanted on-screen height of the ribbon text, in CSS pixels
const MAX_RIBBONS = 30;
const STEP = 2;           // resample spacing of trail paths (m)
const ROWS = 28, COLS = 5; // ribbon mesh resolution along / across
const LIFT = 1.6;         // metres above the low-poly facets
const FADE_S = 0.5;        // seconds for a name to slide onto / off its trail
const RISE = 20;          // the floating tags hover this high; ribbons drop from here as they appear
const EDGE_PX = 30;       // keep ribbons this far inside the screen edge

const DIFF_COLOR = { green: '#2ea043', blue: '#2062d6', black: '#19191c', double_black: '#19191c' };

// --- trail paths -------------------------------------------------------------------------
// Resample a 10 m OSM centreline every STEP m and smooth it, so text bends gently instead of
// following every kink.
function buildPiece(path) {
  const pts = [];
  for (let i = 0; i < path.length - 1; i++) {
    const [x0, z0] = path[i], [x1, z1] = path[i + 1];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / STEP));
    for (let k = 0; k < n; k++) pts.push([x0 + (x1 - x0) * (k / n), z0 + (z1 - z0) * (k / n)]);
  }
  pts.push(path[path.length - 1]);
  let cur = pts;
  for (let pass = 0; pass < 3; pass++) { // three box filters ~ a gaussian of about 12 m
    const R = 6, out = [];
    for (let i = 0; i < cur.length; i++) {
      let sx = 0, sz = 0, n = 0;
      for (let k = -R; k <= R; k++) {
        const p = cur[Math.min(cur.length - 1, Math.max(0, i + k))];
        sx += p[0]; sz += p[1]; n++;
      }
      out.push(i === 0 || i === cur.length - 1 ? cur[i] : [sx / n, sz / n]);
    }
    cur = out;
  }
  const xs = new Float32Array(cur.length), zs = new Float32Array(cur.length), cum = new Float32Array(cur.length);
  for (let i = 0; i < cur.length; i++) {
    xs[i] = cur[i][0]; zs[i] = cur[i][1];
    if (i) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
  }
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    minX = Math.min(minX, xs[i]); maxX = Math.max(maxX, xs[i]);
    minZ = Math.min(minZ, zs[i]); maxZ = Math.max(maxZ, zs[i]);
  }
  return { xs, zs, cum, len: cum[cum.length - 1], cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2,
    radius: Math.hypot(maxX - minX, maxZ - minZ) / 2 };
}
function sampleAt(pc, s, out) {
  const { xs, zs, cum } = pc;
  s = Math.min(Math.max(s, 0), pc.len);
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
  const seg = cum[hi] - cum[lo] || 1, f = (s - cum[lo]) / seg;
  out[0] = xs[lo] + (xs[hi] - xs[lo]) * f;
  out[1] = zs[lo] + (zs[hi] - zs[lo]) * f;
  return out;
}
function nearestS(pc, x, z) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < pc.xs.length; i++) {
    const d = (pc.xs[i] - x) ** 2 + (pc.zs[i] - z) ** 2;
    if (d < bd) { bd = d; best = pc.cum[i]; }
  }
  return best;
}

// Total turning (radians) of the path over [s - L/2, s + L/2]; text on a tight bend is unreadable.
function bendAt(pc, s, L) {
  const n = 8, p = [0, 0], q = [0, 0];
  let prev = null, total = 0;
  for (let i = 0; i < n; i++) {
    sampleAt(pc, s - L / 2 + (L * i) / n, p);
    sampleAt(pc, s - L / 2 + (L * (i + 1)) / n, q);
    const h = Math.atan2(q[1] - p[1], q[0] - p[0]);
    if (prev != null) { let d = Math.abs(h - prev); if (d > Math.PI) d = 2 * Math.PI - d; total += d; }
    prev = h;
  }
  return total;
}
const BEND_OK = 0.9, BEND_MAX = 1.7;

// --- ribbon texture ----------------------------------------------------------------------
function makeTexture(name, difficulty) {
  const H = 64, font = '700 48px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const c = document.createElement('canvas');
  const g = c.getContext('2d');
  g.font = font;
  const icon = 30, pad = 12, gap = 10; // letters fill most of the ribbon's height
  const tw = Math.ceil(g.measureText(name).width);
  c.width = pad + icon + gap + tw + pad; c.height = H;
  g.font = font;
  // No backing: the trail's own snow shows through. A thin snow-coloured halo round the letters
  // keeps them crisp where they come close to a trail edge or the stripe.
  g.lineJoin = 'round';
  g.strokeStyle = 'rgba(250,252,255,0.9)';
  g.lineWidth = 7;
  // Difficulty mark (drawn here, no resort art).
  const ix = pad + icon / 2, iy = H / 2, col = DIFF_COLOR[difficulty] || '#888';
  g.fillStyle = col;
  if (difficulty === 'green') { g.beginPath(); g.arc(ix, iy, 11, 0, Math.PI * 2); g.fill(); }
  else if (difficulty === 'blue') g.fillRect(ix - 10, iy - 10, 20, 20);
  else if (difficulty === 'black' || difficulty === 'double_black') {
    const dia = (x, r) => { g.beginPath(); g.moveTo(x, iy - r); g.lineTo(x + r, iy); g.lineTo(x, iy + r); g.lineTo(x - r, iy); g.closePath(); g.fill(); };
    if (difficulty === 'black') dia(ix, 13); else { dia(ix - 7, 11); dia(ix + 9, 11); }
  } else { g.fillRect(ix - 9, iy - 9, 18, 18); }
  g.textBaseline = 'middle';
  g.strokeText(name, pad + icon + gap, H / 2 + 2);
  g.fillStyle = '#22313f';
  g.fillText(name, pad + icon + gap, H / 2 + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return { tex, aspect: c.width / H };
}

// --- ribbon mesh -------------------------------------------------------------------------
function makeMesh(tex) {
  const nv = (ROWS + 1) * COLS;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), idx = [];
  for (let r = 0; r <= ROWS; r++) for (let c = 0; c < COLS; c++) {
    const k = r * COLS + c;
    uv[k * 2] = r / ROWS; uv[k * 2 + 1] = 1 - c / (COLS - 1); // column 0 = top of the text
    if (r < ROWS && c < COLS - 1) {
      const a = k, b = k + 1, d = k + COLS, e = k + COLS + 1;
      idx.push(a, b, d, b, e, d);
    }
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(idx);
  // Lit like the ground, so the text looks printed on the snow (and takes tree shadows).
  const mat = new THREE.MeshLambertMaterial({
    map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: true,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -8,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  mesh.receiveShadow = true;
  mesh.visible = false;
  return mesh;
}

// -----------------------------------------------------------------------------------------
export function createTrailLabels({ scene, camera, controls, canvas, sceneData, groundY, onPick }) {
  const group = new THREE.Group();
  group.name = 'trail-name-ribbons';
  scene.add(group);

  const byName = new Map();
  for (const t of sceneData.trails) {
    if (!t.name || !t.path || t.path.length < 2) continue;
    if (!byName.has(t.name)) byName.set(t.name, []);
    byName.get(t.name).push(t);
  }

  let groundMode = false;
  let lastT = performance.now();
  const tmp = [0, 0], tmp2 = [0, 0];
  const v = new THREE.Vector3();
  const states = new Map(); // label -> ribbon state

  function stateFor(l) {
    let st = states.get(l);
    if (st) return st;
    const trails = byName.get(l.name) || [];
    const pieces = trails.map((t) => buildPiece(t.path));
    const widths = trails.map((t) => t.width_m || 36);
    // The text runs alongside the difficulty stripe, never over it. Distance from the centreline
    // to the stripe's outer edge (main.js draws double blacks as two lines 0.8 stripe widths out).
    const stripe = (sceneData.sdf && sceneData.sdf.stripe_width_m) || 4.5;
    const clears = trails.map((t) => (t.difficulty === 'double_black' ? 1.2 * stripe : 0.5 * stripe) + 1.2);
    let pi = 0, best = -1;
    pieces.forEach((pc, i) => { if (pc.len > best) { best = pc.len; pi = i; } });
    st = { pieces, widths, clears, why: '', pi, s: 0, sDisp: 0, flip: false, t: 0, want: false, mesh: null, aspect: 1,
      center: new THREE.Vector3(), rise: 0, screen: [0, 0], hasScreen: false, Lw: 0, h: 0, ok: false };
    if (pieces.length) st.s = st.sDisp = l.at ? nearestS(pieces[pi], l.at[0], l.at[1]) : pieces[pi].len / 2;
    states.set(l, st);
    return st;
  }
  function ensureMesh(l, st) {
    if (st.mesh) return;
    const { tex, aspect } = makeTexture(l.name, l.info && l.info.difficulty);
    st.aspect = aspect;
    st.mesh = makeMesh(tex);
    st.mesh.userData.label = l;
    group.add(st.mesh);
  }

  const toScreen = (x, y, z, W, Hh, out) => {
    v.set(x, y, z).project(camera);
    out[0] = (v.x + 1) / 2 * W; out[1] = (1 - v.y) / 2 * Hh;
    return v.z < 1;
  };

  // Pick the arc-length position for the ribbon centre: stay put while the whole ribbon is on
  // screen, otherwise slide to the nearest spot where it fits (possibly onto another piece of
  // the same trail).
  function chooseS(st, Lw, h, W, Hh, blocked) {
    const runs = [];
    const sc = [0, 0];
    const tx = controls.target.x, tz = controls.target.z;
    const reach = camera.position.distanceTo(controls.target) * 4;
    // Tests where the middle of the text would be: beside the stripe, on the reading side.
    const inFrame = (pc, i, pi) => {
      const n = pc.xs.length, i0 = Math.max(0, i - 2), i1 = Math.min(n - 1, i + 2);
      let dx = pc.xs[i1] - pc.xs[i0], dz = pc.zs[i1] - pc.zs[i0];
      const dl = Math.hypot(dx, dz) || 1, dir = st.flip ? -1 : 1;
      dx *= dir / dl; dz *= dir / dl;
      const off = -(st.clears[pi] + h / 2);
      const x = pc.xs[i] + dz * off, z = pc.zs[i] - dx * off;
      if (!toScreen(x, groundY(x, z), z, W, Hh, sc)) return false;
      if (sc[0] < EDGE_PX || sc[0] > W - EDGE_PX || sc[1] < EDGE_PX || sc[1] > Hh - EDGE_PX) return false;
      st.seen = true; // on screen, even if something else is already there
      for (const b of blocked) if (sc[0] > b[0] && sc[0] < b[2] && sc[1] > b[1] && sc[1] < b[3]) return false;
      return true;
    };
    st.pieces.forEach((pc, pi) => {
      if (pc.len < Lw + 6) return;
      // Cheap cull: pieces nowhere near the view.
      if (Math.hypot(tx - pc.cx, tz - pc.cz) - pc.radius > reach) return;
      let start = -1;
      const n = pc.xs.length, stride = 3;
      for (let i = 0; i <= n; i += stride) {
        const ii = Math.min(i, n - 1);
        const ok = i < n && inFrame(pc, ii, pi);
        if (ok && start < 0) start = pc.cum[ii];
        if ((!ok || i + stride > n) && start >= 0) {
          const end = ok ? pc.cum[ii] : pc.cum[Math.max(0, ii - stride)];
          const a = Math.max(start + Lw / 2, Lw / 2 + 2), b = Math.min(end - Lw / 2, pc.len - Lw / 2 - 2);
          if (a <= b) runs.push({ pi, a, b });
          start = -1;
        }
      }
    });
    if (!runs.length) return false;
    // Nearest on-screen spot on the current piece; if that sits on a tight bend, look for the
    // closest straighter stretch on any visible piece.
    let best = null;
    for (const r of runs) {
      if (r.pi !== st.pi) continue;
      const s = Math.min(Math.max(st.s, r.a), r.b), d = Math.abs(s - st.s);
      if (!best || d < best.d) best = { pi: r.pi, s, d };
    }
    if (best && bendAt(st.pieces[best.pi], best.s, Lw) < BEND_OK) { st.s = best.s; return true; }
    let pick = null;
    for (const r of runs) {
      const pc = st.pieces[r.pi], step = Math.max(4, (r.b - r.a) / 40);
      for (let s = r.a; s <= r.b + 0.01; s += step) {
        const bend = bendAt(pc, s, Lw);
        if (bend > BEND_MAX) continue;
        const dist = r.pi === st.pi ? Math.abs(s - st.s) / Lw : 3;
        const cost = dist + 4 * Math.max(0, bend - 0.5);
        if (!pick || cost < pick.cost) pick = { pi: r.pi, s, cost };
      }
    }
    if (!pick) return false;
    if (pick.pi !== st.pi) { st.pi = pick.pi; st.sDisp = pick.s; }
    st.s = pick.s;
    return true;
  }

  function buildRibbon(st, W, Hh) {
    const pc = st.pieces[st.pi];
    const { Lw, h } = st;
    // Read left-to-right on screen: flip the walking direction when the trail runs right-to-left.
    // Measured over the middle of the ribbon, which is on screen, so no end is behind the camera.
    const a = sampleAt(pc, st.sDisp - Lw / 4, tmp), sa = [0, 0], sb = [0, 0];
    const okA = toScreen(a[0], groundY(a[0], a[1]), a[1], W, Hh, sa);
    const b = sampleAt(pc, st.sDisp + Lw / 4, tmp2);
    const okB = toScreen(b[0], groundY(b[0], b[1]), b[1], W, Hh, sb);
    const dx = (sb[0] - sa[0]) * (st.flip ? -1 : 1);
    if (okA && okB && dx < -Math.max(4, 0.15 * Math.abs(sb[1] - sa[1]))) st.flip = !st.flip;

    const pos = st.mesh.geometry.attributes.position.array;
    const dir = st.flip ? -1 : 1, rise = st.rise = (1 - st.t) * RISE;
    const p = [0, 0], q = [0, 0];
    for (let r = 0; r <= ROWS; r++) {
      const s = st.sDisp + dir * (r / ROWS - 0.5) * Lw;
      sampleAt(pc, s, p);
      sampleAt(pc, s + dir * 3, q);
      let tx = q[0] - p[0], tz = q[1] - p[1];
      if (!tx && !tz) { sampleAt(pc, s - dir * 3, q); tx = p[0] - q[0]; tz = p[1] - q[1]; }
      const tl = Math.hypot(tx, tz) || 1;
      const nx = tz / tl, nz = -tx / tl; // left of the reading direction, seen from above = text top
      for (let c = 0; c < COLS; c++) {
        const off = -(st.clears[st.pi] + (c / (COLS - 1)) * h); // column 0 (text top) nearest the stripe
        const x = p[0] + nx * off, z = p[1] + nz * off;
        const k = (r * COLS + c) * 3;
        pos[k] = x; pos[k + 1] = groundY(x, z) + LIFT + rise; pos[k + 2] = z;
      }
    }
    st.mesh.geometry.attributes.position.needsUpdate = true;
    st.mesh.geometry.boundingSphere = null; // recomputed on the next raycast
    const mid = ((ROWS >> 1) * COLS + (COLS >> 1)) * 3;
    st.center.set(pos[mid], pos[mid + 1] - st.rise, pos[mid + 2]);
  }

  // Screen boxes along the current ribbon, for decluttering. A chain of small boxes hugs a
  // diagonal or curved name far better than one big box would.
  function ribbonBoxes(st, W, Hh) {
    const pos = st.mesh.geometry.attributes.position.array;
    const sc = [0, 0], boxes = [];
    for (let r0 = 0; r0 < ROWS; r0 += 4) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let r = r0; r <= Math.min(ROWS, r0 + 4); r++) for (const c of [0, COLS - 1]) {
        const k = (r * COLS + c) * 3;
        toScreen(pos[k], pos[k + 1] - st.rise, pos[k + 2], W, Hh, sc); // where it lands, not where it is
        x0 = Math.min(x0, sc[0]); y0 = Math.min(y0, sc[1]); x1 = Math.max(x1, sc[0]); y1 = Math.max(y1, sc[1]);
      }
      boxes.push([x0, y0, x1, y1]);
    }
    return boxes;
  }

  return {
    states, // for debugging from the console
    // Call once per frame before placing the floating tags.
    begin() {
      const now = performance.now();
      this.dt = Math.min(0.1, (now - lastT) / 1000);
      lastT = now;
      const camDist = camera.position.distanceTo(controls.target);
      groundMode = groundMode ? camDist < EXIT_DIST : camDist < ENTER_DIST;
      this.count = 0;
      this.boxes = [];
    },
    // Place the ribbon for one trail label. `placed` holds screen boxes already taken (UI panels
    // and higher-priority names); `ui` holds just the UI panels. Returns
    // { t, screen } where t is 0 (floating tag) .. 1 (on the trail) and screen is where the tag
    // should slide to.
    place(l, placed, ui, labelsOn, W, Hh) {
      const st = stateFor(l);
      let want = false;
      st.why = !labelsOn ? 'names off' : !groundMode ? 'zoomed out' : !st.pieces.length ? 'no trail path'
        : this.count >= MAX_RIBBONS ? 'too many names' : '';
      if (!st.why) {
        ensureMesh(l, st);
        // World size for TEXT_PX-tall text at this distance, capped to fit inside the trail.
        const focal = Hh / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
        // Size from the ground point where the ribbon will sit, so it doesn't jump as it fades in.
        const g = sampleAt(st.pieces[st.pi], st.s, tmp);
        const ref = v.set(g[0], groundY(g[0], g[1]), g[1]).clone();
        const d = Math.max(50, camera.position.distanceTo(ref));
        // Text lying on the slope is foreshortened when seen at a low angle, so make it a bit bigger.
        const sinE = Math.max(0.3, (camera.position.y - ref.y) / d);
        // Fits between the stripe and the trail edge.
        // Fits between the stripe and the trail edge, clear of the trees.
        const roomFor = (pi) => Math.max(2.5, st.widths[pi] / 2 - st.clears[pi] - 1);
        const wanted = TEXT_PX * d / focal / Math.sqrt(sinE);
        // Only other on-trail names and the UI panels block a name; floating lift tags may overlap it.
        const blocked = ui.concat(this.boxes);
        const m = st.want ? 3 : 0; // a little slack once shown, so names don't flicker on and off
        const hits = (boxes) => boxes.some((box) => blocked.some((b) => box[0] + m < b[2] && box[2] - m > b[0] && box[1] + m < b[3] && box[3] - m > b[1]));
        // If the full size has nowhere to go (short trail, tight bends, crowding), try smaller text.
        st.seen = false;
        let boxes = null;
        for (const k of [1, 0.75, 0.55]) {
          const pi0 = st.pi;
          st.h = Math.max(2.5, Math.min(wanted, roomFor(st.pi)) * k);
          st.Lw = st.h * st.aspect;
          // Parts of the trail already under another name don't count as free.
          if (!chooseS(st, st.Lw, st.h, W, Hh, blocked)) { if (!st.seen) break; continue; }
          if (st.pi !== pi0) { st.h = Math.min(st.h, roomFor(st.pi)); st.Lw = st.h * st.aspect; }
          if (Math.abs(st.s - st.sDisp) > st.Lw * 3) st.sDisp = st.s;
          st.sDisp += (st.s - st.sDisp) * Math.min(1, (this.dt || 0.016) * 8);
          buildRibbon(st, W, Hh);
          const b = ribbonBoxes(st, W, Hh);
          // Mid-slide the drawn spot isn't the approved one yet, so don't judge overlap until it lands.
          if (Math.abs(st.s - st.sDisp) > 1 || !hits(b)) { boxes = b; break; }
        }
        if (boxes) { want = true; placed.push(...boxes); this.boxes.push(...boxes); this.count++; }
        else st.why = st.seen ? 'no free on-screen stretch' : 'trail off screen';
      }
      st.want = want;
      const step = (this.dt || 0.016) / FADE_S;
      st.t = want ? Math.min(1, st.t + step) : Math.max(0, st.t - step);
      if (st.mesh) {
        if (st.t > 0 && !want && st.Lw) buildRibbon(st, W, Hh); // lift off while fading out
        st.mesh.visible = st.t > 0.01;
        st.mesh.material.opacity = st.t * st.t * (3 - 2 * st.t);
      }
      st.hasScreen = st.t > 0 || want;
      if (st.hasScreen) toScreen(st.center.x, st.center.y, st.center.z, W, Hh, st.screen);
      // Zoomed in, every name lives on its trail: one that can't fit right now is hidden rather
      // than left floating, and appears as soon as you pan or zoom to where it fits.
      const hide = st.why !== '' && st.why !== 'zoomed out' && st.why !== 'names off';
      return { t: st.t, screen: st.hasScreen ? st.screen : null, hide };
    },
    groundMode: () => groundMode,
    pick(clientX, clientY) {
      const r = canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
      const ray = new THREE.Raycaster();
      ray.setFromCamera(ndc, camera);
      const vis = group.children.filter((m) => m.visible && m.material.opacity > 0.5);
      const hit = ray.intersectObjects(vis, false)[0];
      return hit ? { label: hit.object.userData.label, point: hit.point } : null;
    },
    install() {
      // A click is one pointer going down and up without moving; pans, turns and pinches aren't.
      const downs = new Map();
      let isClick = false;
      canvas.addEventListener('pointerdown', (e) => {
        downs.set(e.pointerId, [e.clientX, e.clientY]);
        isClick = downs.size === 1 && e.button === 0;
      });
      const lift = (e) => {
        const wasClick = isClick && downs.size === 1 && downs.has(e.pointerId);
        downs.delete(e.pointerId);
        if (!downs.size) isClick = false;
        return wasClick;
      };
      canvas.addEventListener('pointerup', (e) => {
        if (!lift(e)) return;
        const hit = this.pick(e.clientX, e.clientY);
        if (hit && onPick) onPick(hit.label, hit.point);
      });
      canvas.addEventListener('pointercancel', lift);
      canvas.addEventListener('lostpointercapture', lift);
      canvas.addEventListener('pointermove', (e) => {
        const d = downs.get(e.pointerId);
        if (d) { if (Math.hypot(e.clientX - d[0], e.clientY - d[1]) > 5) isClick = false; return; }
        if (e.buttons) return;
        canvas.style.cursor = this.pick(e.clientX, e.clientY) ? 'pointer' : '';
      });
    },
  };
}
