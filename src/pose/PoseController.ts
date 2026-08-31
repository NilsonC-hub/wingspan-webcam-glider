import { FilesetResolver, PoseLandmarker } from "@mediapipe/tasks-vision";

/** Pinned to the same MediaPipe build used by this project. */
export const DEFAULT_POSE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/wasm";

/** Official lightweight float16 pose model. */
export const DEFAULT_POSE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

export type PosePhase =
  | "idle"
  | "loading"
  | "requesting-camera"
  | "calibrating"
  | "tracking"
  | "error";

export interface PosePoint {
  x: number;
  y: number;
  z: number;
  visibility: number;
  presence: number;
}

export interface PoseKeypoints {
  leftShoulder: PosePoint;
  rightShoulder: PosePoint;
  leftElbow: PosePoint;
  rightElbow: PosePoint;
  leftWrist: PosePoint;
  rightWrist: PosePoint;
}

export interface PoseSample {
  /** Smoothed, dead-zoned control value in the range -1..1. */
  roll: number;
  /** Smoothed, dead-zoned control value in the range -1..1. */
  pitch: number;
  /** Neutral-offset roll before dead-zone, gain and smoothing. */
  rawRoll: number;
  /** Neutral-offset pitch before dead-zone, gain and smoothing. */
  rawPitch: number;
  /** Lowest presence/visibility confidence among the six control joints. */
  confidence: number;
  /** True after a stable T-pose has been held for the calibration duration. */
  calibrated: boolean;
  /** True only when this sample was produced from a currently visible pose. */
  tracking: boolean;
  /** True while briefly retaining the last good controls after landmark loss. */
  held: boolean;
  /** requestAnimationFrame / performance.now timestamp, in milliseconds. */
  timestamp: number;
  /** The six landmarks used by the controller, when currently available. */
  keypoints?: PoseKeypoints;
}

export interface PoseStatus {
  phase: PosePhase;
  message: string;
  /** 0..1 progress through the uninterrupted T-pose hold. */
  calibrationProgress: number;
  /** Included by PoseController; optional so callers can synthesize a status. */
  calibrated?: boolean;
  error?: string;
}

export interface PoseControllerCallbacks {
  onSample?: (sample: PoseSample) => void;
  onStatus?: (status: PoseStatus) => void;
}

export interface PoseControllerOptions {
  /** Pose inference rate. Values are constrained to the intended 20..30 Hz. */
  inferenceFps?: number;
  calibrationDurationMs?: number;
  confidenceThreshold?: number;
  deadzone?: number;
  smoothingMs?: number;
  lostPoseHoldMs?: number;
  rollGain?: number;
  pitchGain?: number;
  wasmRootUrl?: string;
  modelAssetUrl?: string;
  cameraConstraints?: MediaTrackConstraints;
}

interface ResolvedPoseControllerOptions {
  inferenceFps: number;
  calibrationDurationMs: number;
  confidenceThreshold: number;
  deadzone: number;
  smoothingMs: number;
  lostPoseHoldMs: number;
  rollGain: number;
  pitchGain: number;
  wasmRootUrl: string;
  modelAssetUrl: string;
  cameraConstraints: MediaTrackConstraints;
}

interface LandmarkLike {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
  presence?: number;
}

interface NeutralSample {
  roll: number;
  pitch: number;
}

const LANDMARK = {
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
} as const;

const SKELETON_CONNECTIONS: ReadonlyArray<
  readonly [keyof PoseKeypoints, keyof PoseKeypoints]
> = [
  ["leftShoulder", "rightShoulder"],
  ["leftShoulder", "leftElbow"],
  ["leftElbow", "leftWrist"],
  ["rightShoulder", "rightElbow"],
  ["rightElbow", "rightWrist"],
];

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const distance2D = (a: PosePoint, b: PosePoint): number =>
  Math.hypot(a.x - b.x, a.y - b.y);

