import * as THREE from 'three';
import {
  COMPOUND_BOUNDS,
  type DuelHudSnapshot,
  type GameModeState,
  type KillFeedEntry,
  type PlayerHudSnapshot,
  type RadarBlip,
  type RadarWallRect,
  type ScorePopupEvent,
  type WeaponId,
} from '../types/contracts';

export interface CodHudCallbacks {
  onDeploy: () => void;
  onResume: () => void;
  onRestart: () => void;
  onQualityChange: (q: 'ultra' | 'high' | 'balanced') => void;
  onBodycamToggle: (enabled: boolean) => void;
  onMuteToggle: (muted: boolean) => void;
  onSensitivityChange: (scale: number) => void;
  onDuelCreate: () => void;
  onDuelJoin: (roomCode: string) => void;
  onDuelCancel: () => void;
  onDuelRematch: () => void;
  onLeaveToTitle: () => void;
}

type HitmarkerKind = 'hit' | 'headshot' | 'kill' | 'armor';
type QualityPreset = 'ultra' | 'high' | 'balanced';

interface ActiveDamageArc {
  el: SVGSVGElement;
  active: boolean;
  ttl: number;
  maxTtl: number;
  attackerPos: THREE.Vector3;
}

interface ActiveKillFeedItem {
  id: number;
  el: HTMLDivElement;
  age: number;
  lifetime: number;
}

interface ActiveScorePopupItem {
  el: HTMLDivElement;
  label: string;
  category: 'armor' | 'ammo' | 'other';
  age: number;
  lifetime: number;
}

const CARDINAL_LABELS: Record<number, { text: string; major: boolean }> = {
  0: { text: 'N', major: true },
  45: { text: 'NE', major: false },
  90: { text: 'E', major: true },
  135: { text: 'SE', major: false },
  180: { text: 'S', major: true },
  225: { text: 'SW', major: false },
  270: { text: 'W', major: true },
  315: { text: 'NW', major: false },
};

