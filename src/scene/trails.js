// Flight trails, and the optional curtain that drops from them to the ground.
//
// One LineSegments and one Mesh, both with a pre-allocated vertex budget. Each
// frame we walk the sample window [t - window, t] for every trailed object,
// decimating with a stride when an object has more samples than its share of
// the budget, and fade with age. The curtain hangs the same polyline down to
// y = 0 as a ribbon, which is what turns an ambiguous line in 3D into a
// readable altitude profile.

import * as THREE from "three";
import { KIND } from "../parser/acmi.js";
import { colorOf } from "../palette.js";

const TRAILED = new Uint8Array(16);
TRAILED[KIND.PLANE] = 1;
TRAILED[KIND.HELI] = 1;
TRAILED[KIND.MISSILE] = 1;
TRAILED[KIND.BOMB] = 1;
TRAILED[KIND.SHIP] = 1;

const CURTAIN_TOP_ALPHA = 0.42;
const CURTAIN_BOTTOM_ALPHA = 0.03;
const CURTAIN_MIN_ALTITUDE = 3; // metres; skip ribbons for things sitting on the deck

function fade(age) {
  const a = age < 0 ? 0 : age > 1 ? 1 : age;
  return 0.12 + 0.88 * (1 - a) * (1 - a);
}

export class Trails {
  constructor(scene, replay, maxVertices = 220000, maxCurtainVertices = 96000) {
    this.replay = replay;
    this.scene = scene;
    this.max = maxVertices;
    this.curtainMax = maxCurtainVertices;

    this.positions = new Float32Array(maxVertices * 3);
    this.colors = new Float32Array(maxVertices * 3);

    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("color", new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));
    g.setDrawRange(0, 0);
    this.mesh = new THREE.LineSegments(
      g,
      new THREE.LineBasicMaterial({ vertexColors: true, fog: false, depthWrite: false }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    scene.add(this.mesh);

    // itemSize 4 on the colour attribute gives us per-vertex alpha, so the
    // ribbon can fade both with age and towards the ground.
    this.curtainPos = new Float32Array(maxCurtainVertices * 3);
    this.curtainCol = new Float32Array(maxCurtainVertices * 4);

    const cg = new THREE.BufferGeometry();
    cg.setAttribute("position", new THREE.BufferAttribute(this.curtainPos, 3).setUsage(THREE.DynamicDrawUsage));
    cg.setAttribute("color", new THREE.BufferAttribute(this.curtainCol, 4).setUsage(THREE.DynamicDrawUsage));
    cg.setDrawRange(0, 0);
    this.curtainMesh = new THREE.Mesh(
      cg,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
      }),
    );
    this.curtainMesh.frustumCulled = false;
    this.curtainMesh.renderOrder = 4;
    scene.add(this.curtainMesh);

    // per-object colour, resolved once per chunk
    this.rgb = new Float32Array(0);
    this.rebind();

