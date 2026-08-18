// Instanced rendering of every object alive at the current time.
//
// Four instanced meshes cover anything whose attitude is worth seeing; a single
// point cloud carries the swarm (shells, flares, chaff, debris). Instances are
// rebuilt from the replay's per-slot sample arrays each frame, which keeps the
// GPU state a pure function of the playhead - so a seek costs exactly as much
// as a normal frame.

import * as THREE from "three";
import { BUCKET, BUCKET_COUNT, BUCKET_SIZE, BUCKET_MIN_PIXELS, bucketOf, colorOf } from "../palette.js";
import { KIND_COUNT } from "../parser/acmi.js";

const DEG2RAD = Math.PI / 180;

function fromTriangles(tri) {
  const pos = new Float32Array(tri.length * 3);
  for (let i = 0; i < tri.length; i++) {
    pos[i * 3] = tri[i][0];
    pos[i * 3 + 1] = tri[i][1];
    pos[i * 3 + 2] = tri[i][2];
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/**
 * Low-poly aircraft: nose towards -Z, right wing +X, up +Y. A faceted fuselage
 * plus a swept wing, a fin and tailplanes - enough that bank and pitch read at
 * a glance without the silhouette turning into a spike when seen head on.
 */
function aircraftGeometry() {
  const N = [0, 0, -1.10];      // nose
  const T = [0, 0.11, -0.10];   // fuselage spine
  const B = [0, -0.08, -0.10];
  const L = [-0.13, 0.01, -0.10];
  const R = [0.13, 0.01, -0.10];
  const E = [0, 0.02, 0.66];    // tail cone

  const wL = [-0.92, 0.0, 0.34];  // wing tips
  const wR = [0.92, 0.0, 0.34];
  const wrf = [-0.10, 0.0, -0.18]; // wing root leading / trailing
  const wrb = [-0.10, 0.0, 0.44];
  const wlf = [0.10, 0.0, -0.18];
  const wlb = [0.10, 0.0, 0.44];

  const fin = [0, 0.44, 0.62];
  const finF = [0, 0.02, 0.24];
  const finB = [0, 0.02, 0.66];

  const tpL = [-0.34, 0.04, 0.66];
  const tpR = [0.34, 0.04, 0.66];
  const tpC = [0, 0.04, 0.48];

  return fromTriangles([
    // fuselage
    N, T, L, N, R, T, N, L, B, N, B, R,
    E, L, T, E, T, R, E, B, L, E, R, B,
    // wings
    wrf, wL, wrb, wlf, wlb, wR,
    // fin and tailplanes
    finF, fin, finB,
    tpC, tpL, tpR,
  ]);
}

function weaponGeometry() {
  const g = new THREE.ConeGeometry(0.22, 2.0, 6);
  g.rotateX(-Math.PI / 2); // apex towards -Z
  return g;
}

function groundGeometry() {
  const g = new THREE.OctahedronGeometry(0.62, 0);
  g.scale(1, 0.5, 1);
  return g;
}

function shipGeometry() {
  const bow = [0, 0.04, -1.0];
  const pL = [-0.20, -0.05, 0.55];
  const pR = [0.20, -0.05, 0.55];
  const dL = [-0.17, 0.05, 0.2];
  const dR = [0.17, 0.05, 0.2];
  const tower = [0, 0.24, 0.25];
  return fromTriangles([
    bow, dL, pL, bow, pR, dR, bow, dR, dL,
    pL, dL, dR, pL, dR, pR,
    dL, tower, dR, dL, dR, tower,
  ]);
}

export class Entities {
  /**
   * @param {THREE.Scene} scene
   * @param {import('../replay.js').Replay} replay
   */
  constructor(scene, replay) {
    this.scene = scene;
    this.replay = replay;

    const peak = replay.meta.maxAlive || [];
    const cap = new Int32Array(BUCKET_COUNT);
    for (let k = 0; k < KIND_COUNT; k++) cap[bucketOf(k)] += peak[k] || 0;
    for (let b = 0; b < BUCKET_COUNT; b++) {
      cap[b] = Math.max(64, Math.ceil(cap[b] * 1.6));
    }
    this.capacity = cap;

    const geoms = [aircraftGeometry(), weaponGeometry(), groundGeometry(), shipGeometry()];
    this.meshes = [];
    for (let b = 0; b < 4; b++) {
      const mat = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, fog: true });
      const mesh = new THREE.InstancedMesh(geoms[b], mat, cap[b]);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.userData.bucket = b;
      // force allocation of the per-instance colour buffer
      mesh.setColorAt(0, new THREE.Color(0xffffff));
      scene.add(mesh);
      this.meshes.push(mesh);
    }

    const pcap = cap[BUCKET.POINT];
    const pgeom = new THREE.BufferGeometry();
    this.pointPos = new Float32Array(pcap * 3);
    this.pointCol = new Float32Array(pcap * 3);
    pgeom.setAttribute("position", new THREE.BufferAttribute(this.pointPos, 3).setUsage(THREE.DynamicDrawUsage));
    pgeom.setAttribute("color", new THREE.BufferAttribute(this.pointCol, 3).setUsage(THREE.DynamicDrawUsage));
    pgeom.setDrawRange(0, 0);
    this.points = new THREE.Points(
      pgeom,
      new THREE.PointsMaterial({ size: 3.5, sizeAttenuation: false, vertexColors: true, fog: false }),
    );
    this.points.frustumCulled = false;
    scene.add(this.points);

    this.dummy = new THREE.Object3D();
    this.color = new THREE.Color();
    this.objColors = new Float32Array(replay.n * 3);
    this.cacheColors();

    this.kindVisible = new Uint8Array(KIND_COUNT).fill(1);
    this.counts = new Int32Array(BUCKET_COUNT);
    this.selected = -1;
    this.hovered = -1;
  }

  /**
   * The replay swapped to a different chunk of the same timeline. Instance
   * capacity was sized for the whole timeline so the GPU buffers stay put;
   * only the per-object colour cache has to be rebuilt.
   */
  rebind() {
    if (this.objColors.length < this.replay.n * 3) {
      this.objColors = new Float32Array(this.replay.n * 3);
    }
    this.cacheColors();
    this.selected = -1;
    this.hovered = -1;
  }

  cacheColors() {
    const r = this.replay;
    const c = new THREE.Color();
    for (let i = 0; i < r.n; i++) {
      c.setHex(colorOf(r.color(i)));
      this.objColors[i * 3] = c.r;
      this.objColors[i * 3 + 1] = c.g;
      this.objColors[i * 3 + 2] = c.b;
    }
  }

  setKindVisible(kind, visible) {
    this.kindVisible[kind] = visible ? 1 : 0;
  }

  /** Rebuild every instance for the replay's current time. */
  update(camera, viewportHeight) {
    const r = this.replay;
    const counts = this.counts;
    counts.fill(0);

    // world size that projects to one pixel at unit distance
    const perPixel = (2 * Math.tan((camera.fov * DEG2RAD) / 2)) / Math.max(1, viewportHeight);
    const cam = camera.position;
    const dummy = this.dummy;
    const kindVisible = this.kindVisible;
    const kinds = r.a.kind;

    const capPoint = this.capacity[BUCKET.POINT];
    const ppos = this.pointPos;
    const pcol = this.pointCol;
    const colors = this.objColors;

    for (let s = 0; s < r.activeCount; s++) {
      const i = r.active[s];
      const kind = kinds[i];
      if (!kindVisible[kind]) continue;
      const b = bucketOf(kind);
      const x = r.sx[s], y = r.sy[s], z = r.sz[s];

      if (b === BUCKET.POINT) {
        const k = counts[b];
        if (k >= capPoint) continue;
        ppos[k * 3] = x; ppos[k * 3 + 1] = y; ppos[k * 3 + 2] = z;
        pcol[k * 3] = colors[i * 3];
        pcol[k * 3 + 1] = colors[i * 3 + 1];
        pcol[k * 3 + 2] = colors[i * 3 + 2];
        counts[b] = k + 1;
        continue;
      }

      const mesh = this.meshes[b];
      const k = counts[b];
      if (k >= this.capacity[b]) continue;

      const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const minSize = BUCKET_MIN_PIXELS[b] * perPixel * dist;
      const size = Math.max(BUCKET_SIZE[b], minSize);

      dummy.position.set(x, y, z);
      dummy.rotation.set(
        r.spitch[s] * DEG2RAD,
        -r.syaw[s] * DEG2RAD,
        -r.sroll[s] * DEG2RAD,
        "YXZ",
      );
      dummy.scale.setScalar(size);
      dummy.updateMatrix();
      mesh.setMatrixAt(k, dummy.matrix);

      const ci = i * 3;
      const lift = i === this.selected ? 0.22 : i === this.hovered ? 0.14 : 0;
      if (lift > 0) {
        this.color.setRGB(
          Math.min(1, colors[ci] + lift),
          Math.min(1, colors[ci + 1] + lift),
          Math.min(1, colors[ci + 2] + lift),
        );
      } else {
        this.color.setRGB(colors[ci], colors[ci + 1], colors[ci + 2]);
      }
      mesh.setColorAt(k, this.color);

      counts[b] = k + 1;
    }

    for (let b = 0; b < 4; b++) {
      const mesh = this.meshes[b];
      mesh.count = counts[b];
      if (counts[b] > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
    }
    const pg = this.points.geometry;
    pg.setDrawRange(0, counts[BUCKET.POINT]);
    pg.attributes.position.needsUpdate = true;
    pg.attributes.color.needsUpdate = true;
  }

  dispose() {
    for (const m of this.meshes) {
      this.scene.remove(m);
      m.geometry.dispose();
      m.material.dispose();
      m.dispose();
    }
    this.scene.remove(this.points);
    this.points.geometry.dispose();
    this.points.material.dispose();
  }
}
