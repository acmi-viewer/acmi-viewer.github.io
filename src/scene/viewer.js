// Renderer, camera rig, selection marker and screen labels.

import * as THREE from "three";
import { OrbitControls } from "../../vendor/OrbitControls.js";
import { World } from "./world.js";
import { Entities } from "./entities.js";
import { Trails } from "./trails.js";
import { KIND } from "../parser/acmi.js";
import { BUCKET, BUCKET_SIZE, BUCKET_MIN_PIXELS, bucketOf, colorOf } from "../palette.js";

const LABELLED = new Uint8Array(16);
LABELLED[KIND.PLANE] = 1;
LABELLED[KIND.HELI] = 1;
LABELLED[KIND.SHIP] = 1;

const MAX_LABELS = 90;
const DEG2RAD = Math.PI / 180;

// Picking is done in screen space, in pixels.
const PICK_MIN_PX = 15;   // hit radius floor, so distant icons stay clickable
const PICK_MAX_PX = 64;   // never look further than this from the pointer
const PICK_POINT_PX = 9;  // flares, chaff and shells get a tight radius
const POINT_PENALTY_PX = 12; // ...and only win when nothing else is near
const TIE_PX = 3;         // within this, the nearer object to the camera wins
const DRAG_PX = 5;        // movement past this is a drag, not a click

// Relative geometry: the line drawn from the watched unit to another one.
const REL_COLOR = 0x3ce07f;
const REL_LINES = 2;      // one pinned with shift, one following the pointer

export class Viewer {
  constructor(canvas, labelHost) {
    this.canvas = canvas;
    this.labelHost = labelHost;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      logarithmicDepthBuffer: true, // metres-to-hundreds-of-km in one scene
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(55, 1, 2, 3_000_000);
    this.camera.position.set(0, 30000, 60000);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = false;
    this.controls.minDistance = 15;
    this.controls.maxDistance = 900000;
    this.controls.maxPolarAngle = Math.PI * 0.499;
    this.controls.zoomSpeed = 2.5; // the view spans 15 m to 900 km, so notches have to bite
    // Inverted from the three.js default: left drag pans the map, right orbits.
    // OrbitControls already suppresses the context menu, so right-drag is safe.
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.PAN,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.ROTATE,
    };
    this.controls.panSpeed = 0.6;

    this.world = null;
    this.entities = null;
    this.trails = null;
    this.replay = null;

    this.follow = false;
    this.selected = -1;
    // The unit whose relative geometry is pinned against the selection, held
    // by index here and by timeline-wide id in main.js, the way selection is.
    this.related = -1;

    this.pickHandlers = [];
    this.doubleHandlers = [];
    this.followHandlers = [];
    this.relateHandlers = [];
    this.shiftGrab = false;
    this.shiftDown = false; // the hover readout only shows while shift is held
    this.hovered = -1;
    this.pointerX = 0;
    this.pointerY = 0;
    this.pointerInside = false;
    this.pointerDown = false;

    this.labels = [];
    this.labelOrder = [];

