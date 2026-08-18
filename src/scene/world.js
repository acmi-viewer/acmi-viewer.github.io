// Static scenery: sky dome, ground, an adaptive grid and the lighting rig.

import * as THREE from "three";

const SKY_TOP = new THREE.Color(0x0a1424);
const SKY_HORIZON = new THREE.Color(0x2b4a6b);
const GROUND_COLOR = new THREE.Color(0x0d1219);

export class World {
  constructor(scene, extent) {
    // extent: half-size of the area of interest, in metres
    const reach = Math.max(extent * 3, 400000);
    this.reach = reach;

    scene.background = SKY_HORIZON.clone().multiplyScalar(0.45);
    scene.fog = new THREE.Fog(scene.background.clone(), extent * 0.35, reach * 1.1);

    this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(reach * 1.6, 32, 16),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        uniforms: {
          uTop: { value: SKY_TOP },
          uHorizon: { value: SKY_HORIZON },
        },
        vertexShader: `
          varying vec3 vDir;
          #include <common>
          #include <logdepthbuf_pars_vertex>
          void main() {
            vDir = normalize(position);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            #include <logdepthbuf_vertex>
          }`,
        fragmentShader: `
          varying vec3 vDir;
          uniform vec3 uTop;
          uniform vec3 uHorizon;
          #include <common>
          #include <logdepthbuf_pars_fragment>
          void main() {
            #include <logdepthbuf_fragment>
            float h = clamp(vDir.y * 1.4 + 0.06, -1.0, 1.0);
            vec3 c = mix(uHorizon, uTop, smoothstep(0.0, 0.75, h));
            c = mix(c, uHorizon * 0.55, smoothstep(0.0, -0.35, h));
            gl_FragColor = vec4(c, 1.0);
          }`,
      }),
    );
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -100;
    scene.add(this.sky);

    // opaque ground so the horizon reads correctly
    this.ground = new THREE.Mesh(
      new THREE.PlaneGeometry(reach * 4, reach * 4),
      new THREE.MeshBasicMaterial({ color: GROUND_COLOR, fog: true }),
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -30;
    this.ground.renderOrder = -50;
    scene.add(this.ground);

    // Grid drawn in the fragment shader so line density stays readable from a
    // hundred metres up to a few hundred kilometres out.
    this.gridMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: false,
      uniforms: {
        uNear: { value: new THREE.Color(0x2f6f8f) },
        uMajor: { value: new THREE.Color(0x63b0cf) },
        uReach: { value: reach },
      },
      vertexShader: `
        varying vec3 vWorld;
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorld = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: `
        varying vec3 vWorld;
        uniform vec3 uNear;
        uniform vec3 uMajor;
        uniform float uReach;
        #include <common>
        #include <logdepthbuf_pars_fragment>

        float gridMask(vec2 p, float step) {
          vec2 c = p / step;
          vec2 g = abs(fract(c - 0.5) - 0.5) / max(fwidth(c), 1e-6);
          return 1.0 - min(min(g.x, g.y), 1.0);
        }

        void main() {
          #include <logdepthbuf_fragment>
          vec2 p = vWorld.xz;
          float d = distance(vWorld, cameraPosition);
          float fade = 1.0 - smoothstep(uReach * 0.20, uReach * 0.95, d);
          if (fade <= 0.0) discard;

          float m1 = gridMask(p, 1000.0)   * 0.20;
          float m2 = gridMask(p, 10000.0)  * 0.42;
          float m3 = gridMask(p, 100000.0) * 0.85;

          float a = max(max(m1, m2), m3) * fade;
          if (a < 0.004) discard;
          vec3 col = mix(uNear, uMajor, smoothstep(0.42, 0.85, max(m2, m3)));
          gl_FragColor = vec4(col, a);
        }`,
    });
    this.grid = new THREE.Mesh(new THREE.PlaneGeometry(reach * 4, reach * 4), this.gridMaterial);
    this.grid.rotation.x = -Math.PI / 2;
    this.grid.renderOrder = -40;
    scene.add(this.grid);

    const hemi = new THREE.HemisphereLight(0xbcd8ff, 0x2a2f38, 2.1);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff0d8, 2.2);
    sun.position.set(0.45, 0.8, 0.35).normalize();
    scene.add(sun);
    this.lights = [hemi, sun];
  }

  /** Keep the sky and ground centred on the camera so they never run out. */
  follow(camera) {
    this.sky.position.copy(camera.position);
    this.ground.position.x = camera.position.x;
    this.ground.position.z = camera.position.z;
    this.grid.position.x = camera.position.x;
    this.grid.position.z = camera.position.z;
  }

  setGridVisible(v) {
    this.grid.visible = v;
  }
}
