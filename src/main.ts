import './style.css';

import { FlightAudio } from './audio/FlightAudio';
import { GliderGame, type GameStats } from './game/GliderGame';
import {
  PoseController,
  type PoseSample,
  type PoseStatus,
} from './pose/PoseController';

type ControlMode = 'idle' | 'demo' | 'camera';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) throw new Error('Missing #app mount point');

app.innerHTML = `
  <main class="game-shell" aria-label="Wingspan webcam glider game">
    <canvas id="game-canvas" aria-label="3D 滑翔机游戏画面"></canvas>
    <div class="grain" aria-hidden="true"></div>

    <header class="topbar">
      <div class="brand" aria-label="Wingspan">
        <span class="brand-mark" aria-hidden="true">
          <i></i><i></i><i></i>
        </span>
        <span class="brand-copy">
          <strong>Wingspan</strong>
          <small>Alpine flight club · 1978</small>
        </span>
      </div>

      <div class="hud-cluster" aria-label="飞行数据">
        <div class="stat-card stat-score">
          <span>得分</span>
          <strong data-stat="score">0000</strong>
        </div>
        <div class="stat-card">
          <span>连击</span>
          <strong data-stat="combo">×1</strong>
        </div>
        <div class="stat-card stat-flight">
          <span>海拔</span>
          <strong data-stat="altitude">08 m</strong>
        </div>
        <div class="stat-card stat-flight">
          <span>速度</span>
          <strong data-stat="speed">42 km/h</strong>
        </div>
      </div>

      <div class="toolbar" aria-label="游戏工具">
        <button class="icon-button" id="camera-button" type="button" title="使用摄像头控制" aria-label="使用摄像头控制">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.8 6.5 9.2 4h5.6l1.4 2.5H19A2 2 0 0 1 21 8.5v8A2 2 0 0 1 19 18.5H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.8Z"/><circle cx="12" cy="12.5" r="3.2"/></svg>
        </button>
        <button class="icon-button" id="recalibrate-button" type="button" title="重新校准" aria-label="重新校准姿态">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="5"/></svg>
        </button>
        <button class="icon-button" id="sound-button" type="button" title="静音" aria-label="切换声音">
          <svg class="sound-on" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9v6h4l5 4V5L9 9H5Z"/><path d="M17 9.2a4 4 0 0 1 0 5.6M19.5 6.8a7.4 7.4 0 0 1 0 10.4"/></svg>
        </button>
        <button class="icon-button" id="reset-button" type="button" title="重新开始" aria-label="重新开始">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.2 8.1A8 8 0 1 1 4 14"/><path d="M5 3v5h5"/></svg>
        </button>
      </div>
    </header>

    <section class="intro-overlay" id="intro-overlay" aria-labelledby="intro-title">
      <article class="intro-card">
        <p class="eyebrow"><span></span> Webcam flight experiment № 01</p>
        <h1 id="intro-title">把双臂<br/>变成机翼。</h1>
        <p class="intro-copy">
          展开双臂，身体就是操纵杆。抬高手臂爬升，倾斜手臂转弯，穿过山谷中的航标环。
        </p>

        <div class="control-sketch" aria-hidden="true">
          <div class="pose-figure">
            <span class="head"></span>
            <span class="body"></span>
            <span class="wing-line left"></span>
            <span class="wing-line right"></span>
          </div>
          <div class="sketch-note note-up">双手上举<br/><b>爬升 ↑</b></div>
          <div class="sketch-note note-bank">一侧压低<br/><b>转弯 ↗</b></div>
          <svg class="sketch-arrow" viewBox="0 0 100 50"><path d="M4 43c25 0 32-31 71-31"/><path d="m68 5 12 7-11 8"/></svg>
        </div>

        <div class="action-row">
          <button class="primary-button" id="start-camera" type="button">
            <span>启用摄像头</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 8 7-8 7"/></svg>
          </button>
          <button class="secondary-button" id="start-demo" type="button">先用键鼠试玩</button>
        </div>

        <p class="privacy-note">
          <span aria-hidden="true">●</span>
          姿态识别在你的浏览器本地完成，摄像头画面不会上传。
        </p>
      </article>
    </section>

    <section class="calibration-overlay" id="calibration-overlay" aria-live="polite">
      <article class="calibration-card">
        <div class="calibration-orbit" aria-hidden="true">
          <span class="calibration-person"><i></i><b></b></span>
        </div>
        <p class="eyebrow"><span></span> Flight check</p>
        <h2 id="calibration-title">展开双臂，保持不动</h2>
        <p id="calibration-message">让头部、肩膀和双手都出现在画面中。</p>
        <div class="calibration-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <span id="calibration-progress"></span>
        </div>
        <small id="calibration-percent">正在装配视觉引擎…</small>
        <button class="secondary-button calibration-demo" id="calibration-demo" type="button">改用键鼠模式</button>
      </article>
    </section>

    <aside class="pose-panel" id="pose-panel" aria-label="摄像头姿态预览">
      <video id="camera-feed" autoplay muted playsinline></video>
      <canvas id="pose-canvas"></canvas>
      <div class="pose-demo-art" aria-hidden="true"><span>↖</span><b>MOVE</b><span>↗</span></div>
      <div class="pose-label">
        <span class="signal-dot" id="signal-dot"></span>
        <span id="pose-status">等待连接</span>
        <strong id="pose-confidence">—</strong>
      </div>
    </aside>

    <div class="bottom-instructions" id="bottom-instructions">
      <span><kbd class="key">W</kbd><kbd class="key">S</kbd> 俯仰</span>
      <span><kbd class="key">A</kbd><kbd class="key">D</kbd> 转弯</span>
      <span><kbd class="key">R</kbd> 重新校准</span>
      <span class="course-progress"><i id="course-progress"></i></span>
      <b id="gate-count">航标 0 / 8</b>
    </div>

    <div class="debug-readout" aria-hidden="true">
      <span>ROLL <b id="debug-roll">+0.00</b></span>
      <span>PITCH <b id="debug-pitch">+0.00</b></span>
    </div>

    <div class="toast" id="toast" role="status"><span></span><strong></strong></div>

    <section class="finish-card" id="finish-card" aria-live="polite">
      <p class="eyebrow"><span></span> Course complete</p>
      <h2>漂亮的飞行。</h2>
      <p>你完成了整条山谷航线，本圈得分 <strong id="finish-score">0</strong>。</p>
      <button class="primary-button" id="fly-again" type="button">再飞一圈</button>
    </section>

    <div class="loading-screen" id="loading-screen" aria-live="polite">
      <span class="loading-wing" aria-hidden="true"></span>
      <strong>正在展开机翼</strong>
      <small>Preparing the valley</small>
    </div>
  </main>
`;