    this.buildSelectionMarker();
    this.buildRelationOverlay();
    this.bindInput();
    this.resize();
  }

  buildSelectionMarker() {
    const g = new THREE.Group();
    g.visible = false;

    const N = 48;
    const ring = new Float32Array((N + 1) * 3);
    for (let i = 0; i <= N; i++) {
      const a = (i / N) * Math.PI * 2;
      ring[i * 3] = Math.cos(a);
      ring[i * 3 + 2] = Math.sin(a);
    }
    const rg = new THREE.BufferGeometry();
    rg.setAttribute("position", new THREE.BufferAttribute(ring, 3));
    this.ringGeo = rg;
    this.selRing = new THREE.Line(rg, new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false }));
    this.selRing.renderOrder = 20;
    g.add(this.selRing);

    const dropPos = new Float32Array(6);
    const dg = new THREE.BufferGeometry();
    dg.setAttribute("position", new THREE.BufferAttribute(dropPos, 3).setUsage(THREE.DynamicDrawUsage));
    this.selDropPos = dropPos;
    this.selDrop = new THREE.Line(dg, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35, depthTest: false }));
    this.selDrop.renderOrder = 20;

    this.selGroup = g;
    this.scene.add(g);
    this.scene.add(this.selDrop);
    this.selDrop.visible = false;

    this.hovRing = new THREE.Line(
      rg,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, depthTest: false }),
    );
    this.hovRing.renderOrder = 19;
    this.hovRing.visible = false;
    this.scene.add(this.hovRing);
  }

  bindInput() {
    const el = this.canvas;
    let downX = 0, downY = 0, downT = 0;

    // Shift-click is ours, not the camera's. OrbitControls listens on the
    // canvas too and reads shift+left as an orbit, so the only way in front of
    // it is the capture phase on an ancestor: window sees the event first and
    // switches the controls off for the duration of the press. Held shift with
    // no button down is left alone, so shift+wheel still zooms.
    addEventListener("pointerdown", (e) => {
      if (e.target !== el || e.button !== 0 || !e.shiftKey) return;
      this.shiftGrab = true;
      this.controls.enabled = false;
    }, true);
    const release = () => {
      if (!this.shiftGrab) return;
      this.shiftGrab = false;
      this.controls.enabled = true;
    };
    addEventListener("pointerup", release, true);
    addEventListener("pointercancel", release, true);

    // The hover readout is gated on shift so an idle mouse resting on a busy
    // furball does not sprout tie-lines. Keyboard events carry the truth;
    // pointermove re-syncs it after the window lost focus mid-press.
    addEventListener("keydown", (e) => { if (e.key === "Shift") this.shiftDown = true; });
    addEventListener("keyup", (e) => { if (e.key === "Shift") this.shiftDown = false; });
    addEventListener("blur", () => { this.shiftDown = false; });

    el.addEventListener("pointerdown", (e) => {
      this.pointerDown = true;
      if (e.button !== 0) return;
      downX = e.clientX; downY = e.clientY; downT = performance.now();
    });
    el.addEventListener("pointerup", (e) => {
      this.pointerDown = false;
      this.pointerX = e.clientX;
      this.pointerY = e.clientY;
      this.pointerInside = true;
      if (e.button !== 0) return; // only the primary button selects
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (moved > DRAG_PX || performance.now() - downT > 400) return; // a drag, not a click
      const hit = this.pickAt(e.clientX, e.clientY);
      if (e.shiftKey) {
        // pinning a comparison never moves the selection, and never the camera
        for (const h of this.relateHandlers) h(hit);
        return;
      }
      for (const h of this.pickHandlers) h(hit);
    });
    el.addEventListener("pointermove", (e) => {
      this.pointerX = e.clientX;
      this.pointerY = e.clientY;
      this.pointerInside = true;
      this.shiftDown = e.shiftKey;
      // Dragging the map means "I am done following" - no need to deselect
      // first. Only a pan breaks the lock; orbiting and zooming are things you
      // legitimately want to do while still following.
      if (
        this.follow && this.pointerDown && !this.shiftGrab && (e.buttons & 1) !== 0 &&
        Math.hypot(e.clientX - downX, e.clientY - downY) > DRAG_PX
      ) {
        this.setFollow(false);
      }
    });
    el.addEventListener("dblclick", (e) => {
      if (e.shiftKey) return;
      const hit = this.pickAt(e.clientX, e.clientY);
      if (hit < 0) return;
      for (const h of this.doubleHandlers) h(hit);
    });
    el.addEventListener("pointerleave", () => { this.pointerInside = false; });
    el.addEventListener("pointercancel", () => { this.pointerDown = false; });
  }

  onPick(fn) { this.pickHandlers.push(fn); }
  onPickDouble(fn) { this.doubleHandlers.push(fn); }
  onFollowChange(fn) { this.followHandlers.push(fn); }
  /** Shift-click: the hit to pin against the selection, or -1 for empty space. */
  onRelate(fn) { this.relateHandlers.push(fn); }

  /**
   * Nearest object to a screen point, or -1.
   *
   * Screen space rather than a geometry raycast. The icons are deliberately
   * thin - a dart is mostly empty space inside its bounding box - so
   * triangle-accurate hits were almost impossible to land. Every object instead
   * gets a hit radius of at least PICK_MIN_PX, growing with the icon once it is
   * bigger than that on screen, and the candidate closest to the pointer wins.
   *
   * That is what makes a tight formation workable: the radius is fixed in
   * pixels, so zooming in spreads the group across more of the screen and the
   * hit areas separate with it, while zoomed out you still get whichever
   * aircraft your pointer is actually nearest.
   */
  pickAt(clientX, clientY) {
    const r = this.replay;
    const ents = this.entities;
    if (!r || !ents) return -1;

    const rect = this.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const w = rect.width;
    const h = rect.height;

    // world size that spans one pixel at unit distance
    const perPixel = (2 * Math.tan((this.camera.fov * DEG2RAD) / 2)) / Math.max(1, h);
    const cam = this.camera.position;
    const kinds = r.a.kind;
    const visible = ents.kindVisible;
    const v = _pick;

    let best = -1;
    let bestScore = Infinity;
    let bestDepth = Infinity;

    for (let s = 0; s < r.activeCount; s++) {
      const i = r.active[s];
      const kind = kinds[i];
      if (!visible[kind]) continue;

      const x = r.sx[s], y = r.sy[s], z = r.sz[s];
      v.set(x, y, z).project(this.camera);
      if (v.z > 1) continue; // behind the camera

      const dx = (v.x * 0.5 + 0.5) * w - px;
      const dy = (-v.y * 0.5 + 0.5) * h - py;
      const d2 = dx * dx + dy * dy;
      if (d2 > PICK_MAX_PX * PICK_MAX_PX) continue;

      const b = bucketOf(kind);
      const depth = Math.sqrt(
        (x - cam.x) * (x - cam.x) + (y - cam.y) * (y - cam.y) + (z - cam.z) * (z - cam.z),
      );

      let radius;
      if (b === BUCKET.POINT) {
        radius = PICK_POINT_PX;
      } else {
        // same sizing rule the renderer uses, expressed in pixels
        const iconPx = Math.max(
          BUCKET_SIZE[b] / (perPixel * Math.max(depth, 1e-3)),
          BUCKET_MIN_PIXELS[b],
        );
        radius = Math.max(PICK_MIN_PX, iconPx * 0.6);
      }
      if (d2 > radius * radius) continue;

      let score = Math.sqrt(d2);
      if (b === BUCKET.POINT) score += POINT_PENALTY_PX;

      if (score < bestScore - TIE_PX) {
        bestScore = score; bestDepth = depth; best = i;
      } else if (score < bestScore + TIE_PX && depth < bestDepth) {
        // effectively the same spot on screen: take whatever is in front
        if (score < bestScore) bestScore = score;
        bestDepth = depth; best = i;
      }
    }
    return best;
  }

  setReplay(replay) {
    this.dispose();
    this.replay = replay;
    this.hovered = -1;
    this.hovRing.visible = false;
    this.setRelated(-1);

    const b = replay.meta.bounds || { minX: -200000, maxX: 200000, minZ: -200000, maxZ: 200000 };
    const extent = Math.max(b.maxX - b.minX, b.maxZ - b.minZ, 60000) / 2;
    this.world = new World(this.scene, extent);
    this.entities = new Entities(this.scene, replay);
    this.trails = new Trails(this.scene, replay);
    this.extent = extent;
    this.frameAll();
  }

  dispose() {
    if (this.entities) { this.entities.dispose(); this.entities = null; }
    if (this.trails) { this.trails.dispose(); this.trails = null; }
    if (this.world) {
      for (const m of [this.world.sky, this.world.ground, this.world.grid]) {
        this.scene.remove(m);
        m.geometry.dispose();
        m.material.dispose();
      }
      for (const l of this.world.lights) this.scene.remove(l);
      this.world = null;
    }
    this.clearLabels();
  }

  frameAll() {
    const b = this.replay?.meta.bounds;
    const cx = b ? (b.minX + b.maxX) / 2 : 0;
    const cz = b ? (b.minZ + b.maxZ) / 2 : 0;
    const d = this.extent * 1.6;
    this.controls.target.set(cx, 0, cz);
    this.camera.position.set(cx, d * 0.55, cz + d);
    this.controls.update();
    this.setFollow(false);
  }

  select(i) {
    this.selected = i;
    if (this.entities) this.entities.selected = i;
    if (this.trails) this.trails.selected = i;
    this.selGroup.visible = i >= 0;
    this.selDrop.visible = i >= 0;
  }

  /** Pin another unit's relative geometry against the selection, or -1. */
  setRelated(i) {
    this.related = i;
    if (i < 0) this.hideRelations(0);
  }

  setFollow(on) {
    // Engaging follow keeps the camera exactly where it is; the next frame
    // carries it over to the target. Zoom and orbit stay under user control.
    const next = on && this.selected >= 0;
    if (next === this.follow) return;
    this.follow = next;
    if (!next) this.pivotToGround();
    for (const fn of this.followHandlers) fn(next);
  }

  /**
   * Slide the orbit pivot down the view axis until it meets the ground.
   *
   * Because the target only moves along the direction the camera is already
   * looking, the camera's position and orientation are untouched and the image
   * does not shift at all - only the depth of the pivot changes. That is what
   * stops you from orbiting around thin air at 30,000 ft after releasing a
   * unit you were following.
   */
  pivotToGround() {
    const cam = this.camera.position;
    if (cam.y <= 0) return false;
    const dir = _tmp.copy(this.controls.target).sub(cam);
    const len = dir.length();
    if (len < 1e-6) return false;
    dir.divideScalar(len);
    if (dir.y > -1e-4) return false; // level or looking up: never meets the ground

    // Keep the pivot inside the controls' distance limits, otherwise
    // OrbitControls clamps the radius on its next update and moves the camera.
    const hit = -cam.y / dir.y;
    const d = Math.min(Math.max(hit, this.controls.minDistance), this.controls.maxDistance);
    this.controls.target.copy(cam).addScaledVector(dir, d);
    this.controls.update();
    return true;
  }

  /**
   * Put a world point at the centre of the view. A rigid translation of both
   * camera and target, so view distance and angle come through untouched.
   */
  centerOnPoint(x, y, z) {
    const tgt = this.controls.target;
    this.camera.position.x += x - tgt.x;
    this.camera.position.y += y - tgt.y;
    this.camera.position.z += z - tgt.z;
    tgt.set(x, y, z);
  }

  /** Centre on an object, if it is present at the current time. */
  centerOn(i) {
    const r = this.replay;
    if (!r || i < 0 || !r.isActive(i) || r.a.count[i] === 0) return false;
    const s = r.slot(i);
    this.centerOnPoint(r.sx[s], r.sy[s], r.sz[s]);
    this.controls.update();
    return true;
  }

  /**
   * Pull the camera in to a readable distance from the selection, keeping the
   * direction it is already looking from. Follow deliberately preserves your
   * zoom, so this is the explicit way to close the distance.
   */
  zoomToSelection() {
    const r = this.replay;
    const i = this.selected;
    if (!r || i < 0 || !r.isActive(i)) return false;
    const s = r.slot(i);

    const want = CLOSE_DISTANCE[r.a.kind[i]] || 600;
    const dir = _tmp.copy(this.camera.position).sub(this.controls.target);
    if (dir.lengthSq() < 1) dir.set(0, 0.35, 1);
    dir.setLength(want); // distance only - the viewing angle is the user's

    this.controls.target.set(r.sx[s], r.sy[s], r.sz[s]);
    this.camera.position.copy(this.controls.target).add(dir);
    this.controls.update();
    return true;
  }

  /** Draw the world at the replay's current time. */
  render() {
    const r = this.replay;
    if (!r) return;

    if (this.follow && this.selected >= 0 && r.isActive(this.selected)) {
      // Carry the camera along by the target's own displacement rather than
      // restoring a stored offset. OrbitControls applies the wheel dolly the
      // moment the event arrives, so rewriting camera.position from a snapshot
      // taken last frame would throw every zoom away.
      const s = r.slot(this.selected);
      this.centerOnPoint(r.sx[s], r.sy[s], r.sz[s]);
    }

    this.controls.update();

    // near plane tracks the viewing distance so the log depth buffer stays sane
    const dist = this.camera.position.distanceTo(this.controls.target);
    this.camera.near = Math.max(1, dist * 0.0004);
    this.camera.far = Math.max(200000, this.extent * 8);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();

    // one hover resolve per frame, not per pointermove
    const hover = this.pointerInside && !this.pointerDown ? this.pickAt(this.pointerX, this.pointerY) : -1;
    if (hover !== this.hovered) {
      this.hovered = hover;
      this.canvas.style.cursor = hover >= 0 ? "pointer" : "";
    }
    this.entities.hovered = hover;

    this.world.follow(this.camera);
    this.entities.update(this.camera, this.height);
    this.trails.update();
    this.updateSelectionMarker();
    this.updateHoverMarker();
    this.updateRelations();
    this.renderer.render(this.scene, this.camera);
    this.updateLabels();
  }

  updateHoverMarker() {
    const r = this.replay;
    const i = this.hovered;
    if (i < 0 || i === this.selected || !r.isActive(i)) {
      this.hovRing.visible = false;
      return;
    }
    const s = r.slot(i);
    const x = r.sx[s], y = r.sy[s], z = r.sz[s];
    const cam = this.camera.position;
    const dist = Math.sqrt(
      (x - cam.x) * (x - cam.x) + (y - cam.y) * (y - cam.y) + (z - cam.z) * (z - cam.z),
    );
    this.hovRing.position.set(x, y, z);
    this.hovRing.scale.setScalar(Math.max(22, dist * 0.021));
    this.hovRing.visible = true;
  }

  updateSelectionMarker() {
    const r = this.replay;
    const i = this.selected;
    if (i < 0 || !r.isActive(i)) {
      this.selGroup.visible = false;
      this.selDrop.visible = false;
      return;
    }
    const s = r.slot(i);
    const x = r.sx[s], y = r.sy[s], z = r.sz[s];
    const dist = this.camera.position.distanceTo(new THREE.Vector3(x, y, z));
    const radius = Math.max(30, dist * 0.028);
    this.selGroup.position.set(x, y, z);
    this.selGroup.scale.setScalar(radius);
    this.selGroup.visible = true;

    this.selDropPos[0] = x; this.selDropPos[1] = y; this.selDropPos[2] = z;
    this.selDropPos[3] = x; this.selDropPos[4] = 0; this.selDropPos[5] = z;
    this.selDrop.geometry.attributes.position.needsUpdate = true;
    this.selDrop.visible = y > 50;
  }

  // --- relative geometry ----------------------------------------------------

  /**
   * The green tie-line between the watched unit and another one.
   *
   * Two of them: one pinned with shift, one that follows the pointer. Both are
   * drawn at once on purpose - pinning a bogey and then hovering a third
   * aircraft is exactly the comparison you want, and one line each keeps it
   * readable. Geometry is two vertices rewritten every frame, so frustum
   * culling has to be off: the bounding sphere would be stale a frame later.
   */
  buildRelationOverlay() {
    this.relations = [];
    for (let k = 0; k < REL_LINES; k++) {
      const pos = new Float32Array(6);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
      const line = new THREE.Line(
        g,
        new THREE.LineBasicMaterial({ color: REL_COLOR, transparent: true, opacity: 0.95, depthTest: false }),
      );
      line.renderOrder = 21;
      line.frustumCulled = false;
      line.visible = false;
      this.scene.add(line);
      this.relations.push({ line, pos, label: null, w: 0, h: 0 });
    }

    // the pinned partner gets a ring of its own; the hovered one already has one
    this.relRing = new THREE.Line(
      this.ringGeo,
      new THREE.LineBasicMaterial({ color: REL_COLOR, transparent: true, opacity: 0.8, depthTest: false }),
    );
    this.relRing.renderOrder = 21;
    this.relRing.visible = false;
    this.scene.add(this.relRing);
  }

  relLabel(k) {
    let el = this.relations[k].label;
    if (!el) {
      el = document.createElement("div");
      el.className = "rel-label";
      this.labelHost.appendChild(el);
      this.relations[k].label = el;
    }
    return el;
  }

  hideRelations(from) {
    for (let k = from; k < this.relations.length; k++) {
      this.relations[k].line.visible = false;
      if (this.relations[k].label) this.relations[k].label.style.display = "none";
    }
  }

  updateRelations() {
    const r = this.replay;
    const a = this.selected;
    let used = 0;
    let ring = -1;
    _placed.length = 0;

    if (r && a >= 0 && r.isActive(a)) {
      const pin = this.related;
      const hov = this.hovered;
      if (pin >= 0 && pin !== a && r.isActive(pin)) {
        this.drawRelation(used++, a, pin, true);
        ring = pin;
      }
      if (this.shiftDown && hov >= 0 && hov !== a && hov !== pin && r.isActive(hov)) {
        this.drawRelation(used++, a, hov, false);
      }
    }
    this.hideRelations(used);

    if (ring < 0) {
      this.relRing.visible = false;
    } else {
      const s = r.slot(ring);
      const x = r.sx[s], y = r.sy[s], z = r.sz[s];
      const cam = this.camera.position;
      const dist = Math.sqrt(
        (x - cam.x) * (x - cam.x) + (y - cam.y) * (y - cam.y) + (z - cam.z) * (z - cam.z),
      );
      this.relRing.position.set(x, y, z);
      this.relRing.scale.setScalar(Math.max(24, dist * 0.024));
      this.relRing.visible = true;
    }
  }

  /** One tie-line plus its readout: slant range, closure, height split. */
  drawRelation(k, a, b, pinned) {
    const r = this.replay;
    const sa = r.slot(a), sb = r.slot(b);
    const ax = r.sx[sa], ay = r.sy[sa], az = r.sz[sa];
    const bx = r.sx[sb], by = r.sy[sb], bz = r.sz[sb];
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const range = Math.sqrt(dx * dx + dy * dy + dz * dz);

    const rel = this.relations[k];
    const p = rel.pos;
    p[0] = ax; p[1] = ay; p[2] = az;
    p[3] = bx; p[4] = by; p[5] = bz;
    rel.line.geometry.attributes.position.needsUpdate = true;
    rel.line.material.opacity = pinned ? 0.95 : 0.55;
    rel.line.visible = true;

    // Closure is how fast the range is shrinking: the relative velocity
    // projected onto the line between them, positive when they are converging.
    let vc = 0;
    if (range > 1e-3) {
      vc = -(
        (r.svx[sb] - r.svx[sa]) * dx +
        (r.svy[sb] - r.svy[sa]) * dy +
        (r.svz[sb] - r.svz[sa]) * dz
      ) / range;
    }

    const el = this.relLabel(k);
    const txt = relationText(range, vc, dy);
    if (el.dataset.txt !== txt) {
      el.dataset.txt = txt;
      el.textContent = txt;
      // measured from the text rather than the DOM: reading offsetWidth here
      // would force a layout every frame, and the font is fixed-pitch anyway
      let cols = 0;
      for (const line of txt.split("\n")) cols = Math.max(cols, line.length);
      rel.w = cols * 6.4 + 16;
      rel.h = 34;
    }
    el.classList.toggle("pinned", pinned);

    const v = _v.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2).project(this.camera);
    if (v.z > 1) { el.style.display = "none"; return; }
    const sx = (v.x * 0.5 + 0.5) * this.width;
    let sy = (-v.y * 0.5 + 0.5) * this.height;
    // Both lines start at the same unit, so with the two partners close
    // together the readouts land on top of each other. Drop the later one
    // clear rather than letting them overlap into nonsense.
    for (const q of _placed) {
      if (Math.abs(sx - q.x) < (rel.w + q.w) / 2 && Math.abs(sy - q.y) < (rel.h + q.h) / 2) {
        sy = q.y + (rel.h + q.h) / 2 + 4;
      }
    }
    _placed.push({ x: sx, y: sy, w: rel.w, h: rel.h });
    el.style.display = "block";
    el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -50%)`;
  }

  // --- labels ---------------------------------------------------------------

  clearLabels() {
    for (const el of this.labels) el.remove();
    this.labels.length = 0;
  }

  labelEl(k) {
    let el = this.labels[k];
    if (!el) {
      el = document.createElement("div");
      el.className = "obj-label";
      this.labelHost.appendChild(el);
      this.labels[k] = el;
    }
    return el;
  }

  updateLabels() {
    const r = this.replay;
    if (!r || !this.showLabels) {
      for (const el of this.labels) el.style.display = "none";
      return;
    }

    const kinds = r.a.kind;
    const cam = this.camera.position;
    const cand = this.labelOrder;
    cand.length = 0;
    for (let s = 0; s < r.activeCount; s++) {
      const i = r.active[s];
      if (!LABELLED[kinds[i]] && i !== this.selected) continue;
      if (!this.entities.kindVisible[kinds[i]] && i !== this.selected) continue;
      const dx = r.sx[s] - cam.x, dy = r.sy[s] - cam.y, dz = r.sz[s] - cam.z;
      cand.push([dx * dx + dy * dy + dz * dz, s, i]);
    }
    cand.sort((a, b) => a[0] - b[0]);

    const v = _v;
    const w = this.width, h = this.height;
    // coarse occupancy grid: nearest label wins a cell, the rest are dropped
    const cw = 68, ch = 28;
    const gx = Math.ceil(w / cw) + 2, gy = Math.ceil(h / ch) + 2;
    if (!this.occ || this.occ.length < gx * gy) this.occ = new Int32Array(gx * gy);
    const occ = this.occ;
    this.occStamp = (this.occStamp || 0) + 1;
    const stamp = this.occStamp;

    let used = 0;
    for (let n = 0; n < cand.length && used < MAX_LABELS; n++) {
      const [, s, i] = cand[n];
      v.set(r.sx[s], r.sy[s], r.sz[s]).project(this.camera);
      if (v.z > 1 || v.x < -1.15 || v.x > 1.15 || v.y < -1.15 || v.y > 1.15) continue;
      const sx = (v.x * 0.5 + 0.5) * w;
      const sy = (-v.y * 0.5 + 0.5) * h;
      if (i !== this.selected) {
        // a label is about two cells wide; claim both so neighbours don't collide
        const col = Math.floor(sx / cw) + 1;
        const row = Math.floor(sy / ch) + 1;
        const a = row * gx + col;
        const b = a + 1;
        if (a < 0 || b >= occ.length || occ[a] === stamp || occ[b] === stamp) continue;
        occ[a] = stamp;
        occ[b] = stamp;
      }
      const el = this.labelEl(used++);
      el.style.display = "block";
      el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)`;
      const alt = Math.round(r.sy[s] * 3.28084 / 100) * 100;
      const spd = Math.round(Math.hypot(r.svx[s], r.svy[s], r.svz[s]) * 1.94384);
      const txt = `${r.label(i)}\n${alt}ft  ${spd}kt`;
      if (el.dataset.txt !== txt) {
        el.dataset.txt = txt;
        el.textContent = txt;
      }
      const sel = i === this.selected;
      const colHex = sel ? "#ffffff" : "#" + colorOf(r.color(i)).toString(16).padStart(6, "0");
      if (el.dataset.col !== colHex) {
        el.dataset.col = colHex;
        el.style.color = colHex;
      }
      el.classList.toggle("selected", sel);
    }
    for (let k = used; k < this.labels.length; k++) this.labels[k].style.display = "none";
  }

  resize() {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.width = w;
    this.height = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
  }
}

