import * as THREE from 'three';

/** Normalized flight input. Positive roll banks right; positive pitch climbs. */
export interface GameControl {
  roll: number;
  pitch: number;
  /** False returns the glider gently to neutral. Defaults to true. */
  active?: boolean;
  /** Optional tracker confidence in the 0..1 range. Values below .2 are ignored. */
  confidence?: number;
}

export interface GameStats {
  score: number;
  combo: number;
  altitude: number;
  /** Flight speed in world metres per second. */
  speed: number;
  /** One-based index of the gate currently being approached. */
  gateIndex: number;
  gatesPassed: number;
  totalGates: number;
  /** Current lap (this course contains one lap). */
  lap: number;
  lapsCompleted: number;
  /** Course progress in the 0..1 range. */
  progress: number;
  elapsed: number;
  paused: boolean;
  complete: boolean;
  grounded: boolean;
}

export interface GateResult {
  success: boolean;
  score: number;
  combo: number;
  /** The gate just crossed, one-based. */
  gateIndex: number;
}

export interface GliderGameOptions {
  onStats?: (stats: GameStats) => void;
  onGate?: (result: GateResult) => void;
  onCourseComplete?: (stats: GameStats) => void;
  onGroundContact?: () => void;
  seed?: number;
  pixelRatio?: number;
}

interface CourseGate {
  center: THREE.Vector3;
  normal: THREE.Vector3;
  group: THREE.Group;
  ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshStandardMaterial>;
  aura: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  innerRadius: number;
  crossed: boolean;
  success: boolean;
}

interface CallbackSet {
  onStats?: (stats: GameStats) => void;
  onGate?: (result: GateResult) => void;
  onCourseComplete?: (stats: GameStats) => void;
  onGroundContact?: () => void;
}

const PALETTE = {
  skyTop: 0x77aaa6,
  skyHorizon: 0xe1cda3,
  haze: 0xc6c49d,
  sun: 0xe36f4f,
  cream: 0xf3dfaa,
  paper: 0xe8cf91,
  ochre: 0xc99638,
  orange: 0xd6653f,
  wine: 0x733b33,
  sage: 0x78906a,
  grass: 0x617d57,
  grassDark: 0x446146,
  meadow: 0x668b54,
  meadowLight: 0x899c5e,
  soil: 0xa47f4d,
  river: 0x287e7a,
  riverLight: 0x78b8a6,
  riverBank: 0x8f8258,
  rock: 0x686f63,
  rockLight: 0x898b73,
  snow: 0xdcd8b6,
  pine: 0x284d3f,
  mountain: 0x4c6a59,
  mountainFar: 0x6f8170,
  asphalt: 0x4b5149,
  shadow: 0x253d37,
} as const;

const START_POSITION = new THREE.Vector3(0, 55, 590);
const WORLD_FORWARD = new THREE.Vector3(0, 0, -1);
const WORLD_UP = new THREE.Vector3(0, 1, 0);
// Deliberately relaxed: the player gets roughly 4.5–5 seconds to read and
// correct each gate instead of having to make rapid, full-range movements.
const CRUISE_SPEED = 33;
const MAX_ROLL = THREE.MathUtils.degToRad(44);
const MAX_PITCH = THREE.MathUtils.degToRad(18);
const TURN_RATE = THREE.MathUtils.degToRad(31);
const FIXED_STEP = 1 / 120;

const COURSE_POINTS: ReadonlyArray<readonly [number, number, number]> = [
  [0, 54, 430],
  [-22, 62, 270],
  [-40, 70, 110],
  [-22, 62, -50],
  [18, 56, -210],
  [42, 64, -370],
  [22, 72, -530],
  [-8, 62, -690],
];

/**
 * Self-contained Three.js flying course. The class owns the supplied canvas but
 * deliberately knows nothing about keyboard, mouse, or camera tracking.
 */
export class GliderGame {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly callbacks: CallbackSet;
  private readonly seed: number;
  private readonly glider = new THREE.Group();
  private readonly gates: CourseGate[] = [];
  private readonly balloons: THREE.Group[] = [];
  private readonly clouds: THREE.Group[] = [];

  private readonly previousPosition = new THREE.Vector3();
  private readonly forward = new THREE.Vector3(0, 0, -1);
  private readonly cameraTarget = new THREE.Vector3();
  private readonly desiredCameraPosition = new THREE.Vector3();
  private readonly desiredCameraTarget = new THREE.Vector3();
  private readonly desiredCameraUp = new THREE.Vector3(0, 1, 0);
  private readonly orientationTarget = new THREE.Quaternion();
  private readonly eulerTarget = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scratchA = new THREE.Vector3();
  private readonly scratchB = new THREE.Vector3();