const average = (values: readonly number[]): number =>
  values.length === 0
    ? 0
    : values.reduce((sum, value) => sum + value, 0) / values.length;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Browser-side webcam pose controller for the glider game.
 *
 * The third argument may be either a callbacks object or a direct sample callback:
 * `new PoseController(video, canvas, sample => ...)`.
 */
export class PoseController {
  private readonly video: HTMLVideoElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D | null;
  private readonly callbacks: PoseControllerCallbacks;
  private readonly options: ResolvedPoseControllerOptions;

  private stream: MediaStream | null = null;
  private landmarker: PoseLandmarker | null = null;
  private animationFrameId: number | null = null;
  private startPromise: Promise<void> | null = null;
  private operationId = 0;
  private running = false;

  private calibrated = false;
  private neutralRoll = 0;
  private neutralPitch = 0;
  private tPoseStartedAt: number | null = null;
  private neutralSamples: NeutralSample[] = [];

  private filteredRoll = 0;
  private filteredPitch = 0;
  private lastFilterTimestamp = 0;
  private lastDetectionTimestamp = -Infinity;
  private lastVideoTime = -1;
  private lastValidPoseAt = -Infinity;
  private lastGoodSample: PoseSample | null = null;

  private statusValue: PoseStatus = {
    phase: "idle",
    message: "准备启用摄像头",
    calibrationProgress: 0,
    calibrated: false,
  };