/**
 * Readout for the tie-line. Aviation units throughout: nautical miles once
 * they mean anything, feet inside that, knots of closure, and the time to the
 * merge while the two are actually converging.
 */
function relationText(range, vc, dAlt) {
  const kt = Math.round(vc * 1.94384);
  const ft = Math.round((dAlt * 3.28084) / 10) * 10;
  let s = `${fmtRange(range)}   Δ${signed(ft)} ft`;
  s += `
Vc ${signed(kt)} kt`;
  if (vc > 2.5) {
    const tti = range / vc;
    if (tti < 3600) s += `   T ${fmtTTI(tti)}`;
  }
  return s;
}

function fmtRange(m) {
  const nm = m / 1852;
  if (nm >= 10) return `${nm.toFixed(1)} nm`;
  if (nm >= 1) return `${nm.toFixed(2)} nm`;
  return `${Math.round(m * 3.28084).toLocaleString()} ft`;
}

function signed(n) {
  return (n < 0 ? "-" : "+") + Math.abs(n).toLocaleString();
}

function fmtTTI(sec) {
  const t = Math.round(sec);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

const _placed = []; // where this frame's readouts landed, for the nudge above
const _v = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _pick = new THREE.Vector3();

// Comfortable viewing distance per kind, in metres.
const CLOSE_DISTANCE = new Float32Array(16).fill(600);
CLOSE_DISTANCE[KIND.PLANE] = 700;
CLOSE_DISTANCE[KIND.HELI] = 400;
CLOSE_DISTANCE[KIND.SHIP] = 1500;
CLOSE_DISTANCE[KIND.VEHICLE] = 260;
CLOSE_DISTANCE[KIND.STATIC] = 400;
CLOSE_DISTANCE[KIND.HUMAN] = 150;
CLOSE_DISTANCE[KIND.MISSILE] = 300;
CLOSE_DISTANCE[KIND.BOMB] = 300;
