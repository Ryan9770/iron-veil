/// <reference types="vite/client" />

interface ThreeGameDiagnostics {
  frame: number;
  elapsed: number;
  score: number;
  targetScore: number;
  complete: boolean;
  mode?: string;
  phase?: number;
  kills?: number;
  enemiesAlive?: number;
  health?: number;
  armor?: number;
  weapon?: string;
  mag?: number;
  adsAlpha?: number;
  physics?: {
    engine: string;
    timestep: number;
    bodies: number;
    colliders: number;
    dynamicBodies: number;
    sensors: number;
  };
  player: {
    position: { x: number; y: number; z: number };
    speed: number;
    yaw?: number;
    pitch?: number;
  };
  input?: {
    pointerLocked: boolean;
    sensitivity: number;
    rejectedSpikes: number;
  };
  duel?: {
    active: boolean;
    role: string;
    roomCode: string;
    connected: boolean;
    phase: string;
    roundNumber: number;
    localScore: number;
    rivalScore: number;
    pingMs: number | null;
    rivalAlive: boolean;
    rivalPosition: { x: number; y: number; z: number } | null;
    forfeitWin?: boolean;
  };
  renderer: {
    calls: number;
    triangles: number;
    geometries: number;
    textures: number;
  };
  canvas: {
    clientWidth: number;
    clientHeight: number;
    width: number;
    height: number;
    dpr: number;
  };
}

interface ThreeGameTestHooks {
  /** Re-seed the game RNG; all gameplay randomness must flow through it. */
  seed(value: number): void | Promise<void>;
  /** Acknowledge after setup/assets are ready; throw for unknown states. */
  setState(name: string): { state: string } | Promise<{ state: string }>;
  /** Stop simulation/state transitions immediately; keep rendering. Await optional synchronization. */
  setPausedForScreenshot(paused: boolean): void | Promise<void>;
  /** Stabilize ambient/idle visuals without requiring an unpaused simulation tick. */
  setReducedMotion(enabled: boolean): void | Promise<void>;
  /** Hide debug UI (lil-gui) before capturing. */
  hideDebugUi(hidden: boolean): void | Promise<void>;
  /** Trigger deterministic test actions during automated bot playtests. */
  debugAction?(action: string, payload?: unknown): unknown;
}

interface Window {
  __THREE_GAME_DIAGNOSTICS__?: ThreeGameDiagnostics;
  __THREE_GAME_TEST_HOOKS__?: ThreeGameTestHooks;
}

interface ImportMetaEnv {
  readonly VITE_DUEL_WS_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
