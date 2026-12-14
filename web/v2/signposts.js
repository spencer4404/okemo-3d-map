// Trail sign posts at junctions. Where a run's difficulty stripe stops short of the run it meets
// (see prep/junctions.py), a little wooden post carries that run's difficulty symbol, facing
// skiers coming down it. Makes "which trail goes where" readable up close.
import * as THREE from 'three';

// Stylized scale, like the trees (about 21 m tall): real posts are ~2.5 m, which would vanish.
export const SIGN_SCALE = 1.3;
const POST_H = 7.5, POST_R = 0.35;   // metres (times SIGN_SCALE)
const PLATE = 3.6;                    // white backing plate, square side
const SYM = 2.5;                      // symbol size
const SIDE_OFFSET = 7;                // metres to the right of the stripe end

const COLORS = { green: '#2ea043', blue: '#2062d6', black: '#19191c', double_black: '#19191c', unknown: '#828282' };

export function createSignposts({ scene, sceneData, groundY }) {
  const signs = [];
  for (const j of sceneData.junctions || []) for (const s of j.signs || []) signs.push(s);
  const group = new THREE.Group();
  group.name = 'signposts';
  scene.add(group);
  if (!signs.length) return { group, layout() {} };

  const lam = (color) => new THREE.MeshLambertMaterial({ color, flatShading: true });
  const post = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(POST_R * 0.8, POST_R, POST_H, 5).translate(0, POST_H / 2, 0),
    lam('#7a5434'), signs.length);
  // plate: a thin box, face pointing +z
  const plate = new THREE.InstancedMesh(
    new THREE.BoxGeometry(PLATE, PLATE, 0.25).translate(0, POST_H - PLATE / 2 + 0.3, 0.3),
    lam('#f7f9fb'), signs.length);
  const symGeo = {
    circle: new THREE.CylinderGeometry(SYM / 2, SYM / 2, 0.2, 14).rotateX(Math.PI / 2),
    square: new THREE.BoxGeometry(SYM * 0.85, SYM * 0.85, 0.2),
    diamond: new THREE.BoxGeometry(SYM * 0.72, SYM * 0.72, 0.2).rotateZ(Math.PI / 4),
    double: (() => {
      const a = new THREE.BoxGeometry(SYM * 0.5, SYM * 0.5, 0.2).rotateZ(Math.PI / 4);
      const g = new THREE.BufferGeometry();
      const pa = a.clone().translate(-SYM * 0.36, 0, 0), pb = a.clone().translate(SYM * 0.36, 0, 0);
      // simple merge of two boxes
      const pos = [...pa.toNonIndexed().attributes.position.array, ...pb.toNonIndexed().attributes.position.array];
      const nrm = [...pa.toNonIndexed().attributes.normal.array, ...pb.toNonIndexed().attributes.normal.array];
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      return g;
    })(),
  };
  const kindOf = (s) => (s.difficulty === 'green' ? 'circle' : s.difficulty === 'blue' ? 'square'
    : s.difficulty === 'double_black' ? 'double' : s.difficulty === 'black' ? 'diamond' : 'square');
  const byKind = {};
  signs.forEach((s, i) => { (byKind[kindOf(s)] ||= []).push(i); });
  const syms = [];
  for (const [kind, idx] of Object.entries(byKind)) {
    // symbol on both faces, so it reads from below the junction as well as from above
    const y = POST_H - PLATE / 2 + 0.3;
    const front = symGeo[kind].clone().translate(0, y, 0.5).toNonIndexed();
    const back = symGeo[kind].clone().rotateY(Math.PI).translate(0, y, 0.1).toNonIndexed();
    const geo = new THREE.BufferGeometry();
    for (const att of ['position', 'normal']) {
      geo.setAttribute(att, new THREE.Float32BufferAttribute([...front.attributes[att].array, ...back.attributes[att].array], 3));
    }
    const mesh = new THREE.InstancedMesh(geo, lam('#ffffff'), idx.length);
    idx.forEach((i, k) => mesh.setColorAt(k, new THREE.Color(COLORS[signs[i].difficulty] || COLORS.unknown)));
    syms.push({ mesh, idx });
    group.add(mesh);
  }
  group.add(post, plate);
  for (const m of group.children) { m.castShadow = true; m.frustumCulled = false; }

  const mats = signs.map(() => new THREE.Matrix4());
  function layout() {
    const q = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3(SIGN_SCALE, SIGN_SCALE, SIGN_SCALE);
    const up = new THREE.Vector3(0, 1, 0);
    signs.forEach((s, i) => {
      const [dx, dz] = s.dir;                 // toward the junction (downhill, usually)
      // right-hand side when travelling along dir (x east, z south): right = (-dz, dx)
      const x = s.at[0] - dz * SIDE_OFFSET, z = s.at[1] + dx * SIDE_OFFSET;
      p.set(x, groundY(x, z) - 0.3, z);
      // face back up the run, toward oncoming skiers: local +z -> -dir
      q.setFromAxisAngle(up, Math.atan2(-dx, -dz));
      mats[i].compose(p, q, sc);
      post.setMatrixAt(i, mats[i]);
      plate.setMatrixAt(i, mats[i]);
    });
    for (const { mesh, idx } of syms) idx.forEach((i, k) => mesh.setMatrixAt(k, mats[i]));
    for (const m of group.children) m.instanceMatrix.needsUpdate = true;
  }
  layout();
  return { group, layout };
}