function mustQuery<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

const canvas = mustQuery<HTMLCanvasElement>('#game-canvas');
const video = mustQuery<HTMLVideoElement>('#camera-feed');
const poseCanvas = mustQuery<HTMLCanvasElement>('#pose-canvas');
const introOverlay = mustQuery<HTMLElement>('#intro-overlay');
const calibrationOverlay = mustQuery<HTMLElement>('#calibration-overlay');
const calibrationTitle = mustQuery<HTMLElement>('#calibration-title');
const calibrationMessage = mustQuery<HTMLElement>('#calibration-message');
const calibrationBar = mustQuery<HTMLElement>('#calibration-progress');
const calibrationProgress = mustQuery<HTMLElement>('.calibration-progress');
const calibrationPercent = mustQuery<HTMLElement>('#calibration-percent');
const posePanel = mustQuery<HTMLElement>('#pose-panel');
const poseStatusText = mustQuery<HTMLElement>('#pose-status');
const poseConfidence = mustQuery<HTMLElement>('#pose-confidence');
const signalDot = mustQuery<HTMLElement>('#signal-dot');
const bottomInstructions = mustQuery<HTMLElement>('#bottom-instructions');
const toast = mustQuery<HTMLElement>('#toast');
const toastLabel = mustQuery<HTMLElement>('#toast span');
const toastValue = mustQuery<HTMLElement>('#toast strong');
const finishCard = mustQuery<HTMLElement>('#finish-card');
const finishScore = mustQuery<HTMLElement>('#finish-score');
const startCameraButton = mustQuery<HTMLButtonElement>('#start-camera');
const startDemoButton = mustQuery<HTMLButtonElement>('#start-demo');
const cameraButton = mustQuery<HTMLButtonElement>('#camera-button');
const recalibrateButton = mustQuery<HTMLButtonElement>('#recalibrate-button');
const soundButton = mustQuery<HTMLButtonElement>('#sound-button');
const resetButton = mustQuery<HTMLButtonElement>('#reset-button');
const calibrationDemoButton = mustQuery<HTMLButtonElement>('#calibration-demo');
const flyAgainButton = mustQuery<HTMLButtonElement>('#fly-again');
const loadingScreen = mustQuery<HTMLElement>('#loading-screen');
const scoreValue = mustQuery<HTMLElement>('[data-stat="score"]');
const comboValue = mustQuery<HTMLElement>('[data-stat="combo"]');
const altitudeValue = mustQuery<HTMLElement>('[data-stat="altitude"]');
const speedValue = mustQuery<HTMLElement>('[data-stat="speed"]');
const progressValue = mustQuery<HTMLElement>('#course-progress');
const gateCount = mustQuery<HTMLElement>('#gate-count');
const debugRoll = mustQuery<HTMLElement>('#debug-roll');
const debugPitch = mustQuery<HTMLElement>('#debug-pitch');