const COMPASS_HALF_SPAN_DEG = 72;
const RADAR_WORLD_RANGE_M = 28;
const MAX_KILLFEED_ITEMS = 4;
const MAX_SCORE_POPUPS = 4;
const KILLFEED_LIFETIME_S = 5.4;
const SCORE_POPUP_LIFETIME_S = 1.65;
const DAMAGE_ARC_LIFETIME_S = 1.25;
const PHASE_BANNER_DURATION_S = 3.8;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function normalizeDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function wrap180(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function bearingDegFromDelta(dx: number, dz: number): number {
  return normalizeDeg((Math.atan2(dx, -dz) * 180) / Math.PI);
}

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatBodycamUtc(elapsedSeconds: number): string {
  const baseSec = 8 * 3600 + 14 * 60 + 22; // 08:14:22Z baseline
  const total = (baseSec + Math.max(0, Math.floor(elapsedSeconds))) % 86400;
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `2026-12-01  ${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}Z`;
}

function stripPhasePrefix(rawTitle: string): string {
  return rawTitle.replace(/^\s*PHASE\s*\d+\s*(?:[:\-\u2014]+|\/\/)\s*/i, '').trim();
}

function formatPhaseBannerTitle(rawTitle: string): string {
  const match = /^\s*PHASE\s*(\d+)\s*(?:[:\-\u2014]+|\/\/)\s*(.+)$/i.exec(rawTitle);
  if (match) {
    return `PHASE ${match[1]} // ${stripPhasePrefix(match[2])}`;
  }
  return rawTitle.trim();
}

export class CodHud {
  private readonly callbacks: CodHudCallbacks;
  private readonly cleanups: Array<() => void> = [];

  // Core containers & overlays
  private readonly hudEl: HTMLElement;
  private readonly titleOverlayEl: HTMLElement;
  private readonly pauseOverlayEl: HTMLElement;
  private readonly aarOverlayEl: HTMLElement;
  private readonly damageVignetteEl: HTMLElement;
  private readonly lowHealthVignetteEl: HTMLElement;
  private readonly bodycamOverlayEl: HTMLElement;
  private readonly bodycamStampEl: HTMLElement;

  // Compass
  private readonly compassCanvas: HTMLCanvasElement;
  private readonly compassCtx: CanvasRenderingContext2D;
  private readonly compassDegEl: HTMLElement;
  private compassCssW = 0;
  private compassCssH = 0;
  private compassDpr = 0;

  // Objective
  private readonly objPhaseEl: HTMLElement;
  private readonly objDetailEl: HTMLElement;
  private readonly objHostilesEl: HTMLElement;
  private readonly objHostilesWrapEl: HTMLElement;
  private readonly objMobilePillEl: HTMLElement;
  private readonly objMobilePhaseEl: HTMLElement;
  private readonly objMobileHostilesEl: HTMLElement;
  private readonly objTimerEl: HTMLElement;
  private readonly captureWrapEl: HTMLElement;
  private readonly capturePctEl: HTMLElement;
  private readonly captureFillEl: HTMLElement;

  // Phase banner
  private readonly phaseBannerEl: HTMLElement;
  private readonly phaseBannerTitleEl: HTMLElement;
  private readonly phaseBannerDetailEl: HTMLElement;

  // Waypoint
  private readonly waypointEl: HTMLElement;
  private readonly waypointArrowEl: HTMLElement;
  private readonly waypointDistEl: HTMLElement;

  // Center reticle, hitmarker, damage arcs, reload, prompts, score, killfeed
  private readonly crosshairEl: HTMLElement;
  private readonly crosshairDotEl: HTMLElement;
  private readonly hitmarkerEl: HTMLElement;
  private readonly damageArcsContainerEl: HTMLElement;
  private readonly damageArcs: ActiveDamageArc[] = [];
  private readonly reloadBarEl: HTMLElement;
  private readonly reloadFillEl: HTMLElement;
  private readonly interactPromptEl: HTMLElement;
  private readonly scoreFeedEl: HTMLElement;
  private readonly killFeedEl: HTMLElement;

  // Radar & vitals
  private readonly radarCanvas: HTMLCanvasElement;
  private readonly radarCtx: CanvasRenderingContext2D;
  private radarCssSize = 0;
  private radarDpr = 0;
  private readonly vitalsBlockEl: HTMLElement;
  private readonly armorSegEls: [HTMLElement, HTMLElement, HTMLElement];
  private readonly healthTrailEl: HTMLElement;
  private readonly healthFillEl: HTMLElement;
  private readonly hpNumEl: HTMLElement;
  private readonly armorNumEl: HTMLElement;
  private readonly stanceBadgeEl: HTMLElement;
  private readonly stanceTextEl: HTMLElement;

  // Weapon & munitions
  private readonly reloadHintEl: HTMLElement;
  private readonly reloadHintTextEl: HTMLElement;
  private readonly svgM4a1El: SVGSVGElement;
  private readonly svgM19El: SVGSVGElement;
  private readonly ammoMagEl: HTMLElement;
  private readonly ammoReserveEl: HTMLElement;
  private readonly weaponNameEl: HTMLElement;
  private readonly weaponShortEl: HTMLElement;
  private readonly fireModeEl: HTMLElement;
  private readonly grenadeSlotEl: HTMLElement;
  private readonly grenadeCountEl: HTMLElement;

  // AAR fields
  private readonly aarOutcomeEl: HTMLElement;
  private readonly aarSubEl: HTMLElement;
  private readonly aarRankEl: HTMLElement;
  private readonly aarKillsEl: HTMLElement;
  private readonly aarHeadshotsEl: HTMLElement;
  private readonly aarAccuracyEl: HTMLElement;
  private readonly aarTimeEl: HTMLElement;
  private readonly aarScoreEl: HTMLElement;

  // Setting control references (synced across title & pause overlays)
  private readonly settingButtons: HTMLButtonElement[];
  private readonly sensitivitySliders: HTMLInputElement[];
  private readonly sensitivityReadouts: HTMLElement[];

  // 1v1 Duel lobby & live HUD references
  private readonly modeSoloBtnEl: HTMLButtonElement;
  private readonly modeDuelBtnEl: HTMLButtonElement;
  private readonly titleBriefEl: HTMLElement;
  private readonly soloCtaRowEl: HTMLElement;
  private readonly duelLobbyEl: HTMLElement;
  private readonly duelEntryRowEl: HTMLElement;
  private readonly duelCodeInputEl: HTMLInputElement;
  private readonly duelStatusCardEl: HTMLElement;
  private readonly duelRoomBadgeEl: HTMLElement;
  private readonly duelStatusTextEl: HTMLElement;
  private readonly duelCopyBtnEl: HTMLButtonElement;
  private readonly duelScoreboardEl: HTMLElement;
  private readonly duelYouScoreEl: HTMLElement;
  private readonly duelRivalScoreEl: HTMLElement;
  private readonly duelRoundEl: HTMLElement;
  private readonly duelTargetEl: HTMLElement;
  private readonly duelPingEl: HTMLElement;
  private readonly duelCountdownEl: HTMLElement;
  private readonly duelCountdownLabelEl: HTMLElement;
  private readonly duelCountdownNumEl: HTMLElement;
  private readonly objBannerEl: HTMLElement;
  private readonly pauseRestartBtnEl: HTMLButtonElement;
  private readonly pauseLeaveBtnEl: HTMLButtonElement;
  private readonly aarRedeployBtnEl: HTMLButtonElement;
  private readonly aarRedeployLabelEl: HTMLElement;
  private readonly aarMenuBtnEl: HTMLButtonElement;

  // Responsive mobile touch controls (optional elements)
  private readonly touchStickEl: HTMLElement | null;
  private readonly touchFireBtnEl: HTMLElement | null;
  private readonly touchAdsBtnEl: HTMLElement | null;
  private readonly touchReloadBtnEl: HTMLElement | null;
  private readonly touchFragBtnEl: HTMLElement | null;
  private readonly touchFragCountEl: HTMLElement | null;
  private readonly touchCrouchBtnEl: HTMLElement | null;
  private readonly touchSwapBtnEl: HTMLElement | null;
  private readonly touchSwapTagEl: HTMLElement | null;

  // Geometry & dynamic runtime state
  private radarWalls: RadarWallRect[] = [];
  private visible = true;
  private currentMode: GameModeState | null = null;
  private quality: QualityPreset = 'high';
  private bodycamEnabled = false;
  private muted = false;
  private sensitivityScale = 1.0;
  private selectedTitleMode: 'solo' | 'duel' = 'solo';
  private duelLobbyState: DuelHudSnapshot | null = null;
  private activeSessionDuel = false;

  // Pre-allocated vectors (zero per-frame allocations)
  private readonly tmpProj = new THREE.Vector3();
  private readonly tmpCamSpace = new THREE.Vector3();

  // Animated HUD state
  private hudTime = 0;
  private smoothedCrosshairGap = 11;
  private hitmarkerTimer = 0;
  private hitmarkerDuration = 0.2;
  private damageVignetteAlpha = 0;
  private phaseBannerTimer = 0;
  private prevHealth = 100;
  private delayedHealth = 100;
  private healthTrailHold = 0;
  private prevArmor = 100;
  private armorFlashTimer = 0;
  private vitalsSynced = false;
  private nextKillFeedId = 1;
  private readonly killFeedItems: ActiveKillFeedItem[] = [];
  private readonly scorePopupItems: ActiveScorePopupItem[] = [];

  // Dirty-check caches to eliminate unnecessary DOM writes
  private lastHeadingStr = '';
  private lastObjPhase = '';
  private lastMobilePhase = -1;
  private lastObjDetail = '';
  private lastHostiles = -1;
  private lastClockStr = '';
  private lastCapturePct = -1;
  private lastWaypointDist = '';
  private lastHpInt = -1;
  private lastArmorInt = -1;
  private lastStanceLabel = '';
  private lastWeaponId: WeaponId | null = null;
  private lastMag = -1;
  private lastReserve = -1;
  private lastWeaponName = '';
  private lastFireMode = '';
  private lastGrenades = -1;
  private lastInteract: string | null | undefined = undefined;
  private lastBodycamSec = -1;
  private lastElapsed = 0;

  constructor(callbacks: CodHudCallbacks) {
    this.callbacks = callbacks;

    this.hudEl = this.requireEl('#cod-hud');
    this.titleOverlayEl = this.requireEl('#cod-title-overlay');
    this.pauseOverlayEl = this.requireEl('#cod-pause-overlay');
    this.aarOverlayEl = this.requireEl('#cod-aar-overlay');
    this.damageVignetteEl = this.requireEl('#cod-damage-vignette');
    this.lowHealthVignetteEl = this.requireEl('#cod-lowhealth-vignette');
    this.bodycamOverlayEl = this.requireEl('#cod-bodycam-overlay');
    this.bodycamStampEl = this.requireEl('#cod-bodycam-stamp');

    this.compassCanvas = this.requireEl<HTMLCanvasElement>('#cod-compass-canvas');
    const cCtx = this.compassCanvas.getContext('2d');
    if (!cCtx) throw new Error('Unable to acquire 2D context for #cod-compass-canvas.');
    this.compassCtx = cCtx;
    this.compassDegEl = this.requireEl('#cod-compass-deg');

    this.objPhaseEl = this.requireEl('#cod-obj-phase');
    this.objDetailEl = this.requireEl('#cod-obj-detail');
    this.objHostilesEl = this.requireEl('#cod-obj-hostiles');
    const hostilesWrap = this.objHostilesEl.closest<HTMLElement>('.obj-hostiles-wrap');
    if (!hostilesWrap) throw new Error('Missing .obj-hostiles-wrap element.');
    this.objHostilesWrapEl = hostilesWrap;
    this.objMobilePillEl = this.requireEl('#cod-obj-mobile-pill');
    this.objMobilePhaseEl = this.requireEl('#cod-obj-mobile-phase');
    this.objMobileHostilesEl = this.requireEl('#cod-obj-mobile-hostiles');
    this.objTimerEl = this.requireEl('#cod-obj-timer');
    this.captureWrapEl = this.requireEl('#cod-capture-wrap');
    this.capturePctEl = this.requireEl('#cod-capture-pct');
    this.captureFillEl = this.requireEl('#cod-capture-fill');

    this.phaseBannerEl = this.requireEl('#cod-phase-banner');
    this.phaseBannerTitleEl = this.requireEl('#cod-phase-banner-title');
    this.phaseBannerDetailEl = this.requireEl('#cod-phase-banner-detail');

    this.waypointEl = this.requireEl('#cod-waypoint');
    this.waypointArrowEl = this.requireEl('#cod-waypoint-arrow');
    this.waypointDistEl = this.requireEl('#cod-waypoint-dist');

    this.crosshairEl = this.requireEl('#cod-crosshair');
    this.crosshairDotEl = this.requireEl('#cod-xhair-dot');
    this.hitmarkerEl = this.requireEl('#cod-hitmarker');
    this.damageArcsContainerEl = this.requireEl('#cod-damage-arcs');
    this.reloadBarEl = this.requireEl('#cod-reload-bar');
    this.reloadFillEl = this.requireEl('#cod-reload-fill');
    this.interactPromptEl = this.requireEl('#cod-interact-prompt');
    this.scoreFeedEl = this.requireEl('#cod-score-feed');
    this.killFeedEl = this.requireEl('#cod-killfeed');

    this.radarCanvas = this.requireEl<HTMLCanvasElement>('#cod-radar-canvas');
    const rCtx = this.radarCanvas.getContext('2d');
    if (!rCtx) throw new Error('Unable to acquire 2D context for #cod-radar-canvas.');
    this.radarCtx = rCtx;

    this.vitalsBlockEl = this.requireEl('#cod-vitals');
    this.armorSegEls = [
      this.requireEl('#cod-armor-seg-0'),
      this.requireEl('#cod-armor-seg-1'),
      this.requireEl('#cod-armor-seg-2'),
    ];
    this.healthTrailEl = this.requireEl('#cod-health-trail');
    this.healthFillEl = this.requireEl('#cod-health-fill');
    this.hpNumEl = this.requireEl('#cod-hp-num');
    this.armorNumEl = this.requireEl('#cod-armor-num');
    this.stanceBadgeEl = this.requireEl('#cod-stance-badge');
    this.stanceTextEl = this.requireEl('#cod-stance-text');

    this.reloadHintEl = this.requireEl('#cod-reload-hint');
    this.reloadHintTextEl = this.requireEl('#cod-reload-hint-text');
    this.svgM4a1El = this.requireEl<SVGSVGElement>('#cod-svg-m4a1');
    this.svgM19El = this.requireEl<SVGSVGElement>('#cod-svg-m19');
    this.ammoMagEl = this.requireEl('#cod-ammo-mag');
    this.ammoReserveEl = this.requireEl('#cod-ammo-reserve');
    this.weaponNameEl = this.requireEl('#cod-weapon-name');
    this.weaponShortEl = this.requireEl('#cod-weapon-short');
    this.fireModeEl = this.requireEl('#cod-fire-mode');
    this.grenadeSlotEl = this.requireEl('#cod-grenade-slot');
    this.grenadeCountEl = this.requireEl('#cod-grenade-count');

    this.aarOutcomeEl = this.requireEl('#cod-aar-outcome');
    this.aarSubEl = this.requireEl('#cod-aar-sub');
    this.aarRankEl = this.requireEl('#cod-aar-rank');
    this.aarKillsEl = this.requireEl('#cod-aar-kills');
    this.aarHeadshotsEl = this.requireEl('#cod-aar-headshots');
    this.aarAccuracyEl = this.requireEl('#cod-aar-accuracy');
    this.aarTimeEl = this.requireEl('#cod-aar-time');
    this.aarScoreEl = this.requireEl('#cod-aar-score');

    this.settingButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.seg-btn[data-setting]'));
    this.sensitivitySliders = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[data-setting="sensitivity"]'),
    );
    this.sensitivityReadouts = Array.from(
      document.querySelectorAll<HTMLElement>('[data-setting-value="sensitivity"]'),
    );

    this.modeSoloBtnEl = this.requireEl<HTMLButtonElement>('#cod-mode-solo');
    this.modeDuelBtnEl = this.requireEl<HTMLButtonElement>('#cod-mode-duel');
    this.titleBriefEl = this.requireEl('#cod-title-brief');
    this.soloCtaRowEl = this.requireEl('#cod-solo-cta-row');
    this.duelLobbyEl = this.requireEl('#cod-duel-lobby');
    this.duelEntryRowEl = this.requireEl('#cod-duel-entry-row');
    this.duelCodeInputEl = this.requireEl<HTMLInputElement>('#cod-duel-code-input');
    this.duelStatusCardEl = this.requireEl('#cod-duel-status-card');
    this.duelRoomBadgeEl = this.requireEl('#cod-duel-room-badge');
    this.duelStatusTextEl = this.requireEl('#cod-duel-status-text');
    this.duelCopyBtnEl = this.requireEl<HTMLButtonElement>('#cod-btn-duel-copy');
    this.duelScoreboardEl = this.requireEl('#cod-duel-scoreboard');
    this.duelYouScoreEl = this.requireEl('#cod-duel-you-score');
    this.duelRivalScoreEl = this.requireEl('#cod-duel-rival-score');
    this.duelRoundEl = this.requireEl('#cod-duel-round');
    this.duelTargetEl = this.requireEl('#cod-duel-target');
    this.duelPingEl = this.requireEl('#cod-duel-ping');
    this.duelCountdownEl = this.requireEl('#cod-duel-countdown');
    this.duelCountdownLabelEl = this.requireEl('#cod-duel-cd-label');
    this.duelCountdownNumEl = this.requireEl('#cod-duel-cd-num');
    this.objBannerEl = this.requireEl('#cod-objective');
    this.pauseRestartBtnEl = this.requireEl<HTMLButtonElement>('#cod-btn-pause-restart');
    this.pauseLeaveBtnEl = this.requireEl<HTMLButtonElement>('#cod-btn-pause-leave');
    this.aarRedeployBtnEl = this.requireEl<HTMLButtonElement>('#cod-btn-redeploy');
    this.aarRedeployLabelEl = this.requireEl('#cod-btn-redeploy-label');
    this.aarMenuBtnEl = this.requireEl<HTMLButtonElement>('#cod-btn-aar-menu');

    this.touchStickEl = document.querySelector<HTMLElement>('#touch-stick');
    this.touchFireBtnEl = document.querySelector<HTMLElement>('#touch-fire-btn');
    this.touchAdsBtnEl = document.querySelector<HTMLElement>('#touch-ads-btn');
    this.touchReloadBtnEl = document.querySelector<HTMLElement>('#touch-reload-btn');
    this.touchFragBtnEl = document.querySelector<HTMLElement>('#touch-frag-btn');
    this.touchFragCountEl = document.querySelector<HTMLElement>('#touch-frag-count');
    this.touchCrouchBtnEl = document.querySelector<HTMLElement>('#touch-crouch-btn');
    this.touchSwapBtnEl = document.querySelector<HTMLElement>('#touch-swap-btn');
    this.touchSwapTagEl = document.querySelector<HTMLElement>('#touch-swap-tag');

    this.initDamageArcPool();
    this.bindOverlayControls();
    this.bindTouchFeedback();
    this.syncSettingButtons();
    this.applyModeVisuals('title');
  }

  setRadarWalls(walls: RadarWallRect[]): void {
    this.radarWalls = walls.slice();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.refreshHudVisibility();
  }

  setBodycamHudMode(enabled: boolean): void {
    this.bodycamEnabled = enabled;
    this.lastBodycamSec = -1;
    if (enabled) {
      this.bodycamStampEl.textContent = formatBodycamUtc(this.lastElapsed);
      this.waypointEl.hidden = true;
      this.reloadBarEl.hidden = true;
      this.reloadHintEl.hidden = true;
      this.interactPromptEl.hidden = true;
      this.crosshairEl.style.opacity = '0';
    }
    this.syncSettingButtons();
    this.refreshHudVisibility();
  }

  setBodycamMode(enabled: boolean): void {
    this.setBodycamHudMode(enabled);
  }

  setSensitivityScale(scale: number): void {
    const next = clamp(Number.isFinite(scale) ? scale : 1.0, 0.2, 2.5);
    this.sensitivityScale = next;
    const formatted = next.toFixed(2);
    const sliderVal = String(Number(formatted));
    for (const slider of this.sensitivitySliders) {
      slider.value = sliderVal;
    }
    for (const readout of this.sensitivityReadouts) {
      readout.textContent = `${formatted}×`;
    }
  }

  prefillDuelRoom(code: string): void {
    this.setSelectedTitleMode('duel');
    this.duelCodeInputEl.value = code.toUpperCase().slice(0, 8);
  }

  setDuelLobbyState(snapshot: DuelHudSnapshot | null): void {
    this.duelLobbyState = snapshot;
    this.activeSessionDuel = Boolean(snapshot?.active);

    if (!snapshot || !snapshot.active) {
      this.duelEntryRowEl.hidden = false;
      this.duelStatusCardEl.hidden = true;
      this.duelCopyBtnEl.hidden = false;
      this.duelScoreboardEl.hidden = true;
      this.duelCountdownEl.hidden = true;
      this.objBannerEl.hidden = false;
      this.syncPauseAndAarButtons();
      return;
    }

    this.setSelectedTitleMode('duel');
    if (snapshot.phase === 'room_full') {
      this.duelEntryRowEl.hidden = false;
      this.duelStatusCardEl.hidden = false;
      this.duelCopyBtnEl.hidden = true;
      this.duelRoomBadgeEl.textContent = `ROOM: ${snapshot.roomCode}`;
      this.duelStatusTextEl.textContent = snapshot.statusText;
      this.syncPauseAndAarButtons();
      return;
    }

    this.duelEntryRowEl.hidden = true;
    this.duelStatusCardEl.hidden = false;
    this.duelCopyBtnEl.hidden = false;
    this.duelRoomBadgeEl.textContent = `ROOM: ${snapshot.roomCode}`;
    this.duelStatusTextEl.textContent = snapshot.statusText;
    this.updateDuelHudStrip(snapshot);
    this.syncPauseAndAarButtons();
  }

  private setSelectedTitleMode(mode: 'solo' | 'duel'): void {
    if (this.selectedTitleMode === mode) return;
    this.selectedTitleMode = mode;
    const isDuel = mode === 'duel';
    this.modeSoloBtnEl.classList.toggle('is-active', !isDuel);
    this.modeDuelBtnEl.classList.toggle('is-active', isDuel);
    this.soloCtaRowEl.hidden = isDuel;
    this.duelLobbyEl.hidden = !isDuel;
    this.titleBriefEl.textContent = isDuel
      ? 'Serverless P2P 1v1 tactical gunfight. Create a room and share the link or code, then win 5 rounds.'
      : 'Infiltrate the rain-slicked safehouse compound, eliminate entrenched hostiles across three tactical phases, and hold the central LZ for extraction.';
  }

  private syncPauseAndAarButtons(): void {
    this.pauseRestartBtnEl.hidden = this.activeSessionDuel;
    this.pauseLeaveBtnEl.hidden = !this.activeSessionDuel;
    this.aarMenuBtnEl.hidden = !this.activeSessionDuel;
    const canRematch =
      this.activeSessionDuel &&
      Boolean(this.duelLobbyState?.connected) &&
      !this.duelLobbyState?.forfeitWin;
    this.aarRedeployBtnEl.hidden = this.activeSessionDuel && !canRematch;
    if (!this.activeSessionDuel) {
      this.aarRedeployLabelEl.textContent = 'REDEPLOY';
    } else if (this.duelLobbyState?.rematchPending) {
      this.aarRedeployLabelEl.textContent = 'WAITING FOR RIVAL...';
    } else {
      this.aarRedeployLabelEl.textContent = 'REMATCH';
    }
  }

  private updateDuelHudStrip(duel: DuelHudSnapshot): void {
    this.objBannerEl.hidden = true;
    this.waypointEl.hidden = true;
    this.duelScoreboardEl.hidden = false;
    this.duelYouScoreEl.textContent = String(duel.localScore);
    this.duelRivalScoreEl.textContent = String(duel.rivalScore);
    this.duelRoundEl.textContent = `ROUND ${duel.roundNumber}`;
    this.duelTargetEl.textContent = `FT${duel.maxWins}`;
    this.duelPingEl.textContent = duel.pingMs !== null ? `${duel.pingMs}ms` : '--ms';

    const showCountdown = duel.phase === 'countdown' && duel.countdownSeconds > 0.05;
    this.duelCountdownEl.hidden = !showCountdown;
    if (showCountdown) {
      this.duelCountdownLabelEl.textContent = `ROUND ${duel.roundNumber} // GET READY`;
      this.duelCountdownNumEl.textContent = String(Math.max(1, Math.ceil(duel.countdownSeconds)));
    }
  }

  triggerHitmarker(kind: HitmarkerKind): void {
    this.hitmarkerEl.dataset.kind = kind;
    this.hitmarkerEl.classList.add('is-active');
    this.hitmarkerDuration =
      kind === 'kill' ? 0.36 : kind === 'headshot' ? 0.32 : kind === 'armor' ? 0.26 : 0.2;
    this.hitmarkerTimer = this.hitmarkerDuration;
    const initScale = kind === 'headshot' || kind === 'kill' ? 1.24 : 1.16;
    this.hitmarkerEl.style.opacity = '1';
    this.hitmarkerEl.style.transform = `translate(-50%, -50%) scale(${initScale.toFixed(3)})`;
  }

  triggerDamageDirection(
    attackerWorldPos: THREE.Vector3,
    playerPos: THREE.Vector3,
    playerYaw: number,
  ): void {
    let slot = this.damageArcs.find((item) => !item.active);
    if (!slot) {
      slot = this.damageArcs.reduce((oldest, current) => (current.ttl < oldest.ttl ? current : oldest));
    }
    slot.active = true;
    slot.maxTtl = DAMAGE_ARC_LIFETIME_S;
    slot.ttl = DAMAGE_ARC_LIFETIME_S;
    slot.attackerPos.copy(attackerWorldPos);

    const relDeg = this.computeRelativeBearingDeg(
      attackerWorldPos.x - playerPos.x,
      attackerWorldPos.z - playerPos.z,
      playerYaw,
    );
    slot.el.style.transform = `rotate(${relDeg.toFixed(1)}deg)`;
    slot.el.style.opacity = '1';

    this.damageVignetteAlpha = Math.min(1, this.damageVignetteAlpha + 0.72);
    this.damageVignetteEl.style.opacity = this.damageVignetteAlpha.toFixed(3);
  }

  pushKillFeed(entry: Omit<KillFeedEntry, 'id' | 'timestamp'>): void {
    const id = this.nextKillFeedId++;
    const row = document.createElement('div');
    row.className = 'kf-entry';
    if (entry.headshot) row.classList.add('is-headshot');
    else if (entry.explosive) row.classList.add('is-explosive');

    const killerSpan = document.createElement('span');
    killerSpan.className = 'kf-killer';
    killerSpan.textContent = entry.killer;

    const weaponSpan = document.createElement('span');
    weaponSpan.className = 'kf-weapon';
    weaponSpan.textContent = `[${entry.weapon}]`;

    const iconSpan = document.createElement('span');
    iconSpan.className = 'kf-icon';
    iconSpan.textContent = entry.headshot ? '\u2316' : entry.explosive ? '\u2739' : '\u25B8';

    const victimSpan = document.createElement('span');
    victimSpan.className = 'kf-victim';
    victimSpan.textContent = entry.victim;

    row.append(killerSpan, weaponSpan, iconSpan, victimSpan);
    // Immediately crisp & legible on frame 0 (even when paused for screenshot or reduced-motion!)
    row.classList.add('is-visible');
    row.style.opacity = '1';
    row.style.transform = 'translateX(0)';
    this.killFeedEl.appendChild(row);

    this.killFeedItems.push({
      id,
      el: row,
      age: 0,
      lifetime: KILLFEED_LIFETIME_S,
    });

    while (this.killFeedItems.length > MAX_KILLFEED_ITEMS) {
      const removed = this.killFeedItems.shift();
      removed?.el.remove();
    }
  }

  pushScorePopup(event: ScorePopupEvent): void {
    const upperLabel = event.label.toUpperCase();
    const category: 'armor' | 'ammo' | 'other' = upperLabel.includes('ARMOR')
      ? 'armor'
      : upperLabel.includes('AMMO')
        ? 'ammo'
        : 'other';

    // Dedupe rapid simultaneous resupply / identical popups (e.g. armor pickup double-emit)
    const displayLabel =
      category === 'armor'
        ? 'ARMOR RESUPPLY'
        : category === 'ammo'
          ? 'AMMO RESUPPLY'
          : event.label;

    const existingDup = this.scorePopupItems.find(
      (entry) =>
        entry.age < 0.45 &&
        ((category !== 'other' && entry.category === category) || entry.label === displayLabel),
    );
    if (existingDup) {
      existingDup.age = 0;
      existingDup.lifetime = SCORE_POPUP_LIFETIME_S;
      const ptsEl = existingDup.el.querySelector('.score-popup-pts');
      const lblEl = existingDup.el.querySelector('.score-popup-lbl');
      if (ptsEl) ptsEl.textContent = `+${Math.round(event.points)}`;
      if (lblEl) lblEl.textContent = displayLabel;
      existingDup.el.style.opacity = '1';
      existingDup.el.style.transform = 'translate(0px, 0px) scale(1.04)';
      return;
    }

    const item = document.createElement('div');
    item.className = event.headshot
      ? 'score-popup is-headshot is-visible'
      : 'score-popup is-visible';

    const pts = document.createElement('span');
    pts.className = 'score-popup-pts';
    pts.textContent = `+${Math.round(event.points)}`;

    const lbl = document.createElement('span');
    lbl.className = 'score-popup-lbl';
    lbl.textContent = displayLabel;

    item.append(pts, lbl);
    // Immediately crisp & legible on frame 0 (even when paused for screenshot or reduced-motion!)
    item.style.opacity = '1';
    item.style.transform = 'translate(0px, 0px) scale(1.04)';
    this.scoreFeedEl.appendChild(item);

    this.scorePopupItems.push({
      el: item,
      label: displayLabel,
      category,
      age: 0,
      lifetime: SCORE_POPUP_LIFETIME_S,
    });

    while (this.scorePopupItems.length > MAX_SCORE_POPUPS) {
      const removed = this.scorePopupItems.shift();
      removed?.el.remove();
    }
  }

  showPhaseBanner(title: string, detail: string): void {
    this.phaseBannerTitleEl.textContent = formatPhaseBannerTitle(title);
    this.phaseBannerDetailEl.textContent = detail;
    this.phaseBannerTimer = PHASE_BANNER_DURATION_S;
    this.phaseBannerEl.hidden = false;
    this.phaseBannerEl.style.opacity = '0';
    this.phaseBannerEl.style.transform = 'translate(-50%, -10px)';
  }

  clearPhaseBanner(): void {
    this.phaseBannerTimer = 0;
    this.phaseBannerEl.hidden = true;
    this.phaseBannerEl.style.opacity = '0';
    this.phaseBannerEl.style.transform = 'translate(-50%, -10px)';
    this.vitalsSynced = false;
    this.clearArmorFlash();
  }

  reset(): void {
    this.vitalsSynced = false;
    this.prevHealth = 100;
    this.delayedHealth = 100;
    this.healthTrailHold = 0;
    this.clearArmorFlash(100);
  }

  update(
    snapshot: PlayerHudSnapshot,
    blips: RadarBlip[],
    camera: THREE.PerspectiveCamera,
    delta: number,
  ): void {
    const dt = clamp(Number.isFinite(delta) ? delta : 0.016, 0, 0.1);
    this.hudTime += dt;

    const enteredPlayingFromNonPlay =
      snapshot.mode === 'playing' &&
      this.currentMode !== 'playing' &&
      this.currentMode !== 'paused';

    // Handle fresh mission start / redeploy reset cleanly (only when mission timer actually restarts at 0!)
    const isFreshRestart =
      snapshot.mode === 'playing' &&
      snapshot.elapsed < 0.35 &&
      ((this.currentMode !== null &&
        this.currentMode !== 'playing' &&
        this.currentMode !== 'paused') ||
        this.lastElapsed > 1.0);

    if (isFreshRestart) {
      this.resetTransientState(snapshot);
    } else if (
      snapshot.mode === 'playing' &&
      (snapshot.elapsed <= 0.05 || enteredPlayingFromNonPlay || !this.vitalsSynced)
    ) {
      // Sync vitals baseline cleanly without firing a false white armor-break flash on frame 0 / state switches
      const maxHp = Math.max(1, snapshot.maxHealth);
      const maxArmor = Math.max(1, snapshot.maxArmor);
      const clampedHp = clamp(snapshot.health, 0, maxHp);
      const clampedArmor = clamp(snapshot.armor, 0, maxArmor);
      this.prevHealth = clampedHp;
      this.delayedHealth = clampedHp;
      this.healthTrailHold = 0;
      this.clearArmorFlash(clampedArmor);
      this.vitalsSynced = true;
    }
    this.lastElapsed = snapshot.elapsed;

    // Handle game mode transitions (title / playing / paused / victory / kia)
    if (snapshot.mode !== this.currentMode) {
      this.applyModeVisuals(snapshot.mode);
      if (snapshot.mode === 'victory' || snapshot.mode === 'kia') {
        this.populateAfterAction(snapshot);
      }
      if (snapshot.mode !== 'playing' && snapshot.mode !== 'paused') {
        this.vitalsSynced = false;
        this.clearArmorFlash();
      }
    }

    if (snapshot.mode !== 'playing') {
      // Gently decay vignette when paused or leaving gameplay
      if (this.damageVignetteAlpha > 0) {
        this.damageVignetteAlpha = Math.max(0, this.damageVignetteAlpha - dt * 3);
        this.damageVignetteEl.style.opacity = this.damageVignetteAlpha.toFixed(3);
      }
      if (snapshot.mode !== 'paused') {
        this.lowHealthVignetteEl.classList.remove('is-critical');
        this.lowHealthVignetteEl.style.opacity = '0';
      }
      return;
    }

    if (!this.visible) {
      return;
    }

    // Update authentic Axon bodycam live UTC timestamp once per second
    if (this.bodycamEnabled) {
      const sec = Math.floor(Math.max(0, snapshot.elapsed));
      if (sec !== this.lastBodycamSec) {
        this.lastBodycamSec = sec;
        this.bodycamStampEl.textContent = formatBodycamUtc(sec);
      }
      this.waypointEl.hidden = true;
      this.crosshairEl.style.opacity = '0';
      if (snapshot.duel?.active) {
        this.updateDuelHudStrip(snapshot.duel);
      } else {
        this.duelScoreboardEl.hidden = true;
        this.duelCountdownEl.hidden = true;
      }
    } else {
      this.renderCompass(snapshot, blips);
      if (snapshot.duel?.active) {
        this.updateDuelHudStrip(snapshot.duel);
      } else {
        this.duelScoreboardEl.hidden = true;
        this.duelCountdownEl.hidden = true;
        this.objBannerEl.hidden = false;
        this.updateObjective(snapshot);
        this.updateWaypoint(snapshot, camera);
      }
      this.renderRadar(snapshot, blips);
      this.updateCrosshair(snapshot, dt);
    }

    this.updateVitals(snapshot, dt);
    this.updateWeapon(snapshot);
    this.updateHitmarker(dt);
    this.updateDamageArcs(snapshot, dt);
    this.updateKillFeed(dt);
    this.updateScoreFeed(dt);
    this.updatePhaseBanner(dt);
    this.updateTouchControls(snapshot);
  }

  dispose(): void {
    for (const cleanup of this.cleanups) {
      cleanup();
    }
    this.cleanups.length = 0;

    for (const item of this.killFeedItems) {
      item.el.remove();
    }
    this.killFeedItems.length = 0;

    for (const item of this.scorePopupItems) {
      item.el.remove();
    }
    this.scorePopupItems.length = 0;

    this.damageArcsContainerEl.replaceChildren();
    this.damageArcs.length = 0;
    document.body.classList.remove('cod-overlay-active', 'cod-bodycam-mode');
  }

  // =========================================================================
  // Initialization & Event Binding
  // =========================================================================
  private requireEl<T extends Element = HTMLElement>(selector: string): T {
    const el = document.querySelector<T>(selector);
    if (!el) throw new Error(`Missing required CodHud element: ${selector}`);
    return el;
  }

  private bindClick(el: HTMLElement, handler: () => void): void {
    const listener = (event: Event) => {
      event.preventDefault();
      handler();
    };
    el.addEventListener('click', listener);
    this.cleanups.push(() => el.removeEventListener('click', listener));
  }

  private bindOverlayControls(): void {
    this.bindClick(this.requireEl('#cod-btn-deploy'), () => this.callbacks.onDeploy());
    this.bindClick(this.requireEl('#cod-btn-resume'), () => this.callbacks.onResume());
    this.bindClick(this.requireEl('#cod-btn-pause-restart'), () => this.callbacks.onRestart());
    this.bindClick(this.pauseLeaveBtnEl, () => this.callbacks.onLeaveToTitle());
    this.bindClick(this.aarMenuBtnEl, () => this.callbacks.onLeaveToTitle());
    this.bindClick(this.requireEl('#cod-btn-redeploy'), () => {
      if (this.activeSessionDuel) {
        this.callbacks.onDuelRematch();
      } else {
        this.callbacks.onRestart();
      }
    });

    this.bindClick(this.modeSoloBtnEl, () => this.setSelectedTitleMode('solo'));
    this.bindClick(this.modeDuelBtnEl, () => this.setSelectedTitleMode('duel'));
    this.bindClick(this.requireEl('#cod-btn-duel-create'), () => this.callbacks.onDuelCreate());
    this.bindClick(this.requireEl('#cod-btn-duel-join'), () =>
      this.callbacks.onDuelJoin(this.duelCodeInputEl.value),
    );
    this.bindClick(this.requireEl('#cod-btn-duel-cancel'), () => this.callbacks.onDuelCancel());

    let copyResetTimer = 0;
    this.bindClick(this.duelCopyBtnEl, () => {
      const code = this.duelLobbyState?.roomCode ?? '';
      if (!code) return;
      const url = new URL(window.location.href);
      url.searchParams.set('room', code);
      void navigator.clipboard?.writeText(url.toString()).catch(() => undefined);
      this.duelCopyBtnEl.textContent = 'COPIED!';
      if (copyResetTimer) window.clearTimeout(copyResetTimer);
      copyResetTimer = window.setTimeout(() => {
        this.duelCopyBtnEl.textContent = 'COPY INVITE LINK';
      }, 1500);
    });
    this.cleanups.push(() => {
      if (copyResetTimer) window.clearTimeout(copyResetTimer);
    });

    const onCodeKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        event.stopPropagation();
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        this.callbacks.onDuelJoin(this.duelCodeInputEl.value);
      }
    };
    this.duelCodeInputEl.addEventListener('keydown', onCodeKeyDown);
    this.cleanups.push(() => this.duelCodeInputEl.removeEventListener('keydown', onCodeKeyDown));

    for (const btn of this.settingButtons) {
      const setting = btn.dataset.setting;
      const value = btn.dataset.value;
      if (!setting || !value) continue;

      this.bindClick(btn, () => {
        if (setting === 'quality' && (value === 'ultra' || value === 'high' || value === 'balanced')) {
          if (this.quality !== value) {
            this.quality = value;
            this.syncSettingButtons();
            this.callbacks.onQualityChange(value);
          }
        } else if (setting === 'bodycam') {
          const next = value === 'on';
          if (this.bodycamEnabled !== next) {
            this.setBodycamHudMode(next);
            this.callbacks.onBodycamToggle(next);
          }
        } else if (setting === 'mute') {
          const next = value === 'on';
          if (this.muted !== next) {
            this.muted = next;
            this.syncSettingButtons();
            this.callbacks.onMuteToggle(next);
          }
        }
      });
    }

    for (const slider of this.sensitivitySliders) {
      const listener = () => {
        const parsed = Number.parseFloat(slider.value);
        if (!Number.isFinite(parsed)) return;
        const clamped = clamp(parsed, 0.2, 2.5);
        if (Math.abs(clamped - this.sensitivityScale) > 1e-4) {
          this.setSensitivityScale(clamped);
          this.callbacks.onSensitivityChange(clamped);
        }
      };
      slider.addEventListener('input', listener);
      this.cleanups.push(() => slider.removeEventListener('input', listener));
    }
  }

  private bindTouchFeedback(): void {
    const touchBtns = [
      this.touchFireBtnEl,
      this.touchAdsBtnEl,
      this.touchReloadBtnEl,
      this.touchFragBtnEl,
      this.touchCrouchBtnEl,
      this.touchSwapBtnEl,
    ].filter((el): el is HTMLElement => el !== null);

    const clearAllPressed = () => {
      this.touchStickEl?.classList.remove('is-active');
      for (const btn of touchBtns) {
        btn.classList.remove('is-pressed');
      }
      // Guard against stuck fire input if focus/visibility is interrupted mid-press
      if (this.touchFireBtnEl) {
        this.touchFireBtnEl.dispatchEvent(new Event('touchend'));
      }
    };

    if (this.touchStickEl) {
      const stick = this.touchStickEl;
      const onStart = () => stick.classList.add('is-active');
      const onEnd = () => stick.classList.remove('is-active');
      stick.addEventListener('touchstart', onStart, { passive: true });
      stick.addEventListener('touchend', onEnd, { passive: true });
      stick.addEventListener('touchcancel', onEnd, { passive: true });
      this.cleanups.push(() => {
        stick.removeEventListener('touchstart', onStart);
        stick.removeEventListener('touchend', onEnd);
        stick.removeEventListener('touchcancel', onEnd);
      });
    }

    for (const btn of touchBtns) {
      const onDown = () => btn.classList.add('is-pressed');
      const onUp = () => btn.classList.remove('is-pressed');
      const onTouchCancel = () => {
        btn.classList.remove('is-pressed');
        if (btn === this.touchFireBtnEl) {
          btn.dispatchEvent(new Event('touchend'));
        }
      };

      btn.addEventListener('pointerdown', onDown);
      btn.addEventListener('pointerup', onUp);
      btn.addEventListener('pointercancel', onUp);
      btn.addEventListener('lostpointercapture', onUp);
      btn.addEventListener('touchstart', onDown, { passive: true });
      btn.addEventListener('touchend', onUp, { passive: true });
      btn.addEventListener('touchcancel', onTouchCancel, { passive: true });

      this.cleanups.push(() => {
        btn.removeEventListener('pointerdown', onDown);
        btn.removeEventListener('pointerup', onUp);
        btn.removeEventListener('pointercancel', onUp);
        btn.removeEventListener('lostpointercapture', onUp);
        btn.removeEventListener('touchstart', onDown);
        btn.removeEventListener('touchend', onUp);
        btn.removeEventListener('touchcancel', onTouchCancel);
      });
    }

    const onVisibilityChange = () => {
      if (document.hidden) clearAllPressed();
    };
    window.addEventListener('blur', clearAllPressed);
    document.addEventListener('visibilitychange', onVisibilityChange);
    this.cleanups.push(() => {
      window.removeEventListener('blur', clearAllPressed);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    });
  }

  private syncSettingButtons(): void {
    for (const btn of this.settingButtons) {
      const setting = btn.dataset.setting;
      const value = btn.dataset.value;
      let active = false;
      if (setting === 'quality') active = value === this.quality;
      else if (setting === 'bodycam') active = (value === 'on') === this.bodycamEnabled;
      else if (setting === 'mute') active = (value === 'on') === this.muted;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  private initDamageArcPool(): void {
    const svgNs = 'http://www.w3.org/2000/svg';
    this.damageArcsContainerEl.replaceChildren();
    this.damageArcs.length = 0;

    for (let i = 0; i < 4; i++) {
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('viewBox', '0 0 240 240');
      svg.setAttribute('class', 'damage-arc');

      const path = document.createElementNS(svgNs, 'path');
      // Razor-sharp curved MWIII directional threat crescent at 12 o'clock
      path.setAttribute(
        'd',
        'M 72 22 A 108 108 0 0 1 168 22 L 159 35 A 94 94 0 0 0 81 35 Z',
      );
      path.setAttribute('fill', '#ff2d2d');
      svg.appendChild(path);

      this.damageArcsContainerEl.appendChild(svg);
      this.damageArcs.push({
        el: svg,
        active: false,
        ttl: 0,
        maxTtl: DAMAGE_ARC_LIFETIME_S,
        attackerPos: new THREE.Vector3(),
      });
    }
  }

  private applyModeVisuals(mode: GameModeState): void {
    this.currentMode = mode;

    this.titleOverlayEl.hidden = mode !== 'title';
    this.pauseOverlayEl.hidden = mode !== 'paused';
    this.aarOverlayEl.hidden = mode !== 'victory' && mode !== 'kia';
    document.body.classList.toggle('cod-overlay-active', mode !== 'playing');

    this.syncPauseAndAarButtons();
    this.refreshHudVisibility();
  }

  private refreshHudVisibility(): void {
    const showHud = this.visible && (this.currentMode === 'playing' || this.currentMode === 'paused');
    this.hudEl.hidden = !showHud;
    this.hudEl.classList.toggle('is-dimmed', this.currentMode === 'paused');
    this.hudEl.classList.toggle('is-bodycam-mode', this.bodycamEnabled);
    document.body.classList.toggle('cod-bodycam-mode', this.bodycamEnabled);

    const showBodycam = this.visible && this.bodycamEnabled && this.currentMode === 'playing';
    this.bodycamOverlayEl.hidden = !showBodycam;
  }

  private resetTransientState(snapshot: PlayerHudSnapshot): void {
    this.hitmarkerTimer = 0;
    this.hitmarkerEl.classList.remove('is-active');
    this.hitmarkerEl.style.opacity = '0';
    this.damageVignetteAlpha = 0;
    this.damageVignetteEl.style.opacity = '0';
    this.lowHealthVignetteEl.classList.remove('is-critical');
    this.lowHealthVignetteEl.style.opacity = '0';
    this.phaseBannerTimer = 0;
    this.phaseBannerEl.hidden = true;

    for (const arc of this.damageArcs) {
      arc.active = false;
      arc.ttl = 0;
      arc.el.style.opacity = '0';
    }

    for (const item of this.killFeedItems) {
      item.el.remove();
    }
    this.killFeedItems.length = 0;

    for (const item of this.scorePopupItems) {
      item.el.remove();
    }
    this.scorePopupItems.length = 0;

    const maxHp = Math.max(1, snapshot.maxHealth);
    const maxArmor = Math.max(1, snapshot.maxArmor);
    const clampedHp = clamp(snapshot.health, 0, maxHp);
    const clampedArmor = clamp(snapshot.armor, 0, maxArmor);
    this.prevHealth = clampedHp;
    this.delayedHealth = clampedHp;
    this.healthTrailHold = 0;
    this.clearArmorFlash(clampedArmor);
    this.vitalsSynced = true;
  }

  private clearArmorFlash(syncArmor?: number): void {
    if (syncArmor !== undefined) {
      this.prevArmor = syncArmor;
    }
    this.armorFlashTimer = 0;
    this.vitalsBlockEl.classList.remove('armor-hit');
    for (let i = 0; i < this.armorSegEls.length; i++) {
      this.armorSegEls[i].classList.remove('is-flashing');
    }
  }

  // =========================================================================
  // 1. Top Bearing Compass
  // =========================================================================
  private renderCompass(snapshot: PlayerHudSnapshot, blips: RadarBlip[]): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.compassCanvas.getBoundingClientRect();
    const cssW = Math.max(120, Math.round(rect.width));
    const cssH = Math.max(24, Math.round(rect.height));

    if (cssW !== this.compassCssW || cssH !== this.compassCssH || dpr !== this.compassDpr) {
      this.compassCssW = cssW;
      this.compassCssH = cssH;
      this.compassDpr = dpr;
      this.compassCanvas.width = Math.round(cssW * dpr);
      this.compassCanvas.height = Math.round(cssH * dpr);
    }

    const headingDeg = normalizeDeg((-snapshot.yawRad * 180) / Math.PI);
    const roundedDeg = Math.round(headingDeg) % 360;
    const degStr = `${String(roundedDeg).padStart(3, '0')}\u00B0`;
    if (degStr !== this.lastHeadingStr) {
      this.lastHeadingStr = degStr;
      this.compassDegEl.textContent = degStr;
    }

    const ctx = this.compassCtx;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const midX = cssW * 0.5;
    const baseY = cssH - 6;
    const pxPerDeg = cssW / (COMPASS_HALF_SPAN_DEG * 2);

    // Subtle baseline horizon rule
    ctx.strokeStyle = 'rgba(242, 245, 247, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, baseY + 0.5);
    ctx.lineTo(cssW, baseY + 0.5);
    ctx.stroke();

    // Ticks & degree / cardinal labels
    const startDeg = Math.floor((headingDeg - COMPASS_HALF_SPAN_DEG) / 5) * 5;
    const endDeg = Math.ceil((headingDeg + COMPASS_HALF_SPAN_DEG) / 5) * 5;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.92)';
    ctx.shadowBlur = 4;

    for (let deg = startDeg; deg <= endDeg; deg += 5) {
      const x = midX + (deg - headingDeg) * pxPerDeg;
      if (x < -12 || x > cssW + 12) continue;

      const norm = ((deg % 360) + 360) % 360;
      const cardinal = CARDINAL_LABELS[norm];
      const isFifteen = norm % 15 === 0;

      ctx.strokeStyle = cardinal
        ? cardinal.major
          ? 'rgba(242, 245, 247, 0.85)'
          : 'rgba(242, 245, 247, 0.55)'
        : isFifteen
          ? 'rgba(242, 245, 247, 0.48)'
          : 'rgba(242, 245, 247, 0.24)';
      ctx.lineWidth = cardinal?.major ? 1.5 : 1;

      const tickH = cardinal ? (cardinal.major ? 7 : 5) : isFifteen ? 5 : 3;
      ctx.beginPath();
      ctx.moveTo(x, baseY);
      ctx.lineTo(x, baseY - tickH);
      ctx.stroke();

      if (cardinal) {
        ctx.font = cardinal.major
          ? '700 13px "Chakra Petch", "Rajdhani", "Bahnschrift", sans-serif'
          : '600 10.5px "Chakra Petch", "Rajdhani", "Bahnschrift", sans-serif';
        ctx.fillStyle = norm === 0 ? '#f2b84b' : cardinal.major ? '#f2f5f7' : '#b7c4d0';
        ctx.fillText(cardinal.text, x, baseY - tickH - 2);
      } else if (isFifteen) {
        ctx.font = '600 9.5px "Chakra Petch", "Rajdhani", "Bahnschrift", sans-serif';
        ctx.fillStyle = 'rgba(202, 214, 224, 0.72)';
        ctx.fillText(String(norm), x, baseY - tickH - 2);
      }
    }

    // Live enemy gunfire pings along compass strip
    let leftGunfireAlpha = 0;
    let rightGunfireAlpha = 0;
    for (let i = 0; i < blips.length; i++) {
      const b = blips[i];
      if (b.role !== 'rifleman' && b.role !== 'breacher' && b.role !== 'marksman') continue;
      if (b.firingTimer <= 0) continue;

      const relDeg = wrap180(
        bearingDegFromDelta(b.x - snapshot.position.x, b.z - snapshot.position.z) - headingDeg,
      );
      const alpha = clamp(b.firingTimer / 1.2, 0.28, 1);

      if (Math.abs(relDeg) <= COMPASS_HALF_SPAN_DEG - 4) {
        const x = midX + relDeg * pxPerDeg;
        // Soft red gunfire halo
        ctx.shadowColor = 'rgba(255, 48, 48, 0.9)';
        ctx.shadowBlur = 8;
        ctx.fillStyle = `rgba(255, 59, 59, ${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.moveTo(x, baseY - 5);
        ctx.lineTo(x + 4.5, baseY);
        ctx.lineTo(x, baseY + 5);
        ctx.lineTo(x - 4.5, baseY);
        ctx.closePath();
        ctx.fill();
      } else if (relDeg < 0) {
        leftGunfireAlpha = Math.max(leftGunfireAlpha, alpha);
      } else {
        rightGunfireAlpha = Math.max(rightGunfireAlpha, alpha);
      }
    }

    if (leftGunfireAlpha > 0) {
      ctx.fillStyle = `rgba(255, 59, 59, ${(leftGunfireAlpha * 0.9).toFixed(2)})`;
      ctx.fillRect(10, baseY - 5, 3, 9);
    }
    if (rightGunfireAlpha > 0) {
      ctx.fillStyle = `rgba(255, 59, 59, ${(rightGunfireAlpha * 0.9).toFixed(2)})`;
      ctx.fillRect(cssW - 13, baseY - 5, 3, 9);
    }

    if (!snapshot.duel?.active) {
      // Amber objective diamond pinned on compass bearing
      const objBearing = bearingDegFromDelta(
        snapshot.objectiveWorldPos.x - snapshot.position.x,
        snapshot.objectiveWorldPos.z - snapshot.position.z,
      );
      const relObjDeg = clamp(
        wrap180(objBearing - headingDeg),
        -(COMPASS_HALF_SPAN_DEG - 6),
        COMPASS_HALF_SPAN_DEG - 6,
      );
      const objX = midX + relObjDeg * pxPerDeg;

      ctx.shadowColor = 'rgba(0, 0, 0, 0.95)';
      ctx.shadowBlur = 4;
      ctx.fillStyle = '#f2b84b';
      ctx.strokeStyle = '#090d12';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(objX, baseY - 5.5);
      ctx.lineTo(objX + 5.5, baseY);
      ctx.lineTo(objX, baseY + 5.5);
      ctx.lineTo(objX - 5.5, baseY);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  // =========================================================================
  // 2. Top-Left Objective Readout
  // =========================================================================
  private updateObjective(snapshot: PlayerHudSnapshot): void {
    const cleanTitle = stripPhasePrefix(snapshot.objectiveTitle) || snapshot.objectiveTitle;
    const phaseLabel = `PHASE ${snapshot.phase} // ${cleanTitle}`;
    if (phaseLabel !== this.lastObjPhase) {
      this.lastObjPhase = phaseLabel;
      this.objPhaseEl.textContent = phaseLabel;
    }

    if (snapshot.phase !== this.lastMobilePhase) {
      this.lastMobilePhase = snapshot.phase;
      this.objMobilePhaseEl.textContent = `PHASE ${snapshot.phase}`;
    }

    if (snapshot.objectiveDetail !== this.lastObjDetail) {
      this.lastObjDetail = snapshot.objectiveDetail;
      this.objDetailEl.textContent = snapshot.objectiveDetail;
    }

    if (snapshot.enemiesRemaining !== this.lastHostiles) {
      this.lastHostiles = snapshot.enemiesRemaining;
      const isClear = snapshot.enemiesRemaining <= 0;
      const hostileText = isClear ? 'CLEAR' : String(snapshot.enemiesRemaining).padStart(2, '0');
      this.objHostilesEl.textContent = hostileText;
      this.objHostilesWrapEl.classList.toggle('is-clear', isClear);
      this.objMobileHostilesEl.textContent = hostileText;
      this.objMobilePillEl.classList.toggle('is-clear', isClear);
    }

    const clockStr = formatClock(snapshot.elapsed);
    if (clockStr !== this.lastClockStr) {
      this.lastClockStr = clockStr;
      this.objTimerEl.textContent = clockStr;
    }

    const showCapture = snapshot.phase === 3;
    this.captureWrapEl.hidden = !showCapture;
    if (showCapture) {
      const pct = Math.round(clamp(snapshot.captureProgress, 0, 1) * 100);
      if (pct !== this.lastCapturePct) {
        this.lastCapturePct = pct;
        this.capturePctEl.textContent = `${pct}%`;
        this.captureFillEl.style.width = `${pct}%`;
      }
    }
  }

  // =========================================================================
  // 3. Bottom-Left Tactical Minimap Radar
  // =========================================================================
  private renderRadar(snapshot: PlayerHudSnapshot, blips: RadarBlip[]): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.radarCanvas.getBoundingClientRect();
    const size = Math.max(72, Math.round(rect.width));

    if (size !== this.radarCssSize || dpr !== this.radarDpr) {
      this.radarCssSize = size;
      this.radarDpr = dpr;
      this.radarCanvas.width = Math.round(size * dpr);
      this.radarCanvas.height = Math.round(size * dpr);
    }

    const ctx = this.radarCtx;
    const cx = size * 0.5;
    const cy = size * 0.5;
    const scale = (size * 0.5) / RADAR_WORLD_RANGE_M;
    const px = snapshot.position.x;
    const pz = snapshot.position.z;
    const yaw = snapshot.yawRad;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // Dark tactical grid surface
    const bgGrad = ctx.createRadialGradient(cx, cy, 4, cx, cy, size * 0.72);
    bgGrad.addColorStop(0, 'rgba(18, 28, 38, 0.9)');
    bgGrad.addColorStop(1, 'rgba(8, 13, 19, 0.94)');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, size, size);

    // Subtle range rings & tactical axes
    ctx.strokeStyle = 'rgba(174, 196, 218, 0.1)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, 12 * scale, 0, Math.PI * 2);
    ctx.arc(cx, cy, 22 * scale, 0, Math.PI * 2);
    ctx.moveTo(0, cy);
    ctx.lineTo(size, cy);
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, size);
    ctx.stroke();

    // Compound architectural footprints in heading-up space
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(yaw);
    ctx.scale(scale, scale);
    ctx.translate(-px, -pz);

    // Outer compound perimeter boundary
    ctx.strokeStyle = 'rgba(176, 198, 220, 0.22)';
    ctx.lineWidth = 1 / scale;
    ctx.setLineDash([2.2, 1.8]);
    ctx.strokeRect(
      COMPOUND_BOUNDS.minX,
      COMPOUND_BOUNDS.minZ,
      COMPOUND_BOUNDS.maxX - COMPOUND_BOUNDS.minX,
      COMPOUND_BOUNDS.maxZ - COMPOUND_BOUNDS.minZ,
    );
    ctx.setLineDash([]);

    for (let i = 0; i < this.radarWalls.length; i++) {
      const wall = this.radarWalls[i];
      ctx.save();
      ctx.translate(wall.x, wall.z);
      if (wall.rotY) {
        ctx.rotate(-wall.rotY);
      }

      if (wall.kind === 'building') {
        ctx.fillStyle = 'rgba(66, 82, 98, 0.82)';
        ctx.strokeStyle = 'rgba(166, 190, 212, 0.46)';
        ctx.lineWidth = 1.1 / scale;
      } else if (wall.kind === 'container') {
        ctx.fillStyle = 'rgba(54, 84, 96, 0.78)';
        ctx.strokeStyle = 'rgba(130, 178, 196, 0.42)';
        ctx.lineWidth = 0.9 / scale;
      } else if (wall.kind === 'vehicle') {
        ctx.fillStyle = 'rgba(84, 92, 82, 0.8)';
        ctx.strokeStyle = 'rgba(168, 178, 162, 0.45)';
        ctx.lineWidth = 0.9 / scale;
      } else {
        ctx.fillStyle = 'rgba(116, 130, 144, 0.66)';
        ctx.strokeStyle = 'rgba(196, 210, 224, 0.34)';
        ctx.lineWidth = 0.75 / scale;
      }

      const hw = wall.w * 0.5;
      const hd = wall.d * 0.5;
      ctx.fillRect(-hw, -hd, wall.w, wall.d);
      ctx.strokeRect(-hw, -hd, wall.w, wall.d);
      ctx.restore();
    }
    ctx.restore();

    // Player translucent FOV vision cone (pointing UP on heading-up radar)
    const fovLen = size * 0.36;
    const fovHalfAngle = (36 * Math.PI) / 180;
    const coneGrad = ctx.createRadialGradient(cx, cy, 2, cx, cy, fovLen);
    coneGrad.addColorStop(0, 'rgba(220, 236, 250, 0.24)');
    coneGrad.addColorStop(1, 'rgba(220, 236, 250, 0)');
    ctx.fillStyle = coneGrad;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, fovLen, -Math.PI * 0.5 - fovHalfAngle, -Math.PI * 0.5 + fovHalfAngle);
    ctx.closePath();
    ctx.fill();

    // Helper: transform world XZ to heading-up radar pixel coordinates
    const isCircular =
      window.innerWidth <= 767 || window.matchMedia('(pointer: coarse)').matches;
    const maxEdge = size * 0.5 - (isCircular ? 8 : 7);
    const projectLocal = (wx: number, wz: number): [number, number] => {
      const dx = wx - px;
      const dz = wz - pz;
      const lx = (dx * cosY - dz * sinY) * scale;
      const ly = (dx * sinY + dz * cosY) * scale;
      return [lx, ly];
    };
    const isWithinRadar = (lx: number, ly: number): boolean =>
      isCircular
        ? lx * lx + ly * ly <= maxEdge * maxEdge
        : Math.abs(lx) <= maxEdge && Math.abs(ly) <= maxEdge;
    const clampToRadar = (lx: number, ly: number): [number, number] => {
      if (isCircular) {
        const dist = Math.hypot(lx, ly);
        if (dist > maxEdge && dist > 0.001) {
          const factor = maxEdge / dist;
          return [cx + lx * factor, cy + ly * factor];
        }
        return [cx + lx, cy + ly];
      }
      return [cx + clamp(lx, -maxEdge, maxEdge), cy + clamp(ly, -maxEdge, maxEdge)];
    };

    if (!snapshot.duel?.active) {
      // Objective pulsing ring + amber diamond
      const [objLx, objLy] = projectLocal(snapshot.objectiveWorldPos.x, snapshot.objectiveWorldPos.z);
      const [objClampedX, objClampedY] = clampToRadar(objLx, objLy);
      const objPulse = (this.hudTime * 1.1) % 1;

      ctx.strokeStyle = `rgba(242, 184, 75, ${((1 - objPulse) * 0.75).toFixed(2)})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(objClampedX, objClampedY, 4 + objPulse * 8.5, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = '#f2b84b';
      ctx.strokeStyle = '#090d12';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(objClampedX, objClampedY - 4.2);
      ctx.lineTo(objClampedX + 4.2, objClampedY);
      ctx.lineTo(objClampedX, objClampedY + 4.2);
      ctx.lineTo(objClampedX - 4.2, objClampedY);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Tactical Blips (barrels, pickups, enemies)
    for (let i = 0; i < blips.length; i++) {
      const b = blips[i];
      const [lx, ly] = projectLocal(b.x, b.z);
      const inBounds = isWithinRadar(lx, ly);
      const bx = cx + lx;
      const by = cy + ly;

      if (b.role === 'barrel') {
        if (!inBounds) continue;
        ctx.fillStyle = '#ff8c38';
        ctx.beginPath();
        ctx.moveTo(bx, by - 2.6);
        ctx.lineTo(bx + 2.6, by);
        ctx.lineTo(bx, by + 2.6);
        ctx.lineTo(bx - 2.6, by);
        ctx.closePath();
        ctx.fill();
      } else if (b.role === 'pickup') {
        if (!inBounds) continue;
        ctx.strokeStyle = '#5ce196';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(bx - 2.8, by);
        ctx.lineTo(bx + 2.8, by);
        ctx.moveTo(bx, by - 2.8);
        ctx.lineTo(bx, by + 2.8);
        ctx.stroke();
      } else if (b.role === 'objective') {
        if (!inBounds) continue;
        ctx.fillStyle = 'rgba(242, 184, 75, 0.72)';
        ctx.beginPath();
        ctx.arc(bx, by, 2.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Enemy blip: rifleman / breacher / marksman
        const isFiring = b.firingTimer > 0;
        if (!inBounds && !isFiring) continue;

        const [ex, ey] = clampToRadar(lx, ly);

        if (isFiring) {
          const pingFrac = 1 - clamp(b.firingTimer / 1.4, 0, 1);
          ctx.strokeStyle = `rgba(255, 59, 59, ${((1 - pingFrac) * 0.85).toFixed(2)})`;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(ex, ey, 3.5 + pingFrac * 7.5, 0, Math.PI * 2);
          ctx.stroke();

          ctx.fillStyle = '#ff3b3b';
          ctx.strokeStyle = '#090d12';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(ex, ey, 3.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else if (b.alerted) {
          ctx.fillStyle = '#ff4b4b';
          ctx.strokeStyle = '#090d12';
          ctx.lineWidth = 1;
          ctx.beginPath();
          if (b.role === 'marksman') {
            ctx.moveTo(ex, ey - 3.6);
            ctx.lineTo(ex + 3.6, ey);
            ctx.lineTo(ex, ey + 3.6);
            ctx.lineTo(ex - 3.6, ey);
            ctx.closePath();
          } else {
            ctx.arc(ex, ey, 2.9, 0, Math.PI * 2);
          }
          ctx.fill();
          ctx.stroke();
        } else {
          // Subtle close-range acoustic contact
          const distSq = (b.x - px) * (b.x - px) + (b.z - pz) * (b.z - pz);
          if (distSq <= 19 * 19) {
            ctx.fillStyle = 'rgba(255, 110, 110, 0.5)';
            ctx.beginPath();
            ctx.arc(ex, ey, 2.2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    // Player chevron arrow (centered, always pointing UP)
    ctx.fillStyle = '#f2f5f7';
    ctx.strokeStyle = '#090d12';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy - 6.5);
    ctx.lineTo(cx + 4.8, cy + 4.8);
    ctx.lineTo(cx, cy + 2.1);
    ctx.lineTo(cx - 4.8, cy + 4.8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Rotating North ('N') perimeter marker
    const northR = size * 0.5 - 9;
    const northX = isCircular
      ? cx + sinY * northR
      : cx + clamp(sinY * northR * 1.32, -northR, northR);
    const northY = isCircular
      ? cy - cosY * northR
      : cy + clamp(-cosY * northR * 1.32, -northR, northR);
    ctx.fillStyle = 'rgba(9, 13, 18, 0.86)';
    if (isCircular) {
      ctx.beginPath();
      ctx.arc(northX, northY, 6, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillRect(northX - 6, northY - 6, 12, 12);
    }
    ctx.fillStyle = '#f2b84b';
    ctx.font = '700 8.5px "Chakra Petch", "Rajdhani", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', northX, northY + 0.5);

    ctx.restore();
  }

  // =========================================================================
  // 3b. Ballistic Armor Plates, Health Bar & Stance
  // =========================================================================
  private updateVitals(snapshot: PlayerHudSnapshot, dt: number): void {
    const maxHp = Math.max(1, snapshot.maxHealth);
    const hp = clamp(snapshot.health, 0, maxHp);
    const maxArmor = Math.max(1, snapshot.maxArmor);
    const armor = clamp(snapshot.armor, 0, maxArmor);

    // Delayed red damage trail
    if (hp < this.prevHealth) {
      this.delayedHealth = Math.max(this.delayedHealth, this.prevHealth);
      this.healthTrailHold = 0.22;
    } else if (hp > this.prevHealth) {
      this.delayedHealth = hp;
    }
    this.prevHealth = hp;

    if (this.healthTrailHold > 0) {
      this.healthTrailHold = Math.max(0, this.healthTrailHold - dt);
    } else if (this.delayedHealth > hp) {
      this.delayedHealth = Math.max(hp, this.delayedHealth - maxHp * 0.55 * dt);
    }

    // Armor break / hit flash (strictly suppressed on initial sync / fresh start)
    if (armor < this.prevArmor - 0.1) {
      this.armorFlashTimer = 0.14;
      this.vitalsBlockEl.classList.add('armor-hit');
    }
    this.prevArmor = armor;
    if (this.armorFlashTimer > 0) {
      this.armorFlashTimer = Math.max(0, this.armorFlashTimer - dt);
      if (this.armorFlashTimer === 0) {
        this.clearArmorFlash();
      }
    }

    // 3-segment armor plate fill
    const plateCap = maxArmor / 3;
    for (let i = 0; i < 3; i++) {
      const segPct = clamp((armor - i * plateCap) / plateCap, 0, 1) * 100;
      this.armorSegEls[i].style.width = `${segPct.toFixed(1)}%`;
    }
    this.vitalsBlockEl.classList.toggle('armor-empty', armor <= 0.5);

    // Health bar & trail widths
    this.healthFillEl.style.width = `${((hp / maxHp) * 100).toFixed(1)}%`;
    this.healthTrailEl.style.width = `${((this.delayedHealth / maxHp) * 100).toFixed(1)}%`;

    const isLowHp = hp > 0 && hp <= 35;
    this.vitalsBlockEl.classList.toggle('is-low-hp', isLowHp);
    this.lowHealthVignetteEl.classList.toggle('is-critical', isLowHp);
    if (!isLowHp) {
      this.lowHealthVignetteEl.style.opacity = hp <= 55 && hp > 0 ? ((55 - hp) / 55).toFixed(2) : '0';
    }

    const hpInt = Math.ceil(hp);
    if (hpInt !== this.lastHpInt) {
      this.lastHpInt = hpInt;
      this.hpNumEl.textContent = String(hpInt);
    }

    const armorInt = Math.ceil(armor);
    if (armorInt !== this.lastArmorInt) {
      this.lastArmorInt = armorInt;
      this.armorNumEl.textContent = String(armorInt);
    }

    let stanceLabel: string;
    let isTactical = false;
    if (snapshot.stance === 'slide') {
      stanceLabel = 'SLIDE';
      isTactical = true;
    } else if (snapshot.tacSprinting) {
      stanceLabel = 'TAC-SPRINT';
      isTactical = true;
    } else if (snapshot.stance === 'crouch') {
      stanceLabel = 'CROUCH';
    } else if (snapshot.stance === 'air') {
      stanceLabel = 'AIR';
    } else if (snapshot.sprinting) {
      stanceLabel = 'SPRINT';
    } else {
      stanceLabel = 'STAND';
    }

    if (stanceLabel !== this.lastStanceLabel) {
      this.lastStanceLabel = stanceLabel;
      this.stanceTextEl.textContent = stanceLabel;
      this.stanceBadgeEl.classList.toggle('is-tactical', isTactical);
    }
  }

  // =========================================================================
  // 4. Bottom-Right Weapon & Munitions Cluster
  // =========================================================================
  private updateWeapon(snapshot: PlayerHudSnapshot): void {
    const { weapon, weaponSpec } = snapshot;
    const activeId = weapon.activeId;
    const mag = weapon.mag[activeId];
    const reserve = weapon.reserve[activeId];

    if (activeId !== this.lastWeaponId) {
      this.lastWeaponId = activeId;
      this.svgM4a1El.toggleAttribute('hidden', activeId !== 'm4a1');
      this.svgM19El.toggleAttribute('hidden', activeId !== 'm19');
      this.weaponShortEl.textContent = activeId === 'm4a1' ? 'M4A1' : 'M19';
    }

    if (mag !== this.lastMag) {
      this.lastMag = mag;
      this.ammoMagEl.textContent = String(mag);
    }

    if (reserve !== this.lastReserve) {
      this.lastReserve = reserve;
      this.ammoReserveEl.textContent = String(reserve);
    }

    if (weaponSpec.name !== this.lastWeaponName) {
      this.lastWeaponName = weaponSpec.name;
      this.weaponNameEl.textContent = weaponSpec.name;
    }

    if (weaponSpec.fireMode !== this.lastFireMode) {
      this.lastFireMode = weaponSpec.fireMode;
      this.fireModeEl.textContent = weaponSpec.fireMode;
    }

    if (weapon.grenades !== this.lastGrenades) {
      this.lastGrenades = weapon.grenades;
      this.grenadeCountEl.textContent = String(weapon.grenades);
      this.grenadeSlotEl.classList.toggle('is-empty', weapon.grenades <= 0);
    }

    const lowThreshold = Math.ceil(weaponSpec.magSize * 0.25);
    const isEmpty = mag <= 0;
    const isLow = !isEmpty && (snapshot.lowAmmoWarning || mag <= lowThreshold);
    this.ammoMagEl.classList.toggle('is-empty', isEmpty);
    this.ammoMagEl.classList.toggle('is-low', isLow);

    // Low ammo / reload badge
    const showReloadHint = !weapon.reloading && (isEmpty || (isLow && snapshot.canReload));
    this.reloadHintEl.hidden = !showReloadHint;
    if (showReloadHint) {
      this.reloadHintEl.classList.toggle('is-empty', isEmpty);
      this.reloadHintTextEl.textContent = isEmpty && reserve <= 0 ? 'NO AMMO' : 'RELOAD';
    }

    // Center reload progress bar
    this.reloadBarEl.hidden = !weapon.reloading;
    if (weapon.reloading) {
      const pct = clamp(weapon.reloadProgress, 0, 1) * 100;
      this.reloadFillEl.style.width = `${pct.toFixed(1)}%`;
    }

    // Interact prompt
    if (snapshot.interactPrompt !== this.lastInteract) {
      this.lastInteract = snapshot.interactPrompt;
      if (snapshot.interactPrompt) {
        this.interactPromptEl.textContent = snapshot.interactPrompt;
        this.interactPromptEl.hidden = false;
      } else {
        this.interactPromptEl.hidden = true;
      }
    }
  }

  // =========================================================================
  // 5. Center Crosshair, Hitmarker, Damage Arcs, 3D Waypoint, Feeds
  // =========================================================================
  private updateCrosshair(snapshot: PlayerHudSnapshot, dt: number): void {
    const { weapon } = snapshot;

    // Fade cleanly to 0 on ADS so 3D holographic sight takes over unobstructed
    let alpha: number;
    if (weapon.adsAlpha > 0.45) {
      alpha = 0;
    } else {
      alpha = clamp(1 - (weapon.adsAlpha - 0.14) / 0.31, 0, 1);
    }

    if (weapon.reloading || weapon.inspectAlpha > 0.12) {
      alpha *= 0.2;
    } else if (weapon.tacSprintAlpha > 0.45) {
      alpha *= 0.35;
    }

    const targetGap = clamp(
      5.5 +
        weapon.spreadRad * 620 +
        snapshot.speed * 0.65 +
        (snapshot.stance === 'air' ? 7 : 0) +
        weapon.tacSprintAlpha * 9,
      6,
      46,
    );

    const smooth = 1 - Math.exp(-18 * dt);
    this.smoothedCrosshairGap += (targetGap - this.smoothedCrosshairGap) * smooth;

    this.crosshairEl.style.opacity = alpha.toFixed(3);
    this.crosshairEl.style.setProperty('--xhair-gap', `${this.smoothedCrosshairGap.toFixed(1)}px`);
    this.crosshairDotEl.style.opacity =
      weapon.tacSprintAlpha > 0.3 || this.smoothedCrosshairGap > 28 ? '0' : '0.9';
  }

  private updateHitmarker(dt: number): void {
    if (this.hitmarkerTimer <= 0) return;

    this.hitmarkerTimer = Math.max(0, this.hitmarkerTimer - dt);
    if (this.hitmarkerTimer <= 0) {
      this.hitmarkerEl.classList.remove('is-active');
      this.hitmarkerEl.style.opacity = '0';
      return;
    }

    const progress = 1 - this.hitmarkerTimer / Math.max(0.01, this.hitmarkerDuration);
    const scale =
      progress < 0.24
        ? 1.24 - (progress / 0.24) * 0.24
        : 1.0 - ((progress - 0.24) / 0.76) * 0.06;
    const opacity = progress < 0.58 ? 1 : clamp(1 - (progress - 0.58) / 0.42, 0, 1);

    this.hitmarkerEl.style.opacity = opacity.toFixed(3);
    this.hitmarkerEl.style.transform = `translate(-50%, -50%) scale(${scale.toFixed(3)})`;
  }

  private updateDamageArcs(snapshot: PlayerHudSnapshot, dt: number): void {
    if (this.damageVignetteAlpha > 0) {
      this.damageVignetteAlpha *= Math.exp(-3.8 * dt);
      if (this.damageVignetteAlpha < 0.01) this.damageVignetteAlpha = 0;
      this.damageVignetteEl.style.opacity = this.damageVignetteAlpha.toFixed(3);
    }

    for (let i = 0; i < this.damageArcs.length; i++) {
      const arc = this.damageArcs[i];
      if (!arc.active) continue;

      arc.ttl -= dt;
      if (arc.ttl <= 0) {
        arc.active = false;
        arc.ttl = 0;
        arc.el.style.opacity = '0';
        continue;
      }

      const relDeg = this.computeRelativeBearingDeg(
        arc.attackerPos.x - snapshot.position.x,
        arc.attackerPos.z - snapshot.position.z,
        snapshot.yawRad,
      );
      const opacity = Math.pow(clamp(arc.ttl / arc.maxTtl, 0, 1), 0.75);
      arc.el.style.transform = `rotate(${relDeg.toFixed(1)}deg)`;
      arc.el.style.opacity = opacity.toFixed(3);
    }
  }

  private updateWaypoint(snapshot: PlayerHudSnapshot, camera: THREE.PerspectiveCamera): void {
    const obj = snapshot.objectiveWorldPos;
    this.tmpProj.set(obj.x, obj.y, obj.z);

    const dx = obj.x - snapshot.position.x;
    const dy = obj.y - snapshot.position.y;
    const dz = obj.z - snapshot.position.z;
    const distMeters = Math.max(0, Math.round(Math.hypot(dx, dy, dz)));
    const distStr = `${distMeters}m`;
    if (distStr !== this.lastWaypointDist) {
      this.lastWaypointDist = distStr;
      this.waypointDistEl.textContent = distStr;
    }

    // Check whether objective lies behind camera in camera space (forward is -Z)
    this.tmpCamSpace.copy(this.tmpProj).applyMatrix4(camera.matrixWorldInverse);
    const isBehind = this.tmpCamSpace.z >= -0.05;

    this.tmpProj.project(camera);
    let ndcX = this.tmpProj.x;
    let ndcY = this.tmpProj.y;

    if (isBehind) {
      ndcX = -ndcX;
      ndcY = -ndcY;
      // Push to viewport edge along direction so behind-camera target stays cleanly edge-pinned
      const len = Math.hypot(ndcX, ndcY);
      if (len < 0.001) {
        ndcX = 0;
        ndcY = -1.2;
      } else {
        ndcX = (ndcX / len) * 1.25;
        ndcY = (ndcY / len) * 1.25;
      }
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rawX = (ndcX * 0.5 + 0.5) * vw;
    const rawY = (-ndcY * 0.5 + 0.5) * vh;

    const compact = vw <= 767;
    const marginX = compact ? 30 : 54;
    const marginTop = compact ? 104 : 88;
    const marginBottom = compact ? 148 : 112;

    const clampedX = clamp(rawX, marginX, vw - marginX);
    const clampedY = clamp(rawY, marginTop, vh - marginBottom);
    const isOffscreen =
      isBehind || Math.abs(clampedX - rawX) > 1 || Math.abs(clampedY - rawY) > 1;

    this.waypointEl.hidden = false;
    this.waypointEl.style.transform = `translate3d(${clampedX.toFixed(1)}px, ${clampedY.toFixed(1)}px, 0) translate(-50%, -50%)`;
    this.waypointEl.classList.toggle('is-offscreen', isOffscreen);

    if (isOffscreen) {
      const angRad = Math.atan2(rawY - vh * 0.5, rawX - vw * 0.5);
      const angDeg = (angRad * 180) / Math.PI + 90;
      this.waypointArrowEl.style.transform = `rotate(${angDeg.toFixed(1)}deg)`;
    }

    // Smoothly dim objective waypoint whenever it sits near screen center so crosshair & ADS optic stay pure
    const distFromCenter = Math.hypot(clampedX - vw * 0.5, clampedY - vh * 0.5);
    const centerMinOpacity = snapshot.weapon.adsAlpha > 0.35 ? 0.18 : 0.25;
    let waypointOpacity: number;
    if (distFromCenter <= 85) {
      waypointOpacity = centerMinOpacity;
    } else if (distFromCenter < 145) {
      const t = (distFromCenter - 85) / 60;
      const smooth = t * t * (3 - 2 * t);
      waypointOpacity = centerMinOpacity + smooth * (0.94 - centerMinOpacity);
    } else {
      waypointOpacity = 0.94;
    }
    this.waypointEl.style.opacity = waypointOpacity.toFixed(2);
  }

  private updateTouchControls(snapshot: PlayerHudSnapshot): void {
    const { weapon, weaponSpec } = snapshot;

    if (this.touchAdsBtnEl) {
      const adsActive = weapon.adsAlpha > 0.35;
      this.touchAdsBtnEl.classList.toggle('is-active', adsActive);
      this.touchAdsBtnEl.setAttribute('aria-pressed', adsActive ? 'true' : 'false');
    }

    if (this.touchCrouchBtnEl) {
      const crouchActive = snapshot.stance === 'crouch' || snapshot.stance === 'slide';
      this.touchCrouchBtnEl.classList.toggle('is-active', crouchActive);
      this.touchCrouchBtnEl.setAttribute('aria-pressed', crouchActive ? 'true' : 'false');
    }

    if (this.touchFragBtnEl) {
      this.touchFragBtnEl.classList.toggle('is-empty', weapon.grenades <= 0);
    }
    if (this.touchFragCountEl) {
      const fragStr = String(weapon.grenades);
      if (this.touchFragCountEl.textContent !== fragStr) {
        this.touchFragCountEl.textContent = fragStr;
      }
    }

    if (this.touchReloadBtnEl) {
      const mag = weapon.mag[weapon.activeId];
      const lowThreshold = Math.ceil(weaponSpec.magSize * 0.25);
      const isEmpty = mag <= 0;
      const isLow = !isEmpty && (snapshot.lowAmmoWarning || mag <= lowThreshold);
      this.touchReloadBtnEl.classList.toggle('is-empty', isEmpty);
      this.touchReloadBtnEl.classList.toggle('is-low', isLow);
      this.touchReloadBtnEl.classList.toggle('is-reloading', weapon.reloading);
    }

    if (this.touchSwapTagEl) {
      const tag = weapon.activeId === 'm4a1' ? 'M4' : 'M19';
      if (this.touchSwapTagEl.textContent !== tag) {
        this.touchSwapTagEl.textContent = tag;
      }
    }
  }

  private updateKillFeed(dt: number): void {
    for (let i = this.killFeedItems.length - 1; i >= 0; i--) {
      const item = this.killFeedItems[i];
      item.age += dt;
      if (item.age >= item.lifetime) {
        item.el.remove();
        this.killFeedItems.splice(i, 1);
        continue;
      }

      if (item.age > item.lifetime - 0.45) {
        const fade = clamp((item.lifetime - item.age) / 0.45, 0, 1);
        item.el.style.opacity = fade.toFixed(2);
        item.el.style.transform = 'translateX(0)';
      } else {
        item.el.style.opacity = '1';
        item.el.style.transform = 'translateX(0)';
      }
    }
  }

  private updateScoreFeed(dt: number): void {
    for (let i = this.scorePopupItems.length - 1; i >= 0; i--) {
      const item = this.scorePopupItems[i];
      item.age += dt;
      if (item.age >= item.lifetime) {
        item.el.remove();
        this.scorePopupItems.splice(i, 1);
        continue;
      }

      const driftY = -(item.age / item.lifetime) * 12;
      if (item.age < 0.14) {
        const p = item.age / 0.14;
        const scale = 1.04 - p * 0.04;
        item.el.style.opacity = '1';
        item.el.style.transform = `translate(0px, ${driftY.toFixed(1)}px) scale(${scale.toFixed(3)})`;
      } else if (item.age > item.lifetime - 0.42) {
        const fade = clamp((item.lifetime - item.age) / 0.42, 0, 1);
        item.el.style.opacity = fade.toFixed(2);
        item.el.style.transform = `translate(0px, ${driftY.toFixed(1)}px) scale(1)`;
      } else {
        item.el.style.opacity = '1';
        item.el.style.transform = `translate(0px, ${driftY.toFixed(1)}px) scale(1)`;
      }
    }
  }

  private updatePhaseBanner(dt: number): void {
    if (this.phaseBannerTimer <= 0) return;

    this.phaseBannerTimer = Math.max(0, this.phaseBannerTimer - dt);
    if (this.phaseBannerTimer <= 0) {
      this.phaseBannerEl.hidden = true;
      return;
    }

    const elapsed = PHASE_BANNER_DURATION_S - this.phaseBannerTimer;
    let opacity = 1;
    let offsetY = 0;

    if (elapsed < 0.28) {
      const p = elapsed / 0.28;
      opacity = p;
      offsetY = (1 - p) * -10;
    } else if (this.phaseBannerTimer < 0.55) {
      const p = this.phaseBannerTimer / 0.55;
      opacity = p;
      offsetY = (1 - p) * -6;
    }

    this.phaseBannerEl.style.opacity = opacity.toFixed(3);
    this.phaseBannerEl.style.transform = `translate(-50%, ${offsetY.toFixed(1)}px)`;
  }

  // =========================================================================
  // 7. After-Action Report Population
  // =========================================================================
  private populateAfterAction(snapshot: PlayerHudSnapshot): void {
    const isVictory = snapshot.mode === 'victory';
    this.aarOverlayEl.classList.toggle('aar-victory', isVictory);
    this.aarOverlayEl.classList.toggle('aar-kia', !isVictory);

    if (snapshot.duel?.active) {
      this.aarOutcomeEl.textContent = isVictory ? 'DUEL VICTORY' : 'DUEL DEFEAT';
      this.aarSubEl.textContent = snapshot.duel.forfeitWin
        ? `RIVAL FORFEITED // FINAL SCORE ${snapshot.duel.localScore} — ${snapshot.duel.rivalScore}`
        : `FINAL SCORE ${snapshot.duel.localScore} — ${snapshot.duel.rivalScore} // FIRST TO ${snapshot.duel.maxWins}`;
    } else {
      this.aarOutcomeEl.textContent = isVictory ? 'MISSION ACCOMPLISHED' : 'KILLED IN ACTION';
      this.aarSubEl.textContent = isVictory
        ? 'EXTRACTION CONFIRMED // ALL HOSTILES NEUTRALIZED'
        : 'OPERATOR DOWN // EXTRACTION ABORTED';
    }

    this.syncPauseAndAarButtons();

    const accuracy =
      snapshot.shotsFired > 0
        ? Math.min(100, Math.round((snapshot.shotsHit / snapshot.shotsFired) * 100))
        : 0;

    this.aarKillsEl.textContent = String(snapshot.kills);
    this.aarHeadshotsEl.textContent = String(snapshot.headshots);
    this.aarAccuracyEl.textContent = `${accuracy}%`;
    this.aarTimeEl.textContent = formatClock(snapshot.elapsed);
    this.aarScoreEl.textContent = snapshot.score.toLocaleString('en-US');
    this.aarRankEl.textContent = this.computeRankGrade(isVictory, snapshot, accuracy);
  }

  private computeRankGrade(
    isVictory: boolean,
    snapshot: PlayerHudSnapshot,
    accuracy: number,
  ): 'S' | 'A' | 'B' | 'C' {
    if (isVictory) {
      if (snapshot.score >= 2200 || (snapshot.kills >= 12 && accuracy >= 35 && snapshot.headshots >= 4)) {
        return 'S';
      }
      if (snapshot.score >= 1350 || (snapshot.kills >= 8 && accuracy >= 24)) {
        return 'A';
      }
      return 'B';
    }
    return snapshot.kills >= 10 && accuracy >= 28 ? 'B' : 'C';
  }

  private computeRelativeBearingDeg(dx: number, dz: number, playerYaw: number): number {
    const attackerBearing = bearingDegFromDelta(dx, dz);
    const playerHeading = normalizeDeg((-playerYaw * 180) / Math.PI);
    return wrap180(attackerBearing - playerHeading);
  }
}