    this.window = 90; // seconds of history
    this.enabled = true;
    this.curtain = false;
    this.selectedOnly = false;
    this.selected = -1;
    this.tmp = new Float32Array(3);
  }

  setWindow(seconds) { this.window = seconds; }

  /** Rebuild the colour table after the replay swapped chunks. */
  rebind() {
    const r = this.replay;
    if (this.rgb.length < r.n * 3) this.rgb = new Float32Array(r.n * 3);
    const c = new THREE.Color();
    for (let i = 0; i < r.n; i++) {
      c.setHex(colorOf(r.color(i)));
      this.rgb[i * 3] = c.r;
      this.rgb[i * 3 + 1] = c.g;
      this.rgb[i * 3 + 2] = c.b;
    }
    this.selected = -1;
  }

  wants(i, kind) {
    if (i === this.selected) return true;
    if (this.selectedOnly) return false;
    return TRAILED[kind] === 1;
  }

  update() {
    const g = this.mesh.geometry;
    const cg = this.curtainMesh.geometry;
    const r = this.replay;

    if (!this.enabled || this.window <= 0 || r.time < 0) {
      g.setDrawRange(0, 0);
      cg.setDrawRange(0, 0);
      return;
    }

    const t = r.time;
    const tStart = t - this.window;
    const { T, X, Y, Z, offset, count, kind } = r.a;
    const pos = this.positions;
    const col = this.colors;
    const cpos = this.curtainPos;
    const ccol = this.curtainCol;
    const rgb = this.rgb;
    const max = this.max;
    const cmax = this.curtain ? this.curtainMax : 0;

    let wanted = 0;
    for (let s = 0; s < r.activeCount; s++) {
      if (this.wants(r.active[s], kind[r.active[s]])) wanted++;
    }
    if (wanted === 0) {
      g.setDrawRange(0, 0);
      cg.setDrawRange(0, 0);
      return;
    }

    // segments per object, bounded by whichever buffer runs out first
    let budget = Math.floor(max / wanted / 2);
    if (this.curtain) budget = Math.min(budget, Math.floor(cmax / wanted / 6));
    if (budget < 4) budget = 4;

    let v = 0;  // line vertices written
    let cv = 0; // curtain vertices written

    for (let s = 0; s < r.activeCount && v + 2 <= max; s++) {
      const i = r.active[s];
      if (!this.wants(i, kind[i])) continue;
      const c = count[i];
      if (c < 2) continue;

      const o = offset[i];
      const k1 = r.locate(i, t, r.cursor[i]);
      let k0 = r.lowerBound(i, tStart);
      if (k0 > 0) k0--; // include the sample straddling the window start
      if (k0 > k1) continue;

      const cr = rgb[i * 3], cgn = rgb[i * 3 + 1], cb = rgb[i * 3 + 2];
      const stride = Math.max(1, Math.ceil((k1 - k0) / budget));

      let p = o + k0;
      let x1 = X[p], y1 = Y[p], z1 = Z[p];
      let f1 = fade((t - T[p]) / this.window);

      for (let k = k0 + stride; k <= k1 && v + 2 <= max; k += stride) {
        const q = o + k;
        const x2 = X[q], y2 = Y[q], z2 = Z[q];
        const f2 = fade((t - T[q]) / this.window);

        v = this.line(pos, col, v, x1, y1, z1, f1, x2, y2, z2, f2, cr, cgn, cb);
        if (this.curtain && cv + 6 <= cmax) {
          cv = this.ribbon(cpos, ccol, cv, x1, y1, z1, f1, x2, y2, z2, f2, cr, cgn, cb);
        }

        x1 = x2; y1 = y2; z1 = z2; f1 = f2;
      }

      // final leg from the last drawn sample to the interpolated present
      if (v + 2 <= max && r.positionAt(i, t, this.tmp)) {
        const x2 = this.tmp[0], y2 = this.tmp[1], z2 = this.tmp[2];
        v = this.line(pos, col, v, x1, y1, z1, f1, x2, y2, z2, 1, cr, cgn, cb);
        if (this.curtain && cv + 6 <= cmax) {
          cv = this.ribbon(cpos, ccol, cv, x1, y1, z1, f1, x2, y2, z2, 1, cr, cgn, cb);
        }
      }
    }

    g.setDrawRange(0, v);
    g.attributes.position.needsUpdate = true;
    g.attributes.color.needsUpdate = true;

    cg.setDrawRange(0, cv);
    if (cv > 0) {
      cg.attributes.position.needsUpdate = true;
      cg.attributes.color.needsUpdate = true;
    }
  }

  /** One trail segment: two vertices. */
  line(pos, col, v, x1, y1, z1, f1, x2, y2, z2, f2, cr, cg, cb) {
    let p = v * 3;
    pos[p] = x1; pos[p + 1] = y1; pos[p + 2] = z1;
    col[p] = cr * f1; col[p + 1] = cg * f1; col[p + 2] = cb * f1;
    p += 3;
    pos[p] = x2; pos[p + 1] = y2; pos[p + 2] = z2;
    col[p] = cr * f2; col[p + 1] = cg * f2; col[p + 2] = cb * f2;
    return v + 2;
  }

  /** One curtain quad hanging to the ground: two triangles, six vertices. */
  ribbon(pos, col, v, x1, y1, z1, f1, x2, y2, z2, f2, cr, cg, cb) {
    if (y1 < CURTAIN_MIN_ALTITUDE && y2 < CURTAIN_MIN_ALTITUDE) return v;

    const aTop1 = f1 * CURTAIN_TOP_ALPHA, aBot1 = f1 * CURTAIN_BOTTOM_ALPHA;
    const aTop2 = f2 * CURTAIN_TOP_ALPHA, aBot2 = f2 * CURTAIN_BOTTOM_ALPHA;

    // unrolled: this runs thousands of times a frame, so nothing is allocated
    let p = v * 3;
    let q = v * 4;
    // triangle 1: top1, bottom1, top2
    pos[p] = x1; pos[p + 1] = y1; pos[p + 2] = z1;
    col[q] = cr; col[q + 1] = cg; col[q + 2] = cb; col[q + 3] = aTop1;
    p += 3; q += 4;
    pos[p] = x1; pos[p + 1] = 0; pos[p + 2] = z1;
    col[q] = cr; col[q + 1] = cg; col[q + 2] = cb; col[q + 3] = aBot1;
    p += 3; q += 4;
    pos[p] = x2; pos[p + 1] = y2; pos[p + 2] = z2;
    col[q] = cr; col[q + 1] = cg; col[q + 2] = cb; col[q + 3] = aTop2;
    p += 3; q += 4;
    // triangle 2: top2, bottom1, bottom2
    pos[p] = x2; pos[p + 1] = y2; pos[p + 2] = z2;
    col[q] = cr; col[q + 1] = cg; col[q + 2] = cb; col[q + 3] = aTop2;
    p += 3; q += 4;
    pos[p] = x1; pos[p + 1] = 0; pos[p + 2] = z1;
    col[q] = cr; col[q + 1] = cg; col[q + 2] = cb; col[q + 3] = aBot1;
    p += 3; q += 4;
    pos[p] = x2; pos[p + 1] = 0; pos[p + 2] = z2;
    col[q] = cr; col[q + 1] = cg; col[q + 2] = cb; col[q + 3] = aBot2;
    return v + 6;
  }

  dispose() {
    for (const m of [this.mesh, this.curtainMesh]) {
      this.scene.remove(m);
      m.geometry.dispose();
      m.material.dispose();
    }
  }
}