let mode: ControlMode = 'idle';
let poseController: PoseController | null = null;
let poseControl = { roll: 0, pitch: 0, confidence: 0 };
let demoPointer = { roll: 0, pitch: 0 };
let currentStats: GameStats | null = null;
let toastTimer = 0;
let hasStartedAudio = false;

const pressedKeys = new Set<string>();
const audio = new FlightAudio();

const game = new GliderGame(canvas, {
  onStats: updateStats,
  onGate: ({ success, score, combo }) => {
    if (success) {
      audio.gate(combo);
      showToast('航标通过', `+${score}`);
    } else {
      audio.miss();
      showToast('偏离航线', '连击重置');
    }
  },
  onCourseComplete: (stats) => {
    finishScore.textContent = String(stats.score);
    finishCard.classList.add('is-visible');
  },
  onGroundContact: () => showToast('贴地飞行', '拉起机头'),
});

function updateStats(stats: GameStats): void {
  currentStats = stats;
  scoreValue.textContent = Math.round(stats.score).toString().padStart(4, '0');
  comboValue.textContent = `×${Math.max(1, stats.combo)}`;
  altitudeValue.textContent = `${Math.max(0, Math.round(stats.altitude)).toString().padStart(2, '0')} m`;
  speedValue.textContent = `${Math.round(stats.speed * 3.6)} km/h`;
  gateCount.textContent = `航标 ${stats.gatesPassed} / ${stats.totalGates}`;
  progressValue.style.width = `${Math.round(stats.progress * 100)}%`;
  audio.update(Math.min(1, stats.speed / 18), poseControl.roll);
}

function showToast(label: string, value: string): void {
  window.clearTimeout(toastTimer);
  toastLabel.textContent = label;
  toastValue.textContent = value;
  toast.classList.add('is-visible');
  toastTimer = window.setTimeout(() => toast.classList.remove('is-visible'), 1600);
}

async function ensureAudio(): Promise<void> {
  if (hasStartedAudio) return;
  hasStartedAudio = true;
  try {
    await audio.start();
  } catch {
    soundButton.disabled = true;
  }
}

function enterFlight(nextMode: Exclude<ControlMode, 'idle'>): void {
  mode = nextMode;
  document.body.classList.add('is-playing');
  introOverlay.classList.add('is-hidden');
  finishCard.classList.remove('is-visible');
  posePanel.classList.add('is-visible');
  posePanel.classList.toggle('is-demo', nextMode === 'demo');
  bottomInstructions.classList.add('is-visible');
  game.start();
}

function startDemo(): void {
  void ensureAudio();
  poseController?.stop();
  calibrationOverlay.classList.remove('is-visible');
  poseStatusText.textContent = '键鼠飞行';
  poseConfidence.textContent = 'DEMO';
  signalDot.className = 'signal-dot is-live';
  enterFlight('demo');
  showToast('键鼠模式', '移动鼠标或使用 WASD');
}

async function startCamera(): Promise<void> {
  void ensureAudio();
  startCameraButton.disabled = true;
  cameraButton.disabled = true;
  introOverlay.classList.add('is-hidden');
  finishCard.classList.remove('is-visible');
  posePanel.classList.add('is-visible');
  posePanel.classList.remove('is-demo');
  calibrationOverlay.classList.add('is-visible');
  calibrationTitle.textContent = '正在连接视觉引擎';
  calibrationMessage.textContent = '首次加载姿态模型可能需要几秒钟。';

  try {
    poseController?.stop();
    poseController = new PoseController(video, poseCanvas, {
      onSample: handlePoseSample,
      onStatus: handlePoseStatus,
    });
    mode = 'camera';
    await poseController.start();
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法启动摄像头';
    handlePoseStatus({
      phase: 'error',
      message,
      calibrationProgress: 0,
    });
  } finally {
    startCameraButton.disabled = false;
    cameraButton.disabled = false;
  }
}

function handlePoseSample(sample: PoseSample): void {
  poseControl = {
    roll: sample.roll,
    pitch: sample.pitch,
    confidence: sample.confidence,
  };
  poseConfidence.textContent = `${Math.round(sample.confidence * 100)}%`;
  debugRoll.textContent = formatSigned(sample.roll);
  debugPitch.textContent = formatSigned(sample.pitch);
}