  private rawControl: GameControl = { roll: 0, pitch: 0, active: false, confidence: 1 };
  private controlRoll = 0;
  private controlPitch = 0;
  private roll = 0;
  private pitch = 0;
  private yaw = 0;
  private currentGate = 0;
  private score = 0;
  private combo = 0;
  private elapsed = 0;
  private accumulator = 0;
  private statsTimer = 0;
  private visualTime = 0;
  private lastFrameTime = 0;
  private animationFrame = 0;
  private running = false;
  private complete = false;
  private grounded = false;
  private groundContactCooldown = 0;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, options: GliderGameOptions = {}) {
    this.canvas = canvas;
    this.callbacks = {
      onStats: options.onStats,
      onGate: options.onGate,
      onCourseComplete: options.onCourseComplete,
      onGroundContact: options.onGroundContact,
    };
    this.seed = (options.seed ?? 1976) >>> 0;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setPixelRatio(
      Math.min(options.pixelRatio ?? window.devicePixelRatio ?? 1, 2),
    );

    this.camera = new THREE.PerspectiveCamera(52, 1, 0.1, 2400);
    this.scene.background = new THREE.Color(PALETTE.skyHorizon);
    this.scene.fog = new THREE.Fog(PALETTE.haze, 270, 1050);

    this.createLighting();
    this.createSky();
    this.createTerrain();
    this.createMeadowPatches();
    this.createRiver();
    this.createBackdropMountains();
    this.createRunway();
    this.createForest();
    this.createRockOutcrops();
    this.createClouds();
    this.createBalloons();
    this.createCourse();
    this.createGlider();

    this.scene.add(this.glider);
    this.reset();
    this.resize();
    this.renderer.render(this.scene, this.camera);
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.lastFrameTime = performance.now();
    this.emitStats();
    this.animationFrame = requestAnimationFrame(this.onAnimationFrame);
  }

  pause(): void {
    if (this.disposed) return;
    this.running = false;
    if (this.animationFrame !== 0) {
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = 0;
    }
    this.emitStats();
  }

  reset(): void {
    if (this.disposed) return;

    this.rawControl = { roll: 0, pitch: 0, active: false, confidence: 1 };
    this.controlRoll = 0;
    this.controlPitch = 0;
    this.roll = 0;
    this.pitch = 0;
    this.yaw = 0;
    this.currentGate = 0;
    this.score = 0;
    this.combo = 0;
    this.elapsed = 0;
    this.accumulator = 0;
    this.statsTimer = 0;
    this.visualTime = 0;
    this.complete = false;
    this.grounded = false;
    this.groundContactCooldown = 0;

    this.glider.position.copy(START_POSITION);
    this.glider.quaternion.identity();
    this.previousPosition.copy(START_POSITION);

    this.camera.position.copy(START_POSITION).add(new THREE.Vector3(0, 6.5, 17));
    this.cameraTarget.copy(START_POSITION).add(new THREE.Vector3(0, 1.2, -18));
    this.camera.up.copy(WORLD_UP);
    this.camera.lookAt(this.cameraTarget);

    for (const gate of this.gates) {
      gate.crossed = false;
      gate.success = false;
    }
    this.refreshGateAppearance();
    this.emitStats();
    this.renderer.render(this.scene, this.camera);
  }

  setControl(control: GameControl): void {
    if (this.disposed) return;
    this.rawControl = {
      roll: clampFinite(control.roll, -1, 1),
      pitch: clampFinite(control.pitch, -1, 1),
      active: control.active ?? true,
      confidence: clampFinite(control.confidence ?? 1, 0, 1),
    };
  }

  getStats(): GameStats {
    const ground = this.terrainHeightAt(this.glider.position.x, this.glider.position.z);
    const altitude = Math.max(0, this.glider.position.y - ground);
    const crossed = Math.min(this.currentGate, this.gates.length);
    return {
      score: this.score,
      combo: this.combo,
      altitude: Math.round(altitude),
      speed: CRUISE_SPEED,
      gateIndex: Math.min(this.currentGate + 1, this.gates.length),
      gatesPassed: crossed,
      totalGates: this.gates.length,
      lap: 1,
      lapsCompleted: this.complete ? 1 : 0,
      progress: this.gates.length === 0 ? 0 : crossed / this.gates.length,
      elapsed: this.elapsed,
      paused: !this.running,
      complete: this.complete,
      grounded: this.grounded,
    };
  }

  resize(width = this.canvas.clientWidth, height = this.canvas.clientHeight): void {
    if (this.disposed) return;
    const safeWidth = Math.max(1, Math.round(width || window.innerWidth || 1));
    const safeHeight = Math.max(1, Math.round(height || window.innerHeight || 1));
    this.renderer.setSize(safeWidth, safeHeight, false);
    this.camera.aspect = safeWidth / safeHeight;
    this.camera.updateProjectionMatrix();
    if (!this.running) this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    if (this.disposed) return;
    this.pause();
    this.disposed = true;

    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    this.scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh) && !(object instanceof THREE.Line)) return;
      if (object.geometry instanceof THREE.BufferGeometry) geometries.add(object.geometry);
      const objectMaterial = object.material as THREE.Material | THREE.Material[];
      if (Array.isArray(objectMaterial)) {
        for (const material of objectMaterial) materials.add(material);
      } else if (objectMaterial) {
        materials.add(objectMaterial);
      }
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    this.renderer.dispose();
  }

  private readonly onAnimationFrame = (time: number): void => {
    if (!this.running || this.disposed) return;

    const frameDelta = Math.min(Math.max((time - this.lastFrameTime) / 1000, 0), 0.05);
    this.lastFrameTime = time;
    this.accumulator = Math.min(this.accumulator + frameDelta, FIXED_STEP * 8);

    while (this.accumulator >= FIXED_STEP) {
      this.step(FIXED_STEP);
      this.accumulator -= FIXED_STEP;
    }

    this.updateCamera(frameDelta);
    this.updateDecorations(frameDelta);
    this.renderer.render(this.scene, this.camera);
    this.animationFrame = requestAnimationFrame(this.onAnimationFrame);
  };

  private step(dt: number): void {
    this.elapsed += dt;
    this.statsTimer += dt;
    this.groundContactCooldown = Math.max(0, this.groundContactCooldown - dt);

    const trackingIsValid =
      (this.rawControl.active ?? true) && (this.rawControl.confidence ?? 1) >= 0.2;
    const requestedRoll = trackingIsValid ? this.rawControl.roll : 0;
    const requestedPitch = trackingIsValid ? this.rawControl.pitch : 0;

    this.controlRoll = damp(this.controlRoll, requestedRoll, 7.5, dt);
    this.controlPitch = damp(this.controlPitch, requestedPitch, 6.8, dt);

    this.roll = damp(this.roll, this.controlRoll * MAX_ROLL, 4.8, dt);
    this.pitch = damp(this.pitch, this.controlPitch * MAX_PITCH, 4.2, dt);

    // Soft ceiling feedback keeps the course comfortably framed without a hard clamp.
    if (this.glider.position.y > 180) {
      const ceilingCorrection = Math.min((this.glider.position.y - 180) / 80, 1);
      this.pitch = damp(this.pitch, -0.12 * ceilingCorrection, 2.2, dt);
    }

    // Positive input is a right bank. Negative yaw points the -Z forward vector right.
    this.yaw -= Math.sin(this.roll) * TURN_RATE * dt;
    this.eulerTarget.set(this.pitch, this.yaw, -this.roll, 'YXZ');
    this.orientationTarget.setFromEuler(this.eulerTarget);
    this.glider.quaternion.slerp(this.orientationTarget, 1 - Math.exp(-12 * dt));

    this.previousPosition.copy(this.glider.position);
    this.forward.copy(WORLD_FORWARD).applyQuaternion(this.glider.quaternion).normalize();
    this.glider.position.addScaledVector(this.forward, CRUISE_SPEED * dt);

    this.checkGateCrossing(this.previousPosition, this.glider.position);
    this.checkGroundContact();

    if (this.statsTimer >= 0.08) {
      this.statsTimer %= 0.08;
      this.emitStats();
    }
  }

  private updateCamera(dt: number): void {
    const smoothingDt = Math.max(dt, FIXED_STEP);
    this.forward.copy(WORLD_FORWARD).applyQuaternion(this.glider.quaternion).normalize();

    this.desiredCameraPosition
      .set(0, 5.6, 15.5)
      .applyQuaternion(this.glider.quaternion)
      .add(this.glider.position);
    // Keep the chase camera readable when the player pitches steeply.
    this.desiredCameraPosition.y += 2.1;

    this.desiredCameraTarget
      .copy(this.glider.position)
      .addScaledVector(this.forward, 18)
      .addScaledVector(WORLD_UP, 1.2);

    const positionBlend = 1 - Math.exp(-4.4 * smoothingDt);
    const targetBlend = 1 - Math.exp(-6 * smoothingDt);
    this.camera.position.lerp(this.desiredCameraPosition, positionBlend);
    this.cameraTarget.lerp(this.desiredCameraTarget, targetBlend);

    this.desiredCameraUp
      .copy(WORLD_UP)
      .lerp(this.scratchA.copy(WORLD_UP).applyQuaternion(this.glider.quaternion), 0.16)
      .normalize();
    this.camera.up.lerp(this.desiredCameraUp, 1 - Math.exp(-3.5 * smoothingDt)).normalize();
    this.camera.lookAt(this.cameraTarget);
  }

  private updateDecorations(dt: number): void {
    this.visualTime += dt;

    for (let index = 0; index < this.balloons.length; index += 1) {
      const balloon = this.balloons[index];
      const baseY = balloon.userData.baseY as number;
      const phase = balloon.userData.phase as number;
      balloon.position.y = baseY + Math.sin(this.visualTime * 0.42 + phase) * 2.2;
      balloon.rotation.y += dt * (index % 2 === 0 ? 0.08 : -0.06);
    }

    for (let index = 0; index < this.clouds.length; index += 1) {
      const cloud = this.clouds[index];
      const baseX = cloud.userData.baseX as number;
      const phase = cloud.userData.phase as number;
      cloud.position.x = baseX + Math.sin(this.visualTime * 0.035 + phase) * 18;
    }

    for (let index = 0; index < this.gates.length; index += 1) {
      const gate = this.gates[index];
      if (index === this.currentGate && !this.complete) {
        const pulse = 1 + Math.sin(this.visualTime * 3.2) * 0.035;
        gate.aura.scale.setScalar(pulse);
        gate.aura.material.opacity = 0.18 + Math.sin(this.visualTime * 3.2) * 0.06;
      }
    }
  }

  private checkGroundContact(): void {
    const terrain = this.terrainHeightAt(this.glider.position.x, this.glider.position.z);
    const minimumY = terrain + 2.1;
    if (this.glider.position.y > minimumY + 0.45) {
      this.grounded = false;
      return;
    }
    if (this.glider.position.y > minimumY) return;

    this.glider.position.y = minimumY;
    this.grounded = true;
    // A forgiving arcade-style flare lets the player recover instead of freezing.
    this.pitch = Math.max(this.pitch, 0.18);
    this.controlPitch = Math.max(this.controlPitch, 0.5);
    this.roll *= 0.75;
    if (this.groundContactCooldown <= 0) {
      this.groundContactCooldown = 1.25;
      this.emitStats();
      this.callbacks.onGroundContact?.();
    }
  }

  private checkGateCrossing(from: THREE.Vector3, to: THREE.Vector3): void {
    if (this.complete || this.currentGate >= this.gates.length) return;
    const gate = this.gates[this.currentGate];

    const before = this.scratchA.copy(from).sub(gate.center).dot(gate.normal);
    const after = this.scratchB.copy(to).sub(gate.center).dot(gate.normal);
    if (before > 0 || after < 0 || Math.abs(after - before) < 1e-6) return;

    const t = THREE.MathUtils.clamp(-before / (after - before), 0, 1);
    const intersection = this.scratchA.copy(from).lerp(to, t);
    const offset = this.scratchB.copy(intersection).sub(gate.center);
    const alongNormal = offset.dot(gate.normal);
    offset.addScaledVector(gate.normal, -alongNormal);
    const success = offset.length() <= gate.innerRadius;

    gate.crossed = true;
    gate.success = success;
    let pointsAwarded = 0;
    if (success) {
      this.combo += 1;
      pointsAwarded = 100 + (this.combo - 1) * 25;
      this.score += pointsAwarded;
    } else {
      this.combo = 0;
    }

    const crossedGateNumber = this.currentGate + 1;
    this.currentGate += 1;
    this.refreshGateAppearance();
    this.callbacks.onGate?.({
      success,
      score: pointsAwarded,
      combo: this.combo,
      gateIndex: crossedGateNumber,
    });
    this.emitStats();

    if (this.currentGate >= this.gates.length) {
      this.complete = true;
      this.score += 500 + this.combo * 50;
      this.refreshGateAppearance();
      const stats = this.getStats();
      this.callbacks.onStats?.({ ...stats });
      this.callbacks.onCourseComplete?.({ ...stats });
    }
  }

  private emitStats(): void {
    this.callbacks.onStats?.({ ...this.getStats() });
  }

  private refreshGateAppearance(): void {
    for (let index = 0; index < this.gates.length; index += 1) {
      const gate = this.gates[index];
      // A passed ring should leave the player's view immediately; at the slower
      // cruise speed a translucent ring can otherwise linger around the camera.
      gate.group.visible = !gate.crossed;
      gate.aura.visible = index === this.currentGate && !this.complete;

      if (gate.crossed) {
        gate.ring.material.color.setHex(gate.success ? PALETTE.sage : PALETTE.wine);
        gate.ring.material.emissive.setHex(gate.success ? 0x203224 : 0x3b1714);
        gate.ring.material.opacity = 0.28;
        gate.ring.material.transparent = true;
      } else if (index === this.currentGate) {
        gate.ring.material.color.setHex(PALETTE.cream);
        gate.ring.material.emissive.setHex(0x563317);
        gate.ring.material.emissiveIntensity = 0.75;
        gate.ring.material.opacity = 1;
        gate.ring.material.transparent = false;
      } else {
        gate.ring.material.color.setHex(PALETTE.ochre);
        gate.ring.material.emissive.setHex(0x24180a);
        gate.ring.material.emissiveIntensity = 0.28;
        gate.ring.material.opacity = 0.72;
        gate.ring.material.transparent = true;
      }
      gate.ring.material.needsUpdate = true;
    }
  }

  private createLighting(): void {
    const hemisphere = new THREE.HemisphereLight(PALETTE.skyTop, PALETTE.grassDark, 2.15);
    this.scene.add(hemisphere);

    const sun = new THREE.DirectionalLight(0xffe2ab, 3.1);
    sun.position.set(-220, 360, 170);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -260;
    sun.shadow.camera.right = 260;
    sun.shadow.camera.top = 260;
    sun.shadow.camera.bottom = -260;
    sun.shadow.camera.near = 40;
    sun.shadow.camera.far = 850;
    sun.shadow.bias = -0.0007;
    sun.target.position.set(0, 0, -80);
    this.scene.add(sun, sun.target);

    const warmFill = new THREE.AmbientLight(0xc99465, 0.55);
    this.scene.add(warmFill);
  }

  private createSky(): void {
    const skyGeometry = new THREE.SphereGeometry(1350, 24, 12);
    const skyMaterial = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        topColor: { value: new THREE.Color(PALETTE.skyTop) },
        horizonColor: { value: new THREE.Color(PALETTE.skyHorizon) },
      },
      vertexShader: `
        varying float vHeight;
        void main() {
          vHeight = normalize(position).y * 0.5 + 0.5;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 topColor;
        uniform vec3 horizonColor;
        varying float vHeight;
        void main() {
          float blend = smoothstep(0.32, 0.82, vHeight);
          gl_FragColor = vec4(mix(horizonColor, topColor, blend), 1.0);
        }
      `,
    });
    const sky = new THREE.Mesh(skyGeometry, skyMaterial);
    sky.position.set(0, -80, 0);
    sky.frustumCulled = false;
    sky.renderOrder = -10;
    this.scene.add(sky);

    const sunMaterial = new THREE.MeshBasicMaterial({
      color: PALETTE.sun,
      fog: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const sunDisc = new THREE.Mesh(new THREE.CircleGeometry(62, 40), sunMaterial);
    sunDisc.position.set(-370, 292, -760);
    sunDisc.rotation.y = 0;
    this.scene.add(sunDisc);

    const halo = new THREE.Mesh(
      new THREE.RingGeometry(68, 88, 40),
      new THREE.MeshBasicMaterial({
        color: PALETTE.paper,
        transparent: true,
        opacity: 0.24,
        side: THREE.DoubleSide,
        depthWrite: false,
        fog: false,
      }),
    );
    halo.position.copy(sunDisc.position).add(new THREE.Vector3(0, 0, 0.5));
    this.scene.add(halo);
  }

  private createTerrain(): void {
    const width = 1200;
    const depth = 1600;
    const columns = 64;
    const rows = 88;
    const positions: number[] = [];
    const colors: number[] = [];

    const addVertex = (x: number, z: number, color: THREE.Color): void => {
      positions.push(x, this.terrainHeightAt(x, z), z);
      colors.push(color.r, color.g, color.b);
    };

    for (let row = 0; row < rows; row += 1) {
      const z0 = depth / 2 - (row / rows) * depth;
      const z1 = depth / 2 - ((row + 1) / rows) * depth;
      for (let column = 0; column < columns; column += 1) {
        const x0 = -width / 2 + (column / columns) * width;
        const x1 = -width / 2 + ((column + 1) / columns) * width;
        const centerX = (x0 + x1) * 0.5;
        const centerZ = (z0 + z1) * 0.5;
        const faceColor = this.terrainColorAt(centerX, centerZ, column, row);

        if ((column + row) % 2 === 0) {
          addVertex(x0, z0, faceColor);
          addVertex(x0, z1, faceColor);
          addVertex(x1, z0, faceColor);
          addVertex(x1, z0, faceColor);
          addVertex(x0, z1, faceColor);
          addVertex(x1, z1, faceColor);
        } else {
          addVertex(x0, z0, faceColor);
          addVertex(x0, z1, faceColor);
          addVertex(x1, z1, faceColor);
          addVertex(x0, z0, faceColor);
          addVertex(x1, z1, faceColor);
          addVertex(x1, z0, faceColor);
        }
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: 1,
      emissive: 0x1d2621,
      emissiveIntensity: 0.18,
      metalness: 0,
    });
    const terrain = new THREE.Mesh(geometry, material);
    terrain.name = 'poster-terrain';
    terrain.receiveShadow = true;
    this.scene.add(terrain);
  }

  private terrainColorAt(x: number, z: number, column: number, row: number): THREE.Color {
    const height = this.terrainHeightAt(x, z);
    const sampleDistance = 7;
    const slopeX = this.terrainHeightAt(x + sampleDistance, z)
      - this.terrainHeightAt(x - sampleDistance, z);
    const slopeZ = this.terrainHeightAt(x, z + sampleDistance)
      - this.terrainHeightAt(x, z - sampleDistance);
    const slope = Math.hypot(slopeX, slopeZ) / (sampleDistance * 2);
    const patch = coordinateNoise(column, row, this.seed ^ 0x68bc21eb);
    const riverDistance = Math.abs(x - this.riverCenterAt(z));
    const meadowPattern =
      Math.sin(x * 0.028 + z * 0.007)
      + Math.sin(z * 0.017 - x * 0.009)
      + (patch - 0.5) * 1.7;

    let color: THREE.Color;
    if (height > 142) {
      color = new THREE.Color(PALETTE.rockLight);
    } else if (slope > 0.48 || height > 76) {
      color = new THREE.Color(patch > 0.48 ? PALETTE.rock : PALETTE.mountain);
    } else if (riverDistance < this.riverWidthAt(z) + 22 && height < 30) {
      color = new THREE.Color(patch > 0.48 ? PALETTE.meadow : PALETTE.sage);
    } else if (height < 32 && meadowPattern > 0.62) {
      color = new THREE.Color(PALETTE.meadowLight);
    } else if (height < 24 && patch < 0.14) {
      color = new THREE.Color(PALETTE.soil);
    } else if (height > 43) {
      color = new THREE.Color(PALETTE.grassDark);
    } else {
      color = new THREE.Color(patch > 0.56 ? PALETTE.meadow : PALETTE.grass);
    }

    return color.offsetHSL(
      (patch - 0.5) * 0.018,
      (patch - 0.5) * 0.045,
      (patch - 0.5) * 0.075,
    );
  }

  private createMeadowPatches(): void {
    const random = mulberry32(this.seed ^ 0x1f123bb5);
    const materials = [
      new THREE.MeshStandardMaterial({ color: PALETTE.meadowLight, flatShading: true, roughness: 1 }),
      new THREE.MeshStandardMaterial({ color: PALETTE.meadow, flatShading: true, roughness: 1 }),
      new THREE.MeshStandardMaterial({ color: PALETTE.sage, flatShading: true, roughness: 1 }),
    ];
    const patchCount = 16;

    for (let patchIndex = 0; patchIndex < patchCount; patchIndex += 1) {
      const z = -705 + random() * 1430;
      const side = random() < 0.5 ? -1 : 1;
      let x = this.riverCenterAt(z) + side * (46 + random() * 96);
      if (Math.abs(z - 615) < 105 && Math.abs(x) < 82) {
        x = side * (88 + random() * 34);
      }
      const radiusX = 17 + random() * 34;
      const radiusZ = 27 + random() * 43;
      const segments = 8 + (patchIndex % 3);
      const positions: number[] = [x, this.terrainHeightAt(x, z) + 0.19, z];
      const indices: number[] = [];

      for (let segment = 0; segment < segments; segment += 1) {
        const angle = (segment / segments) * Math.PI * 2;
        const wobble = 0.82 + random() * 0.33;
        const vertexX = x + Math.cos(angle) * radiusX * wobble;
        const vertexZ = z + Math.sin(angle) * radiusZ * wobble;
        positions.push(vertexX, this.terrainHeightAt(vertexX, vertexZ) + 0.2, vertexZ);
      }
      for (let segment = 0; segment < segments; segment += 1) {
        indices.push(0, ((segment + 1) % segments) + 1, segment + 1);
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setIndex(indices);
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      const patch = new THREE.Mesh(geometry, materials[patchIndex % materials.length]);
      patch.name = `meadow-patch-${patchIndex}`;
      patch.receiveShadow = true;
      this.scene.add(patch);
    }
  }

  private createRiver(): void {
    const segments = 144;
    const startZ = 790;
    const endZ = -790;

    const createRibbon = (
      name: string,
      widthScale: number,
      widthExtra: number,
      yOffset: number,
      colors: readonly [number, number],
      material: THREE.Material,
      followBanks: boolean,
    ): void => {
      const positions: number[] = [];
      const vertexColors: number[] = [];
      const indices: number[] = [];

      for (let index = 0; index <= segments; index += 1) {
        const progress = index / segments;
        const z = THREE.MathUtils.lerp(startZ, endZ, progress);
        const centerX = this.riverCenterAt(z);
        const width = this.riverWidthAt(z) * widthScale + widthExtra;
        const leftX = centerX - width;
        const rightX = centerX + width;
        const centerY = this.terrainHeightAt(centerX, z) + yOffset;
        const leftY = followBanks ? this.terrainHeightAt(leftX, z) + yOffset : centerY;
        const rightY = followBanks ? this.terrainHeightAt(rightX, z) + yOffset : centerY;
        const shade = coordinateNoise(index, segments, this.seed ^ 0x514e6f27);
        const color = new THREE.Color(colors[0]).lerp(
          new THREE.Color(colors[1]),
          0.12 + shade * 0.26,
        );

        positions.push(leftX, leftY, z, rightX, rightY, z);
        vertexColors.push(color.r, color.g, color.b, color.r, color.g, color.b);
        if (index < segments) {
          const offset = index * 2;
          indices.push(offset, offset + 1, offset + 2, offset + 1, offset + 3, offset + 2);
        }
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(vertexColors, 3));
      geometry.setIndex(indices);
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      const ribbon = new THREE.Mesh(geometry, material);
      ribbon.name = name;
      ribbon.receiveShadow = true;
      this.scene.add(ribbon);
    };

    createRibbon(
      'river-bank',
      1,
      3,
      0.09,
      [PALETTE.riverBank, PALETTE.soil],
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        flatShading: true,
        roughness: 1,
      }),
      true,
    );
    createRibbon(
      'valley-river',
      0.78,
      0,
      0.38,
      [PALETTE.river, PALETTE.riverLight],
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        flatShading: true,
        roughness: 0.28,
        metalness: 0.06,
        emissive: 0x153f3d,
        emissiveIntensity: 0.46,
      }),
      false,
    );
    createRibbon(
      'river-glint',
      0.08,
      0,
      0.42,
      [PALETTE.riverLight, PALETTE.cream],
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
      }),
      false,
    );
  }

  private riverCenterAt(z: number): number {
    const naturalMeander =
      -12
      + Math.sin((z + 90) * 0.0085) * 30
      + Math.sin((z - 40) * 0.0205) * 8;
    const runwayInfluence = THREE.MathUtils.clamp(1 - Math.abs(z - 615) / 180, 0, 1);
    return THREE.MathUtils.lerp(naturalMeander, 58, runwayInfluence * runwayInfluence);
  }

  private riverWidthAt(z: number): number {
    return 13.5
      + (Math.sin(z * 0.014) + 1) * 2.8
      + (Math.sin(z * 0.031 + 1.2) + 1) * 1.35;
  }

  private terrainHeightAt(x: number, z: number): number {
    const absoluteX = Math.abs(x);
    const sideStrength = THREE.MathUtils.clamp((absoluteX - 92) / 430, 0, 1);
    const rolling =
      Math.sin(x * 0.021 + z * 0.009) * 3.25
      + Math.sin(z * 0.019 - x * 0.004) * 2.45
      + Math.sin((x + z) * 0.011) * 1.9
      + Math.sin(x * 0.061 - z * 0.027) * (0.45 + sideStrength * 1.5);
    const valleyWallBase = Math.pow(Math.max(0, absoluteX - 112) / 420, 1.5) * 138;
    const wallRidges = sideStrength
      * (Math.sin(z * 0.015 + absoluteX * 0.006) * 10
        + Math.max(0, Math.sin(z * 0.032 - absoluteX * 0.011)) * 13);
    const northRise = Math.pow(Math.max(0, z - 585) / 230, 1.7) * 45;
    const southRise = Math.pow(Math.max(0, -z - 535) / 250, 1.45) * 58;
    const westernShelf = ellipticalMound(x, z, -238, 115, 145, 230, 24);
    const easternShelf = ellipticalMound(x, z, 226, -265, 165, 205, 21);
    const southKnoll = ellipticalMound(x, z, -168, -500, 105, 145, 15);
    const riverDistance = (x - this.riverCenterAt(z)) / 46;
    const riverCut = Math.exp(-riverDistance * riverDistance) * 2.8;
    return Math.max(
      1.6,
      7.5
      + rolling
      + valleyWallBase
      + wallRidges
      + northRise
      + southRise
      + westernShelf
      + easternShelf
      + southKnoll
      - riverCut,
    );
  }

  private createBackdropMountains(): void {
    const random = mulberry32(this.seed ^ 0x7f4a7c15);
    const materials = [
      new THREE.MeshStandardMaterial({ color: PALETTE.mountainFar, flatShading: true, roughness: 1 }),
      new THREE.MeshStandardMaterial({ color: PALETTE.mountain, flatShading: true, roughness: 1 }),
      new THREE.MeshStandardMaterial({ color: PALETTE.grassDark, flatShading: true, roughness: 1 }),
    ];
    const snowMaterial = new THREE.MeshStandardMaterial({
      color: PALETTE.snow,
      flatShading: true,
      roughness: 0.95,
    });

    for (let index = 0; index < 30; index += 1) {
      const side = index % 2 === 0 ? -1 : 1;
      const x = side * (350 + random() * 280);
      const z = 650 - random() * 1320;
      const radius = 72 + random() * 95;
      const height = 95 + random() * 155;
      const segments = 5 + (index % 3);
      const geometry = this.createMountainGeometry(radius, height, segments, random());
      const mountain = new THREE.Mesh(geometry, materials[index % materials.length]);
      const ground = this.terrainHeightAt(x, z);
      mountain.position.set(x, ground + height * 0.42, z);
      mountain.rotation.y = random() * Math.PI;
      mountain.receiveShadow = true;
      mountain.castShadow = index < 12;
      this.scene.add(mountain);

      if (height > 182 && index % 3 !== 1) {
        const cap = new THREE.Mesh(
          this.createMountainGeometry(radius * 0.31, height * 0.26, segments, random()),
          snowMaterial,
        );
        cap.position.set(x, ground + height * 0.8, z);
        cap.rotation.y = mountain.rotation.y + 0.08;
        cap.castShadow = mountain.castShadow;
        this.scene.add(cap);
      }
    }

    for (let index = 0; index < 9; index += 1) {
      const x = -520 + index * 130 + (random() - 0.5) * 55;
      const z = -700 - random() * 70;
      const radius = 92 + random() * 120;
      const height = 125 + random() * 170;
      const ground = this.terrainHeightAt(x, z);
      const mountain = new THREE.Mesh(
        this.createMountainGeometry(radius, height, 6 + (index % 2), random()),
        materials[index % 2],
      );
      mountain.position.set(x, ground + height * 0.42, z);
      mountain.rotation.y = random() * Math.PI;
      this.scene.add(mountain);

      if (height > 175) {
        const cap = new THREE.Mesh(
          this.createMountainGeometry(radius * 0.3, height * 0.25, 6 + (index % 2), random()),
          snowMaterial,
        );
        cap.position.set(x, ground + height * 0.8, z);
        cap.rotation.y = mountain.rotation.y;
        this.scene.add(cap);
      }
    }
  }

  private createMountainGeometry(
    radius: number,
    height: number,
    segments: number,
    seed: number,
  ): THREE.ConeGeometry {
    const geometry = new THREE.ConeGeometry(radius, height, segments, 3);
    const positions = geometry.attributes.position as THREE.BufferAttribute;
    const phase = seed * Math.PI * 2;

    for (let index = 0; index < positions.count; index += 1) {
      const x = positions.getX(index);
      const y = positions.getY(index);
      const z = positions.getZ(index);
      const angle = Math.atan2(z, x);
      const vertical = THREE.MathUtils.clamp(y / height + 0.5, 0, 1);
      const irregularity =
        1
        + Math.sin(angle * 3 + phase) * 0.075 * (1 - vertical * 0.45)
        + Math.sin(angle * 7 - phase * 0.7) * 0.045;
      positions.setXYZ(
        index,
        x * irregularity,
        y + Math.sin(angle * 2 + phase) * height * 0.025 * (1 - vertical),
        z * (irregularity + Math.sin(angle * 5 + phase) * 0.025),
      );
    }
    positions.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
  }

  private createRunway(): void {
    const runwayY = this.terrainHeightAt(0, 615) + 0.45;
    const runway = new THREE.Mesh(
      new THREE.BoxGeometry(30, 0.65, 172),
      new THREE.MeshStandardMaterial({ color: PALETTE.asphalt, roughness: 1 }),
    );
    runway.position.set(0, runwayY, 615);
    runway.receiveShadow = true;
    this.scene.add(runway);

    const stripeGeometry = new THREE.BoxGeometry(1.25, 0.08, 9);
    const stripeMaterial = new THREE.MeshStandardMaterial({ color: PALETTE.cream, roughness: 1 });
    const stripes = new THREE.InstancedMesh(stripeGeometry, stripeMaterial, 10);
    const matrix = new THREE.Matrix4();
    for (let index = 0; index < 10; index += 1) {
      matrix.makeTranslation(0, runwayY + 0.4, 681 - index * 14.7);
      stripes.setMatrixAt(index, matrix);
    }
    stripes.instanceMatrix.needsUpdate = true;
    this.scene.add(stripes);

    const thresholdMaterial = new THREE.MeshStandardMaterial({ color: PALETTE.paper, roughness: 1 });
    for (const z of [535, 695]) {
      const threshold = new THREE.Mesh(new THREE.BoxGeometry(23, 0.08, 2.4), thresholdMaterial);
      threshold.position.set(0, runwayY + 0.4, z);
      this.scene.add(threshold);
    }
  }

  private createForest(): void {
    const random = mulberry32(this.seed ^ 0x2ad31bc7);
    const count = 300;
    const trunkGeometry = new THREE.CylinderGeometry(0.48, 0.7, 4.2, 5);
    const lowerCrownGeometry = new THREE.ConeGeometry(3.4, 8.8, 6, 2);
    const upperCrownGeometry = new THREE.ConeGeometry(2.35, 6.6, 6, 1);
    const trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x72503a, flatShading: true, roughness: 1 });
    const crownMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1 });
    const trunks = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, count);
    const lowerCrowns = new THREE.InstancedMesh(lowerCrownGeometry, crownMaterial, count);
    const upperCrowns = new THREE.InstancedMesh(upperCrownGeometry, crownMaterial, count);
    const dummy = new THREE.Object3D();
    const pineColors = [new THREE.Color(PALETTE.pine), new THREE.Color(PALETTE.grassDark), new THREE.Color(0x355f4a)];
    const groves: ReadonlyArray<readonly [number, number, number, number]> = [
      [-215, 535, 115, 92],
      [230, 470, 110, 105],
      [-285, 300, 135, 120],
      [248, 170, 128, 125],
      [-220, 20, 115, 138],
      [285, -135, 142, 135],
      [-270, -310, 128, 145],
      [225, -465, 120, 132],
      [-190, -610, 105, 90],
      [185, -620, 108, 92],
    ];

    for (let index = 0; index < count; index += 1) {
      const grove = groves[index % groves.length];
      const angle = random() * Math.PI * 2;
      const radius = Math.pow(random(), 0.62);
      let x = grove[0] + Math.cos(angle) * grove[2] * radius;
      const z = THREE.MathUtils.clamp(
        grove[1] + Math.sin(angle) * grove[3] * radius,
        -690,
        735,
      );
      if (Math.abs(x) < 108) {
        x = Math.sign(grove[0]) * (108 + random() * 54);
      }
      x = THREE.MathUtils.clamp(x, -550, 550);
      const terrain = this.terrainHeightAt(x, z);
      const scale = 0.62 + random() * 0.76;
      const rotation = random() * Math.PI * 2;

      dummy.position.set(x, terrain + 2.1 * scale, z);
      dummy.rotation.set(0, rotation, 0);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(index, dummy.matrix);

      dummy.position.set(x, terrain + 7 * scale, z);
      dummy.rotation.set(0, rotation, 0);
      dummy.scale.set(scale, scale * (0.92 + random() * 0.18), scale);
      dummy.updateMatrix();
      lowerCrowns.setMatrixAt(index, dummy.matrix);
      lowerCrowns.setColorAt(index, pineColors[index % pineColors.length]);

      dummy.position.set(x, terrain + 11.1 * scale, z);
      dummy.rotation.set(0, rotation + 0.19, 0);
      dummy.scale.set(scale * 0.92, scale, scale * 0.92);
      dummy.updateMatrix();
      upperCrowns.setMatrixAt(index, dummy.matrix);
      upperCrowns.setColorAt(index, pineColors[(index + 1) % pineColors.length]);
    }

    trunks.instanceMatrix.needsUpdate = true;
    lowerCrowns.instanceMatrix.needsUpdate = true;
    upperCrowns.instanceMatrix.needsUpdate = true;
    if (lowerCrowns.instanceColor) lowerCrowns.instanceColor.needsUpdate = true;
    if (upperCrowns.instanceColor) upperCrowns.instanceColor.needsUpdate = true;
    trunks.castShadow = true;
    trunks.receiveShadow = true;
    lowerCrowns.castShadow = true;
    lowerCrowns.receiveShadow = true;
    upperCrowns.castShadow = true;
    upperCrowns.receiveShadow = true;
    this.scene.add(trunks, lowerCrowns, upperCrowns);
  }

  private createRockOutcrops(): void {
    const random = mulberry32(this.seed ^ 0x45d9f3b);
    const count = 118;
    const geometry = new THREE.DodecahedronGeometry(1, 0);
    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: 1,
    });
    const rocks = new THREE.InstancedMesh(geometry, material, count);
    const dummy = new THREE.Object3D();
    const colors = [
      new THREE.Color(PALETTE.rock),
      new THREE.Color(PALETTE.rockLight),
      new THREE.Color(PALETTE.mountain),
    ];

    for (let index = 0; index < count; index += 1) {
      let x: number;
      let z: number;
      let horizontalScale: number;
      let verticalScale: number;

      if (index < 46) {
        z = -700 + random() * 1415;
        const side = random() < 0.5 ? -1 : 1;
        x = this.riverCenterAt(z)
          + side * (this.riverWidthAt(z) + 3.5 + random() * 14);
        horizontalScale = 0.48 + random() * 1.08;
        verticalScale = 0.34 + random() * 0.72;
      } else {
        const side = random() < 0.5 ? -1 : 1;
        x = side * (125 + Math.pow(random(), 0.74) * 390);
        z = -650 + random() * 1340;
        const largeOutcrop = index >= 96;
        horizontalScale = largeOutcrop ? 3.8 + random() * 5.2 : 1.1 + random() * 2.8;
        verticalScale = largeOutcrop ? 3 + random() * 5.8 : 0.85 + random() * 2.5;
      }

      const terrain = this.terrainHeightAt(x, z);
      dummy.position.set(x, terrain + verticalScale * 0.62, z);
      dummy.rotation.set(random() * 0.45, random() * Math.PI * 2, random() * 0.32);
      dummy.scale.set(
        horizontalScale * (0.82 + random() * 0.4),
        verticalScale,
        horizontalScale * (0.72 + random() * 0.55),
      );
      dummy.updateMatrix();
      rocks.setMatrixAt(index, dummy.matrix);
      rocks.setColorAt(index, colors[index % colors.length]);
    }

    rocks.instanceMatrix.needsUpdate = true;
    if (rocks.instanceColor) rocks.instanceColor.needsUpdate = true;
    rocks.castShadow = true;
    rocks.receiveShadow = true;
    rocks.name = 'valley-rock-outcrops';
    this.scene.add(rocks);
  }

  private createClouds(): void {
    const random = mulberry32(this.seed ^ 0x1b873593);
    const cloudMaterial = new THREE.MeshBasicMaterial({
      color: PALETTE.cream,
      transparent: true,
      opacity: 0.63,
      depthWrite: false,
      fog: true,
    });
    const puffGeometry = new THREE.IcosahedronGeometry(1, 1);

    for (let index = 0; index < 9; index += 1) {
      const cloud = new THREE.Group();
      const puffCount = 3 + Math.floor(random() * 3);
      for (let puff = 0; puff < puffCount; puff += 1) {
        const mesh = new THREE.Mesh(puffGeometry, cloudMaterial);
        mesh.position.set((puff - puffCount * 0.5) * 7, random() * 2.5, (random() - 0.5) * 3);
        mesh.scale.set(6 + random() * 3, 2.2 + random() * 1.8, 3 + random() * 2);
        cloud.add(mesh);
      }
      cloud.position.set(-430 + random() * 860, 150 + random() * 125, 560 - random() * 1160);
      cloud.userData.baseX = cloud.position.x;
      cloud.userData.phase = random() * Math.PI * 2;
      this.clouds.push(cloud);
      this.scene.add(cloud);
    }
  }

  private createBalloons(): void {
    const random = mulberry32(this.seed ^ 0x3c6ef372);
    const envelopeColors = [PALETTE.orange, PALETTE.ochre, PALETTE.wine, PALETTE.paper];

    for (let index = 0; index < 6; index += 1) {
      const balloon = new THREE.Group();
      const envelope = new THREE.Mesh(
        new THREE.SphereGeometry(4.7, 9, 7),
        new THREE.MeshStandardMaterial({
          color: envelopeColors[index % envelopeColors.length],
          flatShading: true,
          roughness: 0.9,
        }),
      );
      envelope.scale.y = 1.28;
      envelope.castShadow = true;
      balloon.add(envelope);

      const band = new THREE.Mesh(
        new THREE.TorusGeometry(3.95, 0.22, 4, 14),
        new THREE.MeshStandardMaterial({ color: PALETTE.cream, flatShading: true, roughness: 1 }),
      );
      band.rotation.x = Math.PI / 2;
      balloon.add(band);

      const basket = new THREE.Mesh(
        new THREE.BoxGeometry(2.1, 1.45, 1.8),
        new THREE.MeshStandardMaterial({ color: 0x765038, roughness: 1 }),
      );
      basket.position.y = -7;
      basket.castShadow = true;
      balloon.add(basket);

      const ropeMaterial = new THREE.LineBasicMaterial({ color: PALETTE.wine, transparent: true, opacity: 0.75 });
      for (const x of [-0.8, 0.8]) {
        const ropeGeometry = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(x * 2.4, -3.7, 0),
          new THREE.Vector3(x, -6.3, 0),
        ]);
        balloon.add(new THREE.Line(ropeGeometry, ropeMaterial));
      }

      const side = index % 2 === 0 ? -1 : 1;
      balloon.position.set(
        side * (145 + random() * 250),
        100 + random() * 92,
        510 - random() * 980,
      );
      balloon.scale.setScalar(0.8 + random() * 0.55);
      balloon.userData.baseY = balloon.position.y;
      balloon.userData.phase = random() * Math.PI * 2;
      this.balloons.push(balloon);
      this.scene.add(balloon);
    }
  }

  private createCourse(): void {
    const centers = COURSE_POINTS.map(([x, y, z]) => new THREE.Vector3(x, y, z));
    const localZ = new THREE.Vector3(0, 0, 1);

    for (let index = 0; index < centers.length; index += 1) {
      const center = centers[index];
      const previous = index === 0 ? START_POSITION : centers[index - 1];
      const next = index === centers.length - 1
        ? this.scratchA.copy(center).add(this.scratchB.copy(center).sub(previous))
        : centers[index + 1];
      const normal = next.clone().sub(previous).normalize();
      const group = new THREE.Group();
      group.position.copy(center);
      group.quaternion.setFromUnitVectors(localZ, normal);

      const ringMaterial = new THREE.MeshStandardMaterial({
        color: PALETTE.ochre,
        emissive: 0x24180a,
        emissiveIntensity: 0.28,
        roughness: 0.72,
        metalness: 0,
      });
      const ring = new THREE.Mesh(new THREE.TorusGeometry(15.2, 1.15, 6, 40), ringMaterial);
      ring.castShadow = true;
      group.add(ring);

      const aura = new THREE.Mesh(
        new THREE.TorusGeometry(17.5, 0.22, 4, 44),
        new THREE.MeshBasicMaterial({
          color: PALETTE.cream,
          transparent: true,
          opacity: 0.2,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      group.add(aura);

      const markerGeometry = new THREE.OctahedronGeometry(0.68, 0);
      const markerMaterial = new THREE.MeshBasicMaterial({ color: PALETTE.orange, toneMapped: false });
      for (let marker = 0; marker < 4; marker += 1) {
        const angle = marker * Math.PI * 0.5 + Math.PI * 0.25;
        const lamp = new THREE.Mesh(markerGeometry, markerMaterial);
        lamp.position.set(Math.cos(angle) * 15.2, Math.sin(angle) * 15.2, 0);
        group.add(lamp);
      }

      group.name = `course-gate-${index + 1}`;
      this.scene.add(group);
      this.gates.push({
        center: center.clone(),
        normal,
        group,
        ring,
        aura,
        innerRadius: 13.5,
        crossed: false,
        success: false,
      });
    }
  }

  private createGlider(): void {
    const geometry = new THREE.BufferGeometry();
    const positions: number[] = [];
    const colors: number[] = [];

    const addTriangle = (
      a: readonly [number, number, number],
      b: readonly [number, number, number],
      c: readonly [number, number, number],
      color: number,
    ): void => {
      const tint = new THREE.Color(color);
      positions.push(...a, ...b, ...c);
      for (let index = 0; index < 3; index += 1) colors.push(tint.r, tint.g, tint.b);
    };

    const nose = [0, 0.15, -5.4] as const;
    const tail = [0, 0.18, 3.75] as const;
    const leftWing = [-6.4, -0.02, 2.4] as const;
    const rightWing = [6.4, -0.02, 2.4] as const;
    const keel = [0, -1.05, 2.35] as const;
    const crown = [0, 0.62, 1.6] as const;

    addTriangle(nose, leftWing, crown, PALETTE.cream);
    addTriangle(nose, crown, rightWing, PALETTE.paper);
    addTriangle(leftWing, tail, crown, PALETTE.ochre);
    addTriangle(crown, tail, rightWing, PALETTE.orange);
    addTriangle(nose, keel, leftWing, 0xcdb77d);
    addTriangle(nose, rightWing, keel, 0xb98e56);
    addTriangle(leftWing, keel, tail, PALETTE.wine);
    addTriangle(keel, rightWing, tail, 0x5b3630);
    addTriangle(nose, crown, keel, PALETTE.paper);
    addTriangle(crown, tail, keel, PALETTE.orange);

    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();

    const paperMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: 0.84,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    const airframe = new THREE.Mesh(geometry, paperMaterial);
    airframe.castShadow = true;
    airframe.receiveShadow = true;
    this.glider.add(airframe);

    const pilot = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.5, 1),
      new THREE.MeshStandardMaterial({ color: PALETTE.wine, flatShading: true, roughness: 0.8 }),
    );
    pilot.position.set(0, 0.78, 0.22);
    pilot.scale.set(0.8, 0.65, 1.25);
    pilot.castShadow = true;
    this.glider.add(pilot);

    const tailFinGeometry = new THREE.BufferGeometry();
    tailFinGeometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([
        0, 0.22, 1.9,
        0, 1.65, 3.35,
        0, 0.22, 3.6,
      ], 3),
    );
    tailFinGeometry.computeVertexNormals();
    const tailFin = new THREE.Mesh(
      tailFinGeometry,
      new THREE.MeshStandardMaterial({
        color: PALETTE.orange,
        side: THREE.DoubleSide,
        flatShading: true,
        roughness: 0.9,
      }),
    );
    tailFin.castShadow = true;
    this.glider.add(tailFin);

    this.glider.name = 'paper-glider';
  }
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  return THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * dt));
}

function clampFinite(value: number, minimum: number, maximum: number): number {
  return Number.isFinite(value) ? THREE.MathUtils.clamp(value, minimum, maximum) : 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function coordinateNoise(x: number, y: number, seed: number): number {
  let value = Math.imul(x + 0x9e3779b9, 0x85ebca6b);
  value ^= Math.imul(y + seed, 0xc2b2ae35);
  value ^= value >>> 16;
  value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15;
  return (value >>> 0) / 4294967295;
}

function ellipticalMound(
  x: number,
  z: number,
  centerX: number,
  centerZ: number,
  radiusX: number,
  radiusZ: number,
  height: number,
): number {
  const normalizedX = (x - centerX) / radiusX;
  const normalizedZ = (z - centerZ) / radiusZ;
  return Math.exp(-(normalizedX * normalizedX + normalizedZ * normalizedZ) * 1.45) * height;
}