  public constructor(
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    callbacks: PoseControllerCallbacks | ((sample: PoseSample) => void) = {},
    options: PoseControllerOptions = {},
  ) {
    this.video = video;
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    // Keep the preview intuitive and ensure the independently positioned video
    // and overlay always receive exactly the same single mirror transform.
    this.video.style.transform = "scaleX(-1)";
    this.canvas.style.transform = "scaleX(-1)";
    this.callbacks =
      typeof callbacks === "function" ? { onSample: callbacks } : callbacks;
    this.options = {
      inferenceFps: clamp(options.inferenceFps ?? 25, 20, 30),
      calibrationDurationMs: Math.max(300, options.calibrationDurationMs ?? 700),
      confidenceThreshold: clamp(options.confidenceThreshold ?? 0.55, 0, 1),
      deadzone: clamp(options.deadzone ?? 0.08, 0, 0.45),
      smoothingMs: Math.max(1, options.smoothingMs ?? 95),
      lostPoseHoldMs: Math.max(0, options.lostPoseHoldMs ?? 220),
      rollGain: Math.max(0, options.rollGain ?? 1.35),
      pitchGain: Math.max(0, options.pitchGain ?? 1.05),
      wasmRootUrl: options.wasmRootUrl ?? DEFAULT_POSE_WASM_URL,
      modelAssetUrl: options.modelAssetUrl ?? DEFAULT_POSE_MODEL_URL,
      cameraConstraints: options.cameraConstraints ?? {
        facingMode: "user",
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30, max: 30 },
      },
    };
  }

  public get status(): Readonly<PoseStatus> {
    return this.statusValue;
  }

  public get isRunning(): boolean {
    return this.running;
  }

  /** Ask for camera access, load MediaPipe, then enter T-pose calibration. */
  public async start(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.running) {
      return;
    }

    this.running = true;
    const operationId = ++this.operationId;
    this.resetCalibrationState();

    const pendingStart = this.startInternal(operationId);
    this.startPromise = pendingStart;
    try {
      await pendingStart;
    } finally {
      if (this.startPromise === pendingStart) {
        this.startPromise = null;
      }
    }
  }

  /** Stop inference and release every camera track. Safe to call repeatedly. */
  public stop(): void {
    ++this.operationId;
    this.running = false;
    // Allow an immediate restart even if an older permission/model promise is
    // still settling; operationId prevents that stale work from taking over.
    this.startPromise = null;

    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }

    this.releaseResources();
    this.clearOverlay();
    this.setStatus("idle", "摄像头已关闭", 0);
  }

  /** Discard neutral offsets and require another uninterrupted T-pose. */
  public recalibrate(): void {
    this.resetCalibrationState();
    if (this.running && this.landmarker) {
      this.setStatus("calibrating", "请保持 T-Pose", 0);
    } else {
      this.setStatus("idle", "启动摄像头后进行 T-Pose 校准", 0);
    }
  }

  private async startInternal(operationId: number): Promise<void> {
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("当前浏览器不支持摄像头访问");
      }

      this.setStatus("requesting-camera", "正在请求摄像头权限", 0);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: this.options.cameraConstraints,
        audio: false,
      });

      if (!this.isCurrentOperation(operationId)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      this.stream = stream;
      this.video.autoplay = true;
      this.video.muted = true;
      this.video.playsInline = true;
      this.video.srcObject = stream;
      await this.waitForVideoMetadata();
      await this.video.play();

      if (!this.isCurrentOperation(operationId)) {
        return;
      }

      this.syncCanvasSize();
      this.setStatus("loading", "正在加载姿态识别模型", 0);
      const landmarker = await this.createLandmarker();

      if (!this.isCurrentOperation(operationId)) {
        landmarker.close();
        return;
      }

      this.landmarker = landmarker;
      this.lastDetectionTimestamp = -Infinity;
      this.lastVideoTime = -1;
      this.setStatus("calibrating", "请保持 T-Pose", 0);
      this.animationFrameId = requestAnimationFrame(this.onAnimationFrame);
    } catch (error) {
      if (!this.isCurrentOperation(operationId)) {
        return;
      }

      this.running = false;
      this.releaseResources();
      this.clearOverlay();
      const message = errorMessage(error);
      this.setStatus("error", message, 0, message);
      throw error instanceof Error ? error : new Error(message);
    }
  }

  private async createLandmarker(): Promise<PoseLandmarker> {
    const vision = await FilesetResolver.forVisionTasks(this.options.wasmRootUrl);
    const commonOptions = {
      runningMode: "VIDEO" as const,
      numPoses: 1,
      minPoseDetectionConfidence: this.options.confidenceThreshold,
      minPosePresenceConfidence: this.options.confidenceThreshold,
      minTrackingConfidence: Math.max(0.4, this.options.confidenceThreshold - 0.05),
    };

    try {
      return await PoseLandmarker.createFromOptions(vision, {
        ...commonOptions,
        baseOptions: {
          modelAssetPath: this.options.modelAssetUrl,
          delegate: "GPU",
        },
      });
    } catch {
      // Some browsers/devices cannot create the WebGL delegate. CPU is slower but
      // keeps the same API and is adequate at the capped 20..30 Hz inference rate.
      return PoseLandmarker.createFromOptions(vision, {
        ...commonOptions,
        baseOptions: { modelAssetPath: this.options.modelAssetUrl },
      });
    }
  }

  private readonly onAnimationFrame = (timestamp: number): void => {
    if (!this.running) {
      return;
    }

    this.animationFrameId = requestAnimationFrame(this.onAnimationFrame);
    if (
      !this.landmarker ||
      this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return;
    }

    const intervalMs = 1000 / this.options.inferenceFps;
    if (timestamp - this.lastDetectionTimestamp < intervalMs) {
      return;
    }

    // Avoid processing the same decoded camera frame more than once.
    if (this.video.currentTime === this.lastVideoTime) {
      return;
    }

    this.lastDetectionTimestamp = timestamp;
    this.lastVideoTime = this.video.currentTime;

    try {
      const result = this.landmarker.detectForVideo(this.video, timestamp);
      const landmarks = result.landmarks[0] as LandmarkLike[] | undefined;
      this.processLandmarks(landmarks, timestamp);
    } catch {
      // A transient decode/inference failure behaves like a missing pose. The next
      // animation frame can recover without tearing down the camera or model.
      this.processLandmarks(undefined, timestamp);
    }
  };

  private processLandmarks(
    landmarks: readonly LandmarkLike[] | undefined,
    timestamp: number,
  ): void {
    const keypoints = landmarks ? this.extractKeypoints(landmarks) : null;
    if (!keypoints) {
      this.clearOverlay();
      this.handleUnavailablePose(timestamp, 0);
      return;
    }

    const confidence = this.poseConfidence(keypoints);
    if (confidence < this.options.confidenceThreshold) {
      this.drawSkeleton(keypoints, "low-confidence");
      this.handleUnavailablePose(timestamp, confidence);
      return;
    }

    const shoulderWidth = distance2D(
      keypoints.leftShoulder,
      keypoints.rightShoulder,
    );
    if (shoulderWidth < 0.025) {
      this.drawSkeleton(keypoints, "low-confidence");
      this.handleUnavailablePose(timestamp, confidence);
      return;
    }

    const absoluteRoll =
      (keypoints.rightWrist.y - keypoints.leftWrist.y) / shoulderWidth;
    const wristMidY = (keypoints.leftWrist.y + keypoints.rightWrist.y) / 2;
    const shoulderMidY =
      (keypoints.leftShoulder.y + keypoints.rightShoulder.y) / 2;
    const absolutePitch = (shoulderMidY - wristMidY) / shoulderWidth;

    if (!this.calibrated) {
      this.processCalibration(
        keypoints,
        absoluteRoll,
        absolutePitch,
        timestamp,
        confidence,
      );
      return;
    }

    this.lastValidPoseAt = timestamp;
    const rawRoll = absoluteRoll - this.neutralRoll;
    const rawPitch = absolutePitch - this.neutralPitch;
    const rollTarget = clamp(
      this.applyDeadzone(rawRoll) * this.options.rollGain,
      -1,
      1,
    );
    const pitchTarget = clamp(
      this.applyDeadzone(rawPitch) * this.options.pitchGain,
      -1,
      1,
    );

    this.smoothTowards(rollTarget, pitchTarget, timestamp);
    const sample: PoseSample = {
      roll: this.filteredRoll,
      pitch: this.filteredPitch,
      rawRoll,
      rawPitch,
      confidence,
      calibrated: true,
      tracking: true,
      held: false,
      timestamp,
      keypoints,
    };

    this.lastGoodSample = sample;
    this.drawSkeleton(keypoints, "tracking");
    this.setStatus("tracking", "姿态控制已连接", 1);
    this.emitSample(sample);
  }

  private processCalibration(
    keypoints: PoseKeypoints,
    absoluteRoll: number,
    absolutePitch: number,
    timestamp: number,
    confidence: number,
  ): void {
    const isTPose = this.isTPose(keypoints);
    this.drawSkeleton(keypoints, isTPose ? "t-pose" : "calibrating");

    if (!isTPose) {
      this.tPoseStartedAt = null;
      this.neutralSamples = [];
      this.setStatus("calibrating", "展开双臂，保持 T-Pose", 0);
      this.emitSample({
        roll: 0,
        pitch: 0,
        rawRoll: absoluteRoll,
        rawPitch: absolutePitch,
        confidence,
        calibrated: false,
        tracking: true,
        held: false,
        timestamp,
        keypoints,
      });
      return;
    }

    if (this.tPoseStartedAt === null) {
      this.tPoseStartedAt = timestamp;
      this.neutralSamples = [];
    }
    this.neutralSamples.push({ roll: absoluteRoll, pitch: absolutePitch });

    const elapsed = timestamp - this.tPoseStartedAt;
    const progress = clamp(elapsed / this.options.calibrationDurationMs, 0, 1);
    if (progress < 1) {
      this.setStatus(
        "calibrating",
        `保持不动 ${Math.round(progress * 100)}%`,
        progress,
      );
      this.emitSample({
        roll: 0,
        pitch: 0,
        rawRoll: absoluteRoll,
        rawPitch: absolutePitch,
        confidence,
        calibrated: false,
        tracking: true,
        held: false,
        timestamp,
        keypoints,
      });
      return;
    }

    this.neutralRoll = average(this.neutralSamples.map((sample) => sample.roll));
    this.neutralPitch = average(this.neutralSamples.map((sample) => sample.pitch));
    this.calibrated = true;
    this.filteredRoll = 0;
    this.filteredPitch = 0;
    this.lastFilterTimestamp = timestamp;
    this.lastValidPoseAt = timestamp;

    const sample: PoseSample = {
      roll: 0,
      pitch: 0,
      rawRoll: absoluteRoll - this.neutralRoll,
      rawPitch: absolutePitch - this.neutralPitch,
      confidence,
      calibrated: true,
      tracking: true,
      held: false,
      timestamp,
      keypoints,
    };
    this.lastGoodSample = sample;
    this.setStatus("tracking", "校准完成，开始飞行", 1);
    this.emitSample(sample);
  }

  private handleUnavailablePose(timestamp: number, confidence: number): void {
    if (!this.calibrated) {
      this.tPoseStartedAt = null;
      this.neutralSamples = [];
      this.setStatus("calibrating", "请站到镜头中，展开双臂", 0);
      this.emitSample({
        roll: 0,
        pitch: 0,
        rawRoll: 0,
        rawPitch: 0,
        confidence,
        calibrated: false,
        tracking: false,
        held: false,
        timestamp,
      });
      return;
    }

    const held =
      this.lastGoodSample !== null &&
      timestamp - this.lastValidPoseAt <= this.options.lostPoseHoldMs;

    if (held && this.lastGoodSample) {
      const sample: PoseSample = {
        ...this.lastGoodSample,
        confidence,
        tracking: false,
        held: true,
        timestamp,
        keypoints: undefined,
      };
      this.emitSample(sample);
      return;
    }

    // Once the short hold expires, smoothly centre the controls instead of
    // leaving the aircraft locked in a turn indefinitely.
    this.smoothTowards(0, 0, timestamp);
    this.emitSample({
      roll: this.filteredRoll,
      pitch: this.filteredPitch,
      rawRoll: 0,
      rawPitch: 0,
      confidence,
      calibrated: true,
      tracking: false,
      held: false,
      timestamp,
    });
  }

  private extractKeypoints(
    landmarks: readonly LandmarkLike[],
  ): PoseKeypoints | null {
    if (landmarks.length <= LANDMARK.rightWrist) {
      return null;
    }

    const point = (index: number): PosePoint | null => {
      const landmark = landmarks[index];
      if (
        !landmark ||
        !Number.isFinite(landmark.x) ||
        !Number.isFinite(landmark.y)
      ) {
        return null;
      }
      return {
        x: landmark.x,
        y: landmark.y,
        z: Number.isFinite(landmark.z) ? (landmark.z as number) : 0,
        visibility: clamp(landmark.visibility ?? 1, 0, 1),
        presence: clamp(landmark.presence ?? 1, 0, 1),
      };
    };

    const leftShoulder = point(LANDMARK.leftShoulder);
    const rightShoulder = point(LANDMARK.rightShoulder);
    const leftElbow = point(LANDMARK.leftElbow);
    const rightElbow = point(LANDMARK.rightElbow);
    const leftWrist = point(LANDMARK.leftWrist);
    const rightWrist = point(LANDMARK.rightWrist);
    if (
      !leftShoulder ||
      !rightShoulder ||
      !leftElbow ||
      !rightElbow ||
      !leftWrist ||
      !rightWrist
    ) {
      return null;
    }

    return {
      leftShoulder,
      rightShoulder,
      leftElbow,
      rightElbow,
      leftWrist,
      rightWrist,
    };
  }

  private poseConfidence(keypoints: PoseKeypoints): number {
    return Math.min(
      ...Object.values(keypoints).map((point) =>
        Math.min(point.visibility, point.presence),
      ),
    );
  }

  private isTPose(keypoints: PoseKeypoints): boolean {
    const shoulderWidth = distance2D(
      keypoints.leftShoulder,
      keypoints.rightShoulder,
    );
    if (shoulderWidth < 0.025) {
      return false;
    }

    const leftElbowAngle = this.jointAngle(
      keypoints.leftShoulder,
      keypoints.leftElbow,
      keypoints.leftWrist,
    );
    const rightElbowAngle = this.jointAngle(
      keypoints.rightShoulder,
      keypoints.rightElbow,
      keypoints.rightWrist,
    );
    const handSpan = distance2D(keypoints.leftWrist, keypoints.rightWrist);
    const wristsLevel =
      Math.abs(keypoints.leftWrist.y - keypoints.rightWrist.y) <=
      shoulderWidth * 0.42;
    const armsNearShoulders =
      Math.abs(keypoints.leftWrist.y - keypoints.leftShoulder.y) <=
        shoulderWidth * 0.7 &&
      Math.abs(keypoints.rightWrist.y - keypoints.rightShoulder.y) <=
        shoulderWidth * 0.7;

    return (
      leftElbowAngle >= 150 &&
      rightElbowAngle >= 150 &&
      handSpan >= shoulderWidth * 2.15 &&
      wristsLevel &&
      armsNearShoulders
    );
  }

  private jointAngle(a: PosePoint, vertex: PosePoint, c: PosePoint): number {
    const firstX = a.x - vertex.x;
    const firstY = a.y - vertex.y;
    const secondX = c.x - vertex.x;
    const secondY = c.y - vertex.y;
    const denominator =
      Math.hypot(firstX, firstY) * Math.hypot(secondX, secondY);
    if (denominator < 1e-6) {
      return 0;
    }
    const cosine = clamp(
      (firstX * secondX + firstY * secondY) / denominator,
      -1,
      1,
    );
    return (Math.acos(cosine) * 180) / Math.PI;
  }

  private applyDeadzone(value: number): number {
    const magnitude = Math.abs(value);
    if (magnitude <= this.options.deadzone) {
      return 0;
    }
    return (
      Math.sign(value) *
      ((magnitude - this.options.deadzone) / (1 - this.options.deadzone))
    );
  }

  private smoothTowards(
    rollTarget: number,
    pitchTarget: number,
    timestamp: number,
  ): void {
    const fallbackDelta = 1000 / this.options.inferenceFps;
    const deltaMs =
      this.lastFilterTimestamp > 0
        ? clamp(timestamp - this.lastFilterTimestamp, 1, 250)
        : fallbackDelta;
    const alpha = 1 - Math.exp(-deltaMs / this.options.smoothingMs);
    this.filteredRoll += (rollTarget - this.filteredRoll) * alpha;
    this.filteredPitch += (pitchTarget - this.filteredPitch) * alpha;
    this.lastFilterTimestamp = timestamp;
  }

  private drawSkeleton(
    keypoints: PoseKeypoints,
    state: "low-confidence" | "calibrating" | "t-pose" | "tracking",
  ): void {
    if (!this.context) {
      return;
    }

    this.syncCanvasSize();
    const context = this.context;
    const width = this.canvas.width;
    const height = this.canvas.height;
    context.clearRect(0, 0, width, height);

    const colour =
      state === "tracking"
        ? "#63f5ff"
        : state === "t-pose"
          ? "#86ff9f"
          : state === "low-confidence"
            ? "#ff7188"
            : "#ffc86b";
    // Both the video and canvas are mirrored once with the same CSS transform,
    // so landmarks stay in their native image coordinates while drawing.
    const toCanvas = (point: PosePoint): [number, number] => [
      point.x * width,
      point.y * height,
    ];

    context.save();
    context.lineCap = "round";
    context.lineJoin = "round";

    for (const [fromKey, toKey] of SKELETON_CONNECTIONS) {
      const [fromX, fromY] = toCanvas(keypoints[fromKey]);
      const [toX, toY] = toCanvas(keypoints[toKey]);

      context.beginPath();
      context.moveTo(fromX, fromY);
      context.lineTo(toX, toY);
      context.lineWidth = 9;
      context.strokeStyle = "rgba(5, 13, 24, 0.62)";
      context.stroke();

      context.beginPath();
      context.moveTo(fromX, fromY);
      context.lineTo(toX, toY);
      context.lineWidth = 4;
      context.strokeStyle = colour;
      context.stroke();
    }

    for (const point of Object.values(keypoints)) {
      const [x, y] = toCanvas(point);
      context.beginPath();
      context.arc(x, y, 7, 0, Math.PI * 2);
      context.fillStyle = "rgba(5, 13, 24, 0.78)";
      context.fill();
      context.beginPath();
      context.arc(x, y, 4, 0, Math.PI * 2);
      context.fillStyle = colour;
      context.fill();
    }

    context.restore();
  }

  private syncCanvasSize(): void {
    const width = this.video.videoWidth || 1280;
    const height = this.video.videoHeight || 720;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  private clearOverlay(): void {
    this.context?.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private resetCalibrationState(): void {
    this.calibrated = false;
    this.neutralRoll = 0;
    this.neutralPitch = 0;
    this.tPoseStartedAt = null;
    this.neutralSamples = [];
    this.filteredRoll = 0;
    this.filteredPitch = 0;
    this.lastFilterTimestamp = 0;
    this.lastValidPoseAt = -Infinity;
    this.lastGoodSample = null;
  }

  private waitForVideoMetadata(): Promise<void> {
    if (this.video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timeoutId = window.setTimeout(() => {
        cleanup();
        reject(new Error("等待摄像头画面超时"));
      }, 12_000);

      const onLoaded = (): void => {
        cleanup();
        resolve();
      };
      const onError = (): void => {
        cleanup();
        reject(new Error("无法读取摄像头画面"));
      };
      const cleanup = (): void => {
        window.clearTimeout(timeoutId);
        this.video.removeEventListener("loadedmetadata", onLoaded);
        this.video.removeEventListener("error", onError);
      };

      this.video.addEventListener("loadedmetadata", onLoaded, { once: true });
      this.video.addEventListener("error", onError, { once: true });
    });
  }

  private releaseResources(): void {
    if (this.landmarker) {
      this.landmarker.close();
      this.landmarker = null;
    }

    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }

    this.video.pause();
    this.video.srcObject = null;
  }

  private isCurrentOperation(operationId: number): boolean {
    return this.running && operationId === this.operationId;
  }

  private setStatus(
    phase: PosePhase,
    message: string,
    calibrationProgress: number,
    error?: string,
  ): void {
    const next: PoseStatus = {
      phase,
      message,
      calibrationProgress: clamp(calibrationProgress, 0, 1),
      calibrated: this.calibrated,
      ...(error ? { error } : {}),
    };

    if (
      next.phase === this.statusValue.phase &&
      next.message === this.statusValue.message &&
      next.calibrationProgress === this.statusValue.calibrationProgress &&
      next.calibrated === this.statusValue.calibrated &&
      next.error === this.statusValue.error
    ) {
      return;
    }

    this.statusValue = next;
    try {
      this.callbacks.onStatus?.(next);
    } catch (error) {
      console.error("PoseController onStatus callback failed", error);
    }
  }

  private emitSample(sample: PoseSample): void {
    try {
      this.callbacks.onSample?.(sample);
    } catch (error) {
      console.error("PoseController onSample callback failed", error);
    }
  }
}

export default PoseController;