function handlePoseStatus(status: PoseStatus): void {
  const progress = Math.max(0, Math.min(1, status.calibrationProgress ?? 0));
  calibrationBar.style.width = `${progress * 100}%`;
  calibrationProgress.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
  calibrationPercent.textContent = progress > 0 ? `校准 ${Math.round(progress * 100)}%` : status.message;

  signalDot.className = 'signal-dot';
  switch (status.phase) {
    case 'idle':
      poseStatusText.textContent = '等待连接';
      break;
    case 'loading':
      calibrationTitle.textContent = '正在装配视觉引擎';
      calibrationMessage.textContent = status.message;
      poseStatusText.textContent = '载入模型';
      signalDot.classList.add('is-warn');
      break;
    case 'requesting-camera':
      calibrationTitle.textContent = '允许使用摄像头';
      calibrationMessage.textContent = status.message;
      poseStatusText.textContent = '等待权限';
      signalDot.classList.add('is-warn');
      break;
    case 'calibrating':
      calibrationOverlay.classList.add('is-visible');
      calibrationTitle.textContent = '展开双臂，保持不动';
      calibrationMessage.textContent = status.message;
      poseStatusText.textContent = 'T-Pose 校准';
      signalDot.classList.add('is-warn');
      break;
    case 'tracking':
      calibrationOverlay.classList.remove('is-visible');
      poseStatusText.textContent = '姿态控制中';
      signalDot.classList.add('is-live');
      enterFlight('camera');
      showToast('校准完成', '你的双臂已连接');
      break;
    case 'error':
      calibrationOverlay.classList.add('is-visible');
      calibrationTitle.textContent = '摄像头未能起飞';
      calibrationMessage.textContent = status.message;
      calibrationPercent.textContent = '你仍可以使用键鼠模式试玩。';
      poseStatusText.textContent = '连接失败';
      signalDot.classList.add('is-warn');
      break;
  }
}

function formatSigned(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}

function resetFlight(): void {
  finishCard.classList.remove('is-visible');
  game.reset();
  game.start();
  showToast('航线重置', '迎风起飞');
}

function recalibrate(): void {
  if (mode !== 'camera' || !poseController) {
    void startCamera();
    return;
  }
  calibrationOverlay.classList.add('is-visible');
  poseController.recalibrate();
}

startCameraButton.addEventListener('click', () => void startCamera());
startDemoButton.addEventListener('click', startDemo);
calibrationDemoButton.addEventListener('click', startDemo);
cameraButton.addEventListener('click', () => void startCamera());
recalibrateButton.addEventListener('click', recalibrate);
resetButton.addEventListener('click', resetFlight);
flyAgainButton.addEventListener('click', resetFlight);

soundButton.addEventListener('click', () => {
  const enabled = !audio.isEnabled();
  audio.setEnabled(enabled);
  soundButton.classList.toggle('is-muted', !enabled);
  soundButton.title = enabled ? '静音' : '打开声音';
  showToast(enabled ? '声音已开启' : '声音已关闭', enabled ? '风从山谷吹来' : '静音飞行');
});

window.addEventListener('keydown', (event) => {
  const key = event.key.toLowerCase();
  pressedKeys.add(key);
  if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(key)) event.preventDefault();
  if (key === 'r' && !event.repeat) recalibrate();
  if (key === 'escape' && !event.repeat) {
    if (currentStats?.paused) game.start();
    else game.pause();
  }
});

window.addEventListener('keyup', (event) => pressedKeys.delete(event.key.toLowerCase()));

window.addEventListener('pointermove', (event) => {
  if (mode !== 'demo') return;
  demoPointer.roll = Math.max(-1, Math.min(1, (event.clientX / window.innerWidth - 0.5) * 2));
  demoPointer.pitch = Math.max(-1, Math.min(1, (0.5 - event.clientY / window.innerHeight) * 2));
});

window.addEventListener('resize', () => game.resize());

function controlLoop(): void {
  let roll = mode === 'camera' ? poseControl.roll : demoPointer.roll * 0.82;
  let pitch = mode === 'camera' ? poseControl.pitch : demoPointer.pitch * 0.66;

  const left = pressedKeys.has('a') || pressedKeys.has('arrowleft');
  const right = pressedKeys.has('d') || pressedKeys.has('arrowright');
  const up = pressedKeys.has('w') || pressedKeys.has('arrowup');
  const down = pressedKeys.has('s') || pressedKeys.has('arrowdown');
  if (left || right) roll = Number(right) - Number(left);
  if (up || down) pitch = Number(up) - Number(down);

  if (mode !== 'idle') {
    game.setControl({
      roll,
      pitch,
      confidence: mode === 'camera' ? poseControl.confidence : 1,
      active: true,
    });
  }

  debugRoll.textContent = formatSigned(roll);
  debugPitch.textContent = formatSigned(pitch);
  requestAnimationFrame(controlLoop);
}

requestAnimationFrame(controlLoop);
requestAnimationFrame(() => {
  loadingScreen.classList.add('is-hidden');
  game.resize();
});

window.addEventListener('beforeunload', () => {
  poseController?.stop();
  audio.dispose();
  game.dispose();
});
