import type { Entity } from '../sim/ecs';
import type { Game, WorkStatus } from '../sim/game';
import type { SceneRenderer } from '../render/renderer';
import {
  BUILDABLE_BUILDINGS,
  BUILDING_CATEGORY_LABEL,
  BUILDING_DEFS,
  UNIT_DEFS,
  requiredBuilderTier,
  type BuildingCategory,
  type BuildingDef,
  type Cost,
  type UnitDef,
} from '../sim/defs';
import { FOOTPRINTS } from '../sim/footprints';
import { groupBuildingsByTier } from './buildGroups';
import { groupConsecutiveQueue } from './queueGroups';
import { domainLabel } from './labels';
import { iconSVG } from './icons';
import { Minimap } from './minimap';
import { escapeAttr, escapeText } from './html';
import { initManual, manualShell } from './manualView';
import { onPreferenceClick, settingsMarkup, syncPreferenceControls } from './preferences';
import type { Command, SimEvent } from '../sim/types';

export type InteractionMode =
  | 'none'
  | 'attackMove'
  | 'patrol'
  | 'repair'
  | 'assist'
  | 'load'
  | 'unload'
  | 'build'
  | 'rally';

export interface HUDHost {
  game: Game | null;
  renderer: SceneRenderer | null;
  selection: Set<Entity>;
  mode: InteractionMode;
  placementDefId: string | null;
  backendLabel: string;
  netLabel: string;
  isPaused: boolean;
  /** False for lockstep matches, where one client must not freeze the sim. */
  canPauseSimulation(): boolean;
  selectGroup(ids: Entity[], additive: boolean): void;
  recallControlGroup(index: number, additive: boolean): void;
  controlGroupCounts(): number[];
  chatAvailable(): boolean;
  sendChat(text: string): boolean;
  selectIdleWork(kind: 'builders' | 'factories'): number;
  alert(x: number, z: number, color?: string): void;
  focusEntity(e: Entity): void;
  focusWorld(x: number, z: number): void;
  focusHomeBase(): void;
  fitTheater(): void;
  minimapOrder(x: number, z: number): void;
  issue(cmd: Command): void;
  startPlacement(defId: string): void;
  startMode(mode: Exclude<InteractionMode, 'none' | 'build'>): void;
  cancelMode(): void;
  togglePause(): void;
  quitToMenu(): void;
  restartMatch(): void;
  canRematch(): boolean;
}


interface FeedEntry {
  time: number;
  text: string;
  tone: 'info' | 'warn' | 'danger' | 'good';
}

interface GroupInfo {
  /** Stable `kind:defId` key; survives entity churn between DOM and click. */
  key: string;
  kind: 'unit' | 'building';
  name: string;
  icon: string;
  ids: Entity[];
  hp: number;
  maxHp: number;
}

type BuildCategoryTab = BuildingCategory | 'all';

const CATEGORY_ORDER: BuildingCategory[] = [
  'economy',
  'production',
  'defence',
  'intel',
  'utility',
];

const INTEGER_FMT = new Intl.NumberFormat('en-US');

function fmt(value: number): string {
  const n = Math.round(value);
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : INTEGER_FMT.format(n);
}

function rate(value: number, plus: boolean): string {
  const v = Math.abs(value);
  const s = v >= 100 ? Math.round(v).toString() : v.toFixed(1);
  return `${plus ? '+' : '-'}${s}`;
}

function costHtml(cost: Cost): string {
  return `<span class="cost mass"><span class="cost-ico">${iconSVG('mass', 10)}</span>${fmt(cost.mass)}</span><span class="cost energy"><span class="cost-ico">${iconSVG('energy', 10)}</span>${fmt(cost.energy)}</span>`;
}

function drawReadout(mass: number, energy: number): string {
  return `<span class="draw-res mass"><span class="draw-ico">${iconSVG('mass', 9)}</span>${mass.toFixed(1)}/S</span><span class="draw-sep">·</span><span class="draw-res energy"><span class="draw-ico">${iconSVG('energy', 9)}</span>${energy.toFixed(0)}/S</span>`;
}

function clock(time: number): string {
  const total = Math.max(0, Math.floor(time));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}


const MODE_HINTS: Record<InteractionMode, string> = {
  none: '대기',
  attackMove: '공격 이동 · 목표 클릭',
  patrol: '순찰 · 경유지 클릭',
  repair: '수리 · 아군 클릭',
  assist: '지원 · 시설 클릭',
  load: '탑승 · 아군 지상 유닛 클릭',
  unload: '하차 · 착륙 헥스 클릭',
  build: '배치 모드',
  rally: '집결 · 목적지 클릭',
};

const MODE_DETAILS: Record<
  Exclude<InteractionMode, 'none' | 'build'>,
  { label: string; detail: string; icon: string }
> = {
  attackMove: {
    label: '공격 이동',
    detail: '목적지를 고르세요. 부대가 전진하며 마주친 적과 교전합니다.',
    icon: 'attack',
  },
  patrol: {
    label: '순찰',
    detail: '경유지를 고르세요. 부대가 현재 위치와 목표 사이를 순찰합니다.',
    icon: 'patrol',
  },
  repair: {
    label: '수리',
    detail: '손상된 아군 자산을 고르세요. 건설 유닛이 다가가 내구도를 복구합니다.',
    icon: 'repair',
  },
  assist: {
    label: '지원',
    detail: '건설 현장이나 생산 시설을 고르면 건설력을 보탭니다.',
    icon: 'assist',
  },
  load: {
    label: '탑승',
    detail: '선택한 공중 수송기에 태울 아군 지상 유닛을 고르세요.',
    icon: 'load',
  },
  unload: {
    label: '하차',
    detail: '착륙 헥스를 고르세요. 실린 유닛이 모두 근처 빈 칸에 내립니다.',
    icon: 'unload',
  },
  rally: {
    label: '집결지 설정',
    detail: '선택한 생산 시설의 집결 목적지를 고르세요.',
    icon: 'rally',
  },
};

const TEMPLATE = `
<div class="hud" id="hud-root">
  <div class="topbar panel">
    <div class="brand">
      <div class="brand-sigil">${iconSVG('commander', 34)}</div>
      <div class="brand-text"><span class="brand-main">VECTOR<span>HEX</span></span><span class="brand-sub">야전 지휘 시트 · REV 04.2</span></div>
    </div>
    <div class="resources">
      <div class="res-block mass" id="res-mass" data-tip-resource="mass">
        <div class="res-icon">${iconSVG('mass', 26)}</div>
        <div class="res-body">
          <div class="res-line"><span class="res-value" id="mass-value">0</span><span class="res-cap" id="mass-cap">/2500</span></div>
          <div class="res-tags"><span class="res-label">질량</span><span class="res-rate" id="mass-rate">+0.0</span></div>
          <div class="res-bar"><i id="mass-fill"></i></div>
        </div>
      </div>
      <div class="res-block energy" id="res-energy" data-tip-resource="energy">
        <div class="res-icon">${iconSVG('energy', 26)}</div>
        <div class="res-body">
          <div class="res-line"><span class="res-value" id="energy-value">0</span><span class="res-cap" id="energy-cap">/2500</span></div>
          <div class="res-tags"><span class="res-label">에너지</span><span class="res-rate" id="energy-rate">+0.0</span></div>
          <div class="res-bar"><i id="energy-fill"></i></div>
        </div>
      </div>
      <div class="net-readout">
        <span class="net-label">순 질량</span><span id="mass-net" class="net-value">+0.0</span>
        <span class="net-label">순 전력</span><span id="energy-net" class="net-value">+0.0</span>
      </div>
    </div>
    <div class="top-meta">
      <div class="clock"><span class="clock-label">T+</span><span id="clock">00:00</span></div>
      <div class="badges"><span class="badge renderer" id="render-badge">렌더</span><span class="badge net" id="net-badge">로컬</span></div>
      <button class="icon-btn" id="settings-btn" title="인터페이스 설정" aria-label="인터페이스 설정">${iconSVG('settings', 18)}</button>
      <button class="icon-btn" id="help-btn" title="야전 교범 (F1)" aria-label="야전 교범 열기">?</button>
      <button class="icon-btn" id="pause-btn" title="일시정지 (Esc)" aria-label="시뮬레이션 일시정지">${iconSVG('pause', 18)}</button>
    </div>
  </div>

  <div class="mode-banner hidden" id="mode-banner" role="status" aria-live="polite"></div>

  <div class="left-column">
    <div class="panel context-panel" id="context-panel">
      <div class="panel-head"><span class="panel-code">구역 03</span><span id="ctx-title">지휘</span><span id="ctx-sub" class="dim"></span><span class="panel-scale">1:240</span></div>
      <div class="context-content" id="context-content"></div>
      <div class="panel-foot">시트 03 · 축척 1:240 · REV 04.2</div>
    </div>
  </div>

  <div class="right-column">
    <div class="panel minimap-panel">
      <div class="panel-head"><span>구역 지도</span><span class="dim" id="map-meta">192 × 192</span></div>
      <div class="minimap-wrap"><canvas id="minimap" role="application" tabindex="0" aria-label="전술 미니맵. 방향키로 카메라를 이동하고, Home은 시작 지점으로, 왼쪽 클릭은 카메라 이동, 오른쪽 클릭은 명령을 내립니다."></canvas></div>
      <div class="mini-foot">
        <span class="mini-help">좌클릭 시점 · 우클릭 명령 · 방향키 이동</span>
        <div class="mini-actions" role="group" aria-label="카메라 단축키">
          <button class="mini-action" data-mini-camera="home" title="본진으로 이동 (Home)">본진</button>
          <button class="mini-action" data-mini-camera="fit" title="전장 전체 보기">전체</button>
        </div>
      </div>
    </div>
    <div class="panel players-panel" id="operators-panel">
      <button class="panel-head collapse-head" data-action="toggle-operators" aria-controls="players" aria-expanded="true"><span>지휘관</span><span class="dim" id="operators-toggle">−</span></button>
      <div class="players" id="players"></div>
      <button class="players-action" data-action="scoreboard">전력 현황 <span>점수</span></button>
    </div>
    <div class="panel feed-panel">
      <div class="panel-head"><span>신호 로그</span><span class="dim" id="feed-status">실시간</span></div>
      <div class="feed" id="feed" role="log" aria-live="polite" aria-relevant="additions" aria-label="전장 이벤트 피드"></div>
      <form class="chat-bar hidden" id="chat-form" aria-label="릴레이 채팅">
        <label class="sr-only" for="chat-input">릴레이 메시지</label>
        <input id="chat-input" maxlength="180" placeholder="릴레이 메시지" autocomplete="off" spellcheck="false">
        <button type="submit" aria-label="릴레이 메시지 보내기">↑</button>
      </form>
    </div>
  </div>

  <div class="group-ribbon hidden" id="group-ribbon" role="group" aria-label="부대 지정">
    ${Array.from(
      { length: 9 },
      (_, index) =>
        `<button class="group-slot" data-group="${index}" aria-label="부대 ${index + 1} 호출"><span class="group-key">${index + 1}</span><span class="group-count"></span></button>`,
    ).join('')}
  </div>

  <div class="bottom-dock">
    <div class="panel order-panel">
      <div class="panel-head"><span>명령 패널</span><span class="dim" id="mode-hint">대기</span></div>
      <div class="orders" id="orders"></div>
    </div>
    <div class="panel selection-panel">
      <div class="panel-head"><span class="panel-title"><span id="sel-title">선택 없음</span></span><span class="dim" id="sel-meta"></span></div>
      <div class="selection-body">
        <div class="cards" id="cards"><div class="empty-slot"><span class="empty-mark">◎</span><b>선택된 부대 없음</b><small>좌클릭 선택 · 드래그 상자 · CTRL+1-9 부대 지정</small></div></div>
        <div class="selection-summary hidden" id="selection-summary"></div>
      </div>
    </div>
  </div>

  <div id="hud-live" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
  <div id="toasts" class="toasts" role="status" aria-live="polite"></div>
  <div id="tooltip" class="hud-tooltip hidden" role="tooltip"></div>
  <div id="placement" class="placement-info hidden" role="status" aria-live="polite"></div>
  <div id="fps" class="fps hidden"></div>
</div>
`;

export class HUD {
  private host: HUDHost;
  private root: HTMLElement;
  private modalRoot: HTMLElement;
  private minimap: Minimap;
  private unsub: (() => void) | null = null;
  private game: Game | null = null;
  private buildCategory: BuildCategoryTab = 'all';
  private productionTab: 'catalog' | 'queue' = 'catalog';
  private contextMode: 'overview' | 'build' | 'production' | 'building' | 'selection' = 'overview';
  private lastContextSignature = '';
  private lastPlayerSignature = '';
  private hoverTooltipBaseKey = '';
  private resourceEls: {
    note: HTMLElement | null;
    value: HTMLElement | null;
    cap: HTMLElement | null;
    pct: HTMLElement | null;
    bar: HTMLElement | null;
    income: HTMLElement | null;
    drain: HTMLElement | null;
    net: HTMLElement | null;
  } | null = null;
  private tooltipHeight = 0;
  private tooltipWidth = 0;
  private entityTooltipWidth = 0;
  private entityTooltipHeight = 0;
  private entityTooltipNeedsMeasure = true;
  private hoverAnchor: HTMLElement | null = null;
  private hoverAnchorRect: DOMRect | null = null;
  private hoverRailRight = 0;
  private hoverInTopbar = false;
  private entityTooltipKey = '';
  private hoveredTooltipEntity: Entity = 0;
  private hoveredTooltipX = 0;
  private hoveredTooltipY = 0;
  private entityTooltipHpBar: HTMLElement | null = null;
  private entityTooltipHpText: HTMLElement | null = null;
  private entityTooltipShield: HTMLElement | null = null;
  private entityTooltipBuild: HTMLElement | null = null;
  private placementSignature = '';
  private refs: Record<string, HTMLElement> = {};
  private readonly textCache = new Map<string, string>();
  private readonly barValues = new WeakMap<HTMLElement, number>();
  private queueBars: Array<{
    bar: HTMLElement;
    pct: HTMLElement | null;
    building: number;
    index: number;
  }> = [];
  private queueEtas: Array<{ el: HTMLElement; building: Entity }> = [];
  private cardBars: HTMLElement[] = [];
  private liveGroups: GroupInfo[] = [];
  private groupsCache: GroupInfo[] | null = null;
  private lastGroupsStateSignature = '';
  private lastGroupsStructureSignature = '';
  private readonly workStatusCache = new Map<Entity, WorkStatus>();
  private liveWorkEls: Array<{
    el: HTMLElement;
    kind: 'buildPower' | 'draw';
    entities: Entity[];
  }> = [];
  private readonly contextSel: Entity[] = [];
  private readonly contextBuilders: Entity[] = [];
  private readonly contextBuildings: Entity[] = [];
  private readonly contextFactories: Entity[] = [];
  private readonly contextUnits: Entity[] = [];
  private liveBar: HTMLElement | null = null;
  private liveHpText: HTMLElement | null = null;
  private liveHpId = 0;
  private liveHpTextId = 0;
  private liveConstructId = 0;
  private selectionIntegrity: HTMLElement | null = null;
  private selectionIntegrityPct: HTMLElement | null = null;
  private formationIntegrity: HTMLElement | null = null;
  private formationIntegrityText: HTMLElement | null = null;
  private liveConstructBar: HTMLElement | null = null;
  private liveConstructPct: HTMLElement | null = null;
  private liveOverview: Array<{ el: HTMLElement; key: string }> = [];
  private playerArmyEls: HTMLElement[] = [];
  private playerIncomeEls: HTMLElement[] = [];
  private playerArmyText: string[] = [];
  private playerIncomeText: string[] = [];
  private groupCountText: string[] = [];
  private minimapTimer = 0;
  private minimapDirty = true;
  private readonly onResize = (): void => {
    this.hoverAnchor = null;
    this.hoverAnchorRect = null;
    this.minimap.scheduleResize();
  };
  private playerTimer = 0;
  private scoreboardTimer = 0;
  private scoreboardActive = false;
  private groupTimer = 0;
  private controlGroupSignature = '';
  private liveTimer = 0;
  private toastSeq = 0;
  private modalReturnFocus: HTMLElement | null = null;
  private manualLoad = 0;
  private manualCleanup: (() => void) | null = null;
  private resultsShown = false;
  private terminalModal = false;
  private chatComposing = false;
  private modalBackground: Array<{ el: HTMLElement; aria: string | null; inert: boolean }> = [];
  private modalBackgroundHidden = false;
  private pendingScuttle: Entity[] = [];
  private resultTimer = 0;
  private operatorsCollapsed = false;
  private overviewExpanded = false;
  private feedEntries: FeedEntry[] = [];

  constructor(host: HUDHost) {
    this.host = host;
    const mount = document.getElementById('ui-root') ?? document.getElementById('app')!;
    mount.innerHTML = TEMPLATE;
    this.root = document.getElementById('hud-root')!;
    this.modalRoot = document.getElementById('modal-root')!;
    if (!this.modalRoot) throw new Error('modal root missing');
    for (const id of [
      'res-mass',
      'res-energy',
      'mass-value',
      'mass-cap',
      'mass-rate',
      'mass-fill',
      'energy-value',
      'energy-cap',
      'energy-rate',
      'energy-fill',
      'mass-net',
      'energy-net',
      'clock',
      'render-badge',
      'net-badge',
      'ctx-title',
      'ctx-sub',
      'context-content',
      'orders',
      'group-ribbon',
      'feed',
      'feed-status',
      'cards',
      'selection-summary',
      'sel-title',
      'sel-meta',
      'mode-hint',
      'mode-banner',
      'players',
      'operators-panel',
      'operators-toggle',
      'minimap',
      'map-meta',
      'tooltip',
      'placement',
      'hud-live',
      'chat-form',
      'chat-input',
      'toasts',
      'fps',
    ]) {
      const el = document.getElementById(id);
      if (el) this.refs[id] = el;
    }
    this.minimap = new Minimap(document.getElementById('minimap') as HTMLCanvasElement, {
      focusWorld: (x, z) => this.host.focusWorld(x, z),
      orderWorld: (x, z) => this.host.minimapOrder(x, z),
    });
    window.addEventListener('hexrts:preferences', () => this.minimap.scheduleResize());
    this.root.addEventListener(
      'scroll',
      () => {
        this.hoverAnchor = null;
        this.hoverAnchorRect = null;
      },
      true,
    );
    this.bindEvents();
    this.root.classList.add('hidden');
  }

  /** Shared H-key/button path so both honor the visible HUD context. */
  toggleWorkSelected(): void {
    this.handleOrderAction('toggle-work');
  }

  /** Z uses the same production scope as the displayed repeat button. */
  toggleRepeatSelected(): void {
    this.handleOrderAction('repeat');
  }

  setGame(game: Game, renderer: SceneRenderer): void {
    this.unsub?.();
    if (this.resultTimer) {
      window.clearTimeout(this.resultTimer);
      this.resultTimer = 0;
    }
    this.refs['toasts']!.replaceChildren();
    this.showFps(null);
    this.game = game;
    this.resultsShown = false;
    this.terminalModal = false;
    this.chatComposing = false;
    this.pendingScuttle.length = 0;
    this.manualCleanup?.();
    this.manualCleanup = null;
    this.modalRoot.classList.remove('open');
    this.lastContextSignature = '';
    this.lastPlayerSignature = '';
    this.lastGroupsStructureSignature = '\0';
    this.lastGroupsStateSignature = '\0';
    this.textCache.clear();
    this.workStatusCache.clear();
    this.groupsCache = null;
    this.liveWorkEls = [];
    this.queueBars = [];
    this.queueEtas = [];
    this.cardBars = [];
    this.liveBar = null;
    this.liveHpText = null;
    this.liveConstructBar = null;
    this.liveConstructPct = null;
    this.liveOverview = [];
    this.playerArmyEls = [];
    this.playerIncomeEls = [];
    this.playerArmyText = [];
    this.playerIncomeText = [];
    this.groupCountText = [];
    this.overviewExpanded = false;
    this.operatorsCollapsed = false;
    this.refs['operators-panel']?.classList.remove('collapsed');
    this.refs['operators-panel']
      ?.querySelector<HTMLElement>('[data-action="toggle-operators"]')
      ?.setAttribute('aria-expanded', 'true');
    if (this.refs['operators-toggle']) this.refs['operators-toggle'].textContent = '−';
    // Unhide first so the minimap's one initial resize/bake sees final layout.
    this.root.classList.remove('hidden');
    this.minimap.setGame(game, renderer);
    window.removeEventListener('resize', this.onResize);
    window.addEventListener('resize', this.onResize);
    this.refs['map-meta']!.textContent = `${game.map.width} × ${game.map.height}`;
    this.refs['render-badge']!.textContent = this.host.backendLabel;
    this.refs['net-badge']!.textContent = this.host.netLabel;
    this.controlGroupSignature = '';
    this.groupTimer = 0;
    this.refreshControlGroups();
    this.feedEntries = [
      { time: 0, text: '전장 연결 완료', tone: 'good' },
      { time: 0, text: `구역 ${game.map.width} × ${game.map.height} · 지휘관 ${game.players.length}명`, tone: 'info' },
    ];
    this.renderFeed();
    this.unsub = game.onEvent((event) => this.handleEvent(event));
    this.refresh();
    this.tickUI(0);
  }

  hide(): void {
    this.root.classList.add('hidden');
    this.terminalModal = false;
    this.chatComposing = false;
    this.refs['toasts']!.replaceChildren();
    this.showFps(null);
    if (this.resultTimer) {
      window.clearTimeout(this.resultTimer);
      this.resultTimer = 0;
    }
    this.modalRoot.classList.remove('open');
    this.modalRoot.innerHTML = '';
    this.restoreModalBackground();
    this.unsub?.();
    this.unsub = null;
    this.game = null;
    this.workStatusCache.clear();
    this.groupsCache = null;
    this.liveWorkEls = [];
    this.scoreboardActive = false;
    this.manualCleanup?.();
    this.manualCleanup = null;
    window.removeEventListener('resize', this.onResize);
    this.minimap.setGame(null, null);
    this.hideTooltip();
  }

  /** True while any modal (pause, manual, settings, results) owns the screen. */
  hasOpenModal(): boolean {
    return this.modalRoot.classList.contains('open');
  }

  escapePressed(): boolean {
    if (!this.modalRoot.classList.contains('open')) return false;
    if (this.terminalModal || this.resultsShown) return true;
    if (this.host.isPaused) {
      // Escape closes a nested settings/manual/confirm dialog back to the pause
      // view; only the pause modal itself resumes the simulation.
      if (this.modalRoot.querySelector('[data-modal-action="resume"]')) {
        this.host.togglePause();
      } else {
        const returnFocus = this.modalReturnFocus;
        this.closeModal(true);
        if (returnFocus?.isConnected) this.modalReturnFocus = returnFocus;
      }
      return true;
    }
    this.closeModal(false);
    return true;
  }

  /** Confirm an irreversible self-destruct of every selected owned structure. */
  confirmSelfDestruct(): void {
    const game = this.game;
    if (!game || game.gameOver || this.resultsShown || this.terminalModal) return;
    const buildings = this.selectedOwn().filter((e) => !!game.getBuilding(e));
    if (!buildings.length) return;
    this.pendingScuttle = buildings;
    this.pauseForReferenceModal();
    this.showModal(`
      <div class="modal-kicker bad">명령 확인</div>
      <h1 class="modal-title">자폭: ${buildings.length > 1 ? `구조물 ${buildings.length}개` : '구조물'}?</h1>
      <p class="modal-copy">선택한 구조물이 즉시 파괴되며 되돌릴 수 없습니다. 해당 칸은 새 건설을 위해 비워집니다.</p>
      <div class="modal-actions">
        <button class="wide-btn accent" data-modal-action="confirm-cancel">취소 <span>ESC</span></button>
        <button class="wide-btn danger" data-modal-action="confirm-scuttle">자폭: ${buildings.length > 1 ? `전체 ${buildings.length}개` : '구조물'}</button>
      </div>
    `, '', true);
  }

  focusBuildMenu(): void {
    if (!this.game) return;
    this.lastContextSignature = '';
    this.refreshContext();
    this.refs['context-content']!.scrollTop = 0;
  }

  private buildableDefs(builders: Entity[]): BuildingDef[] {
    const game = this.game;
    if (!game) return [];
    return BUILDABLE_BUILDINGS.map((id) => BUILDING_DEFS[id]).filter(
      (def): def is BuildingDef =>
        !!def &&
        (!def.requiredBuilderDomain ||
          builders.some((e) => game.getUnit(e)?.def.domain === def.requiredBuilderDomain)),
    );
  }

  cycleBuildCategory(delta = 1): void {
    if (!this.game) return;
    const defs = this.buildableDefs(this.contextBuilders);
    const categories: BuildCategoryTab[] = [
      'all',
      ...CATEGORY_ORDER.filter((cat) => defs.some((d) => d.category === cat)),
    ];
    const index = categories.indexOf(this.buildCategory);
    const next = (Math.max(0, index) + delta + categories.length) % categories.length;
    this.buildCategory = categories[next]!;
    this.lastContextSignature = '';
    this.refreshContext();
  }

  showFps(text: string | null): void {
    const el = this.refs['fps'];
    if (!el) return;
    if (text === null) {
      el.classList.add('hidden');
    } else {
      el.classList.remove('hidden');
      el.textContent = text;
    }
  }

  private setText(key: string, text: string): void {
    if (this.textCache.get(key) === text) return;
    const el = this.refs[key];
    if (!el) return;
    el.textContent = text;
    this.textCache.set(key, text);
  }

  private setBar(el: HTMLElement | null, fraction: number): void {
    if (!el) return;
    const value = Math.max(0, Math.min(1, fraction));
    if (this.barValues.get(el) === value) return;
    this.barValues.set(el, value);
    el.style.transform = `scaleX(${value})`;
  }

  refreshNet(): void {
    this.setText('net-badge', this.host.netLabel);
    this.setText('render-badge', this.host.backendLabel);
    this.refreshPauseButton();
    const available = this.host.chatAvailable();
    const form = this.refs['chat-form'];
    const input = this.refs['chat-input'] as HTMLInputElement | undefined;
    form?.classList.toggle('hidden', !available);
    if (input) {
      input.disabled = !available;
      if (!available) {
        input.value = '';
        if (document.activeElement === input) input.blur();
      }
    }
  }

  private refreshPauseButton(): void {
    const button = document.getElementById('pause-btn');
    if (!button) return;
    const canPause = this.host.canPauseSimulation();
    const paused = canPause && this.host.isPaused;
    const label = !canPause
      ? '세션 메뉴 열기'
      : paused
        ? '시뮬레이션 재개'
        : '시뮬레이션 일시정지';
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', canPause ? String(paused) : 'false');
    button.title = !canPause
      ? '세션 메뉴 (Esc)'
      : paused
        ? '재개 (Esc)'
        : '일시정지 (Esc)';
    button.innerHTML = iconSVG(!canPause ? 'network' : paused ? 'resume' : 'pause', 18);
  }

  pushChat(name: string, text: string): void {
    this.pushFeed(`릴레이 · ${name}: ${text}`, 'info');
  }

  focusChat(): boolean {
    if (this.terminalModal || this.resultsShown || !this.host.chatAvailable()) return false;
    const input = this.refs['chat-input'] as HTMLInputElement | undefined;
    if (!input || input.disabled) return false;
    input.focus({ preventScroll: true });
    return true;
  }

  refresh(): void {
    if (!this.game) return;
    this.workStatusCache.clear();
    this.groupsCache = this.groupInfos();
    this.refreshNet();
    this.refreshContext();
    this.refreshModeHint();
    this.refreshPlayers();
    this.minimapDirty = true;
  }

  update(dt: number): void {
    if (!this.game) return;
    this.tickUI(dt);
  }

  private tickUI(dt: number): void {
    const game = this.game;
    if (!game) return;
    const p = game.getLocalPlayer();
    if (!p) return;
    this.setText('mass-value', fmt(p.mass));
    this.setText('mass-cap', `/${fmt(p.massCap)}`);
    this.setText('energy-value', fmt(p.energy));
    this.setText('energy-cap', `/${fmt(p.energyCap)}`);
    const netMass = p.incomeMass - p.massDrain;
    const netEnergy = p.incomeEnergy - p.energyDrain;
    this.setText('mass-rate', rate(p.incomeMass, true));
    this.setText('energy-rate', rate(p.incomeEnergy, true));
    this.setText('mass-net', rate(netMass, netMass >= 0));
    this.setText('energy-net', rate(netEnergy, netEnergy >= 0));
    const massNet = this.refs['mass-net'];
    if (massNet && massNet.classList.contains('bad') !== (netMass < -0.05)) {
      massNet.className = `net-value ${netMass < -0.05 ? 'bad' : 'good'}`;
    }
    const energyNet = this.refs['energy-net'];
    if (energyNet && energyNet.classList.contains('bad') !== (netEnergy < -0.05)) {
      energyNet.className = `net-value ${netEnergy < -0.05 ? 'bad' : 'good'}`;
    }
    this.setBar(this.refs['mass-fill'] ?? null, p.mass / Math.max(1, p.massCap));
    this.setBar(this.refs['energy-fill'] ?? null, p.energy / Math.max(1, p.energyCap));
    this.refs['res-energy']?.classList.toggle('low', p.lowPower);
    this.refs['res-mass']?.classList.toggle('capped', p.mass >= p.massCap - 0.5);
    this.refs['res-energy']?.classList.toggle('capped', p.energy >= p.energyCap - 0.5);
    this.refs['res-mass']?.classList.toggle('deficit', netMass < -0.05);
    this.refs['res-energy']?.classList.toggle('deficit', netEnergy < -0.05);
    this.setText('clock', clock(game.timeSeconds));
    this.setText('feed-status', this.host.isPaused ? '정지' : '실시간');

    this.minimapTimer += dt;
    if (this.minimapDirty || this.minimapTimer > 0.15) {
      this.minimapTimer = 0;
      this.minimapDirty = false;
      this.minimap.render(this.host.selection);
    }
    this.playerTimer += dt;
    if (this.playerTimer > 0.9) {
      this.playerTimer = 0;
      this.refreshPlayers();
    }
    this.groupTimer += dt;
    if (this.groupTimer > 0.3) {
      this.groupTimer = 0;
      this.refreshControlGroups();
    }
    // Production/construction completion changes queue composition and active
    // flags without emitting a HUD event. updateLivePanels (10 Hz) refreshes
    // the structural signature; a second 4 Hz pass here would only duplicate
    // the roster scans.
    if (this.scoreboardActive) {
      this.scoreboardTimer += dt;
      if (this.scoreboardTimer > 1) {
        this.scoreboardTimer = 0;
        const holder = this.modalRoot.querySelector<HTMLElement>('[data-scoreboard]');
        if (holder) {
          const wrap = holder.querySelector<HTMLElement>('.result-table-wrap');
          const scroller = holder.closest<HTMLElement>('.modal');
          const selection = window.getSelection();
          const selecting =
            !!selection &&
            !selection.isCollapsed &&
            !!selection.anchorNode &&
            holder.contains(selection.anchorNode);
          // A blind rebuild resets the modal's vertical scroll and the table's
          // horizontal scroll. Let the player inspect the roster; updates
          // resume when they return to the origin with no active selection.
          if (
            !selecting &&
            (!scroller || scroller.scrollTop <= 0) &&
            (!wrap || wrap.scrollLeft <= 0)
          ) {
            holder.innerHTML = this.scoreboardMarkup(game);
          }
        }
      }
    }
    // DOM reads/layout for live bars are the HUD's most expensive work; the
    // app's 10 Hz HUD pass keeps frames clear for the renderer.
    this.liveTimer += dt;
    if (this.liveTimer >= 0.08) {
      this.liveTimer = 0;
      this.updateLivePanels();
    }
  }

  private updateLivePanels(): void {
    const game = this.game;
    if (!game) return;
    this.workStatusCache.clear();
    // Update queue progress and HP without rebuilding DOM. Node lists are
    // captured when their owning panel is rendered, not queried every tick.
    for (const entry of this.queueBars) {
      const b = game.getBuilding(entry.building);
      const item = b?.queue[entry.index];
      if (!item) continue;
      this.setBar(entry.bar, item.progress);
      if (entry.pct) {
        const text = `${Math.floor(item.progress * 100)}%`;
        if (entry.pct.textContent !== text) entry.pct.textContent = text;
      }
    }
    for (const entry of this.queueEtas) {
      const text = this.queueEta(game, entry.building);
      if (text && entry.el.textContent !== text) entry.el.textContent = text;
    }
    // Selection composition only changes through App, which calls refresh().
    // Reuse the group list here and refresh only live health totals.
    const groups = this.liveGroups;
    for (const info of groups) {
      let hp = 0;
      let maxHp = 0;
      for (const id of info.ids) {
        const h = game.getHealth(id);
        if (!h) continue;
        hp += h.hp;
        maxHp += h.maxHp;
      }
      info.hp = hp;
      info.maxHp = maxHp;
    }
    let selectionHp = 0;
    let selectionMaxHp = 0;
    for (let i = 0; i < groups.length; i++) {
      const info = groups[i]!;
      selectionHp += info.hp;
      selectionMaxHp += info.maxHp;
      if (i < this.cardBars.length) this.setBar(this.cardBars[i]!, info.hp / Math.max(1, info.maxHp));
    }
    if (this.selectionIntegrity) {
      const ratio = selectionHp / Math.max(1, selectionMaxHp);
      this.setBar(this.selectionIntegrity, ratio);
      if (this.selectionIntegrityPct) {
        const text = `${Math.round(ratio * 100)}%`;
        if (this.selectionIntegrityPct.textContent !== text) {
          this.selectionIntegrityPct.textContent = text;
        }
      }
    }
    if (this.formationIntegrity) {
      this.setBar(this.formationIntegrity, selectionHp / Math.max(1, selectionMaxHp));
      if (this.formationIntegrityText) {
        const text = `${fmt(selectionHp)} / ${fmt(selectionMaxHp)}`;
        if (this.formationIntegrityText.textContent !== text) {
          this.formationIntegrityText.textContent = text;
        }
      }
    }
    if (this.liveBar) {
      const h = game.getHealth(this.liveHpId);
      if (h) this.setBar(this.liveBar, h.hp / Math.max(1, h.maxHp));
    }
    if (this.liveHpText) {
      const h = game.getHealth(this.liveHpTextId);
      if (h) {
        const text = `${fmt(h.hp)} / ${fmt(h.maxHp)}`;
        if (this.liveHpText.textContent !== text) this.liveHpText.textContent = text;
      }
    }
    if (this.liveConstructBar) {
      const b = game.getBuilding(this.liveConstructId);
      if (b) {
        this.setBar(this.liveConstructBar, b.progress);
        const pct = `${Math.floor(b.progress * 100)}%`;
        if (this.liveConstructPct && this.liveConstructPct.textContent !== pct) {
          this.liveConstructPct.textContent = pct;
        }
      }
    }
    if (this.liveOverview.length) {
      const local = game.getLocalPlayer();
      if (local) {
        const idle = this.idleCounts(game, local.id);
        for (const entry of this.liveOverview) {
          let text: string | undefined;
          switch (entry.key) {
            case 'army':
              text = String(game.unitsOf(local.id).length);
              break;
            case 'structures':
              text = String(game.buildingsOf(local.id).length);
              break;
            case 'mass':
              text = `+${local.incomeMass.toFixed(1)}`;
              break;
            case 'power':
              text = `+${local.incomeEnergy.toFixed(0)}`;
              break;
            case 'idleBuilders':
              text = String(idle.builders);
              break;
            case 'idleFactories':
              text = String(idle.factories);
              break;
            default:
              break;
          }
          if (text !== undefined && entry.el.textContent !== text) entry.el.textContent = text;
        }
      }
    }
    // The pointer may be stationary on an entity whose hit points, shields or
    // construction progress are changing. Input only re-picks on camera motion,
    // so patch the already-open tooltip from the live state here.
    if (
      this.hoveredTooltipEntity !== 0 &&
      !(this.hoverAnchor && this.hoverAnchor.isConnected)
    ) {
      this.showEntityTooltip(
        this.hoveredTooltipEntity,
        this.hoveredTooltipX,
        this.hoveredTooltipY,
      );
    }
    // Work rates are live numbers in an otherwise structural panel; refresh
    // them through cached text nodes instead of rebuilding the panel markup.
    for (const entry of this.liveWorkEls) {
      let buildPower = 0;
      let mass = 0;
      let energy = 0;
      for (const e of entry.entities) {
        const status = this.work(e);
        buildPower += status.buildPower;
        mass += status.massPerSecond;
        energy += status.energyPerSecond;
      }
      if (entry.kind === 'draw') {
        const html = drawReadout(mass, energy);
        if (entry.el.innerHTML !== html) entry.el.innerHTML = html;
      } else {
        const text = buildPower.toFixed(1);
        if (entry.el.textContent !== text) entry.el.textContent = text;
      }
    }
    // The context signature is structural only and early-outs when nothing
    // changed; selection changes refresh synchronously in App.
    this.refreshContext();
  }

  private work(e: Entity): WorkStatus {
    const cached = this.workStatusCache.get(e);
    if (cached) return cached;
    const status = this.game?.workStatus(e) ?? {
      buildPower: 0,
      massPerSecond: 0,
      energyPerSecond: 0,
      paused: false,
      working: false,
    };
    this.workStatusCache.set(e, status);
    return status;
  }

  // ── Events / notifications ──────────────────────────────────────────────

  private feedRow(entry: FeedEntry): string {
    return `<div class="feed-row ${entry.tone}"><time>${clock(entry.time)}</time><i class="feed-mark"></i><span>${escapeText(entry.text)}</span></div>`;
  }

  private renderFeed(): void {
    const el = this.refs['feed'];
    if (!el) return;
    if (!this.feedEntries.length) {
      el.innerHTML = '<div class="feed-empty">수신 없음</div>';
      return;
    }
    el.innerHTML = this.feedEntries.map((entry) => this.feedRow(entry)).join('');
    el.scrollTop = el.scrollHeight;
  }

  private pushFeed(text: string, tone: FeedEntry['tone'] = 'info'): void {
    const entry: FeedEntry = { time: this.game?.timeSeconds ?? 0, text, tone };
    this.feedEntries.push(entry);
    if (this.feedEntries.length > 20) this.feedEntries.shift();
    const el = this.refs['feed'];
    if (!el) return;
    el.querySelector('.feed-empty')?.remove();
    el.insertAdjacentHTML('beforeend', this.feedRow(entry));
    while (el.childElementCount > 20) el.firstElementChild?.remove();
    el.scrollTop = el.scrollHeight;
  }

  private handleEvent(event: SimEvent): void {
    const game = this.game;
    if (!game) return;
    const local = game.localPlayer;
    switch (event.type) {
      case 'underAttack':
        if (event.player === local) {
          this.showToast('아군 위치 피격 중', 'var(--flag)', 'alert');
          this.minimap.addPing(event.x, event.z, '#e37383');
          this.minimapDirty = true;
          this.host.alert(event.x, event.z);
          const cell = game.map.worldToCell(event.x, event.z);
          this.pushFeed(
            `아군 위치 피격 중 · 격자 ${game.map.colOf(cell)}:${game.map.rowOf(cell)}`,
            'danger',
          );
        }
        break;
      case 'buildComplete':
        if (event.player === local) {
          const def = BUILDING_DEFS[event.defId];
          this.showToast(`${def?.name ?? event.defId} 가동`, 'var(--ice)', def?.icon);
          this.pushFeed(`${def?.name ?? event.defId} 가동`, 'good');
        }
        break;
      case 'playerDefeated': {
        const p = game.players[event.player];
        this.showToast(`${p?.name ?? '지휘관'} 탈락`, 'var(--flag)', 'alert');
        this.pushFeed(`${p?.name ?? '지휘관'} 탈락`, 'warn');
        break;
      }
      case 'shot':
      case 'impact':
      case 'death':
        break;
      case 'gameOver': {
        // The sim reuses event objects synchronously; copy before deferring.
        const winnerTeam = event.winnerTeam;
        const resultGame = game;
        this.showToast('전장 종료');
        this.pushFeed('전장 종료 · 지휘 주기 완료', 'good');
        if (this.resultTimer) window.clearTimeout(this.resultTimer);
        this.resultTimer = window.setTimeout(() => {
          this.resultTimer = 0;
          if (this.game !== resultGame) return;
          this.showResults(winnerTeam);
        }, 900);
        break;
      }
      default:
        break;
    }
  }

  // ── Context panel ───────────────────────────────────────────────────────

  private selectedOwn(): Entity[] {
    const game = this.game;
    if (!game) return [];
    const local = game.localPlayer;
    const out: Entity[] = [];
    for (const e of this.host.selection) {
      if (!game.isAlive(e)) continue;
      const u = game.getUnit(e);
      if ((u?.player ?? game.getBuilding(e)?.player) !== local) continue;
      if (u?.transport) continue;
      out.push(e);
    }
    return out;
  }

  private refreshContext(): void {
    const game = this.game;
    if (!game) return;
    const sel = this.contextSel;
    const builders = this.contextBuilders;
    const buildings = this.contextBuildings;
    const factories = this.contextFactories;
    const units = this.contextUnits;
    sel.length = 0;
    builders.length = 0;
    buildings.length = 0;
    factories.length = 0;
    units.length = 0;
    const local = game.localPlayer;
    for (const e of this.host.selection) {
      if (!game.isAlive(e)) continue;
      const u = game.getUnit(e);
      const b = u ? undefined : game.getBuilding(e);
      if ((u?.player ?? b?.player) !== local || u?.transport) continue;
      sel.push(e);
      if (u) {
        units.push(e);
        if (u.canBuild) builders.push(e);
      }
      if (b) {
        buildings.push(e);
        if (b.active && !!b.def?.production) factories.push(e);
      }
    }
    let groupsState = '';
    let groupsStructure = '';
    for (const e of this.host.selection) {
      const u = game.getUnit(e);
      const b = u ? undefined : game.getBuilding(e);
      const h = game.getHealth(e);
      const identity = `${e}:${u?.transport ?? 0}:${u?.def.id ?? b?.defId ?? ''}`;
      groupsStructure += `${identity}:${game.isAlive(e) ? 1 : 0};`;
      groupsState += `${identity}:${h ? Math.round(h.hp * 16) : -1};`;
    }
    let structureChanged = false;
    if (groupsStructure !== this.lastGroupsStructureSignature) {
      this.lastGroupsStructureSignature = groupsStructure;
      structureChanged = true;
    }
    if (groupsState !== this.lastGroupsStateSignature) {
      this.lastGroupsStateSignature = groupsState;
      this.groupsCache = null;
    }
    // When cargo boards, a unit dies or the selected entity set otherwise
    // changes composition, rebuild the card strip. Pure health updates only
    // invalidate the dossier/cache, not the whole button DOM.
    if (structureChanged) {
      this.groupsCache = null;
      this.refreshCards();
    }

    let mode: 'overview' | 'build' | 'production' | 'building' | 'selection' = 'overview';
    if (this.host.mode === 'build' && builders.length) mode = 'build';
    else if (builders.length && !factories.length) mode = 'build';
    else if (factories.length && units.length === 0) mode = 'production';
    else if (buildings.length && units.length === 0) mode = 'building';
    else if (units.length || buildings.length) mode = 'selection';
    this.contextMode = mode;
    // Structural signature: membership, defs, queue composition, pause flags
    // and panel controls. Live rates and hit points update through cached
    // nodes, so they are deliberately excluded from this string.
    let selFlags = '';
    let workFlags = '';
    let cargoFlags = '';
    for (let i = 0; i < sel.length; i++) {
      const e = sel[i]!;
      const u = game.getUnit(e);
      const b = u ? undefined : game.getBuilding(e);
      const paused = u ? u.workPaused : b ? b.paused : false;
      const comma = i === 0 ? '' : ',';
      selFlags += comma + e;
      workFlags += `${comma}${e}:${paused ? 1 : 0}`;
      cargoFlags += `${comma}${e}:${u?.transport ?? 0}:${u?.cargo.length ?? 0}`;
    }
    let queueFlags = '';
    for (let i = 0; i < buildings.length; i++) {
      const e = buildings[i]!;
      const b = game.getBuilding(e);
      if (!b) continue;
      let defs = '';
      for (let q = 0; q < b.queue.length; q++) {
        defs += (q === 0 ? '' : ',') + b.queue[q]!.defId;
      }
      queueFlags += `${i === 0 ? '' : '|'}${e}:${b.active ? 1 : 0}:${b.repeat ? 1 : 0}:${defs}`;
    }
    let factoryFlags = '';
    for (let i = 0; i < factories.length; i++) {
      factoryFlags += (i === 0 ? '' : ',') + (game.getBuilding(factories[i]!)?.defId ?? '');
    }
    if (mode !== 'production' && this.productionTab !== 'catalog') {
      this.productionTab = 'catalog';
    }
    // The overview headline depends on base presence, which is not part of the
    // selection flags. Include it so losing the commander or last factory
    // refreshes the objective copy without requiring a selection change.
    const localPlayer = game.getLocalPlayer();
    const hasFactory = localPlayer
      ? game.buildingsOf(localPlayer.id).some((e) => {
          const b = game.getBuilding(e);
          return b?.active && (b.defId === 'factory' || b.defId === 'factory2');
        })
      : false;
    const hasCommander = localPlayer
      ? game.unitsOf(localPlayer.id).some((e) => game.getUnit(e)?.def.id === 'commander')
      : false;
    const signature = `${mode}|${this.host.mode}|${this.host.placementDefId}|${this.buildCategory}|${this.productionTab}|${this.overviewExpanded}|${hasFactory ? 1 : 0}|${hasCommander ? 1 : 0}|${selFlags}|${workFlags}|${cargoFlags}|${factoryFlags}|${queueFlags}`;
    if (signature === this.lastContextSignature) return;
    this.lastContextSignature = signature;
    this.liveWorkEls = [];
    const focusToken = this.captureFocus(this.refs['context-content']);
    const ordersFocusToken = this.captureFocus(this.refs['orders']);

    if (mode === 'build') {
      this.renderBuildMenu(game, builders);
    } else if (mode === 'production') {
      this.renderProduction(game, factories, buildings);
    } else if (mode === 'building') {
      this.renderBuildingDossier(game, buildings);
    } else if (mode === 'selection') {
      this.renderSelectionDossier(game, sel);
    } else {
      this.renderOverview(game);
    }
    this.refreshOrders();
    this.restoreFocus(this.refs['context-content'], focusToken);
    this.restoreFocus(this.refs['orders'], ordersFocusToken);
    const titleEl = this.refs['ctx-title'];
    const subEl = this.refs['ctx-sub'];
    if (titleEl) titleEl.title = titleEl.textContent ?? '';
    if (subEl) subEl.title = subEl.textContent ?? '';
    const content = this.refs['context-content'];
    content!.classList.toggle('is-production', mode === 'production');
    content!.classList.toggle('is-build', mode === 'build');
    this.queueBars = [];
    for (const bar of content!.querySelectorAll<HTMLElement>('[data-queue-progress]')) {
      this.queueBars.push({
        bar,
        pct: bar.parentElement?.parentElement?.querySelector<HTMLElement>('.q-pct') ?? null,
        building: Number(bar.dataset['building']),
        index: Number(bar.dataset['index']),
      });
    }
    this.queueEtas = Array.from(content!.querySelectorAll<HTMLElement>('[data-queue-eta]')).map(
      (el) => ({ el, building: Number(el.dataset['queueEta']) }),
    );
    this.liveBar = content!.querySelector<HTMLElement>('[data-live-hp]');
    this.liveHpId = Number(this.liveBar?.dataset['liveHp'] ?? 0);
    this.liveHpText = content!.querySelector<HTMLElement>('[data-live-hp-text]');
    this.liveHpTextId = Number(this.liveHpText?.dataset['liveHpText'] ?? 0);
    this.liveConstructBar = content!.querySelector<HTMLElement>('[data-live-construct-bar]');
    this.liveConstructId = Number(this.liveConstructBar?.dataset['liveConstructBar'] ?? 0);
    this.liveConstructPct = content!.querySelector<HTMLElement>('[data-live-construct-pct]');
    this.formationIntegrity = content!.querySelector<HTMLElement>('[data-live-formation-bar]');
    this.formationIntegrityText = content!.querySelector<HTMLElement>('[data-live-formation-hp]');
    this.liveOverview = [];
    for (const el of content!.querySelectorAll<HTMLElement>('[data-live-overview]')) {
      const key = el.dataset['liveOverview'];
      if (key) this.liveOverview.push({ el, key });
    }
    if (this.hoverAnchor && !this.hoverAnchor.isConnected) this.hideTooltip();
  }

  private trackLiveWork(entities: Entity[]): void {
    for (const el of this.refs['context-content']!.querySelectorAll<HTMLElement>(
      '[data-live-work]',
    )) {
      this.liveWorkEls.push({
        el,
        kind: el.dataset['liveWork'] === 'draw' ? 'draw' : 'buildPower',
        entities,
      });
    }
  }

  private idleCounts(game: Game, localId: number): { builders: number; factories: number } {
    let builders = 0;
    let factories = 0;
    for (const e of game.unitsOf(localId)) {
      const u = game.getUnit(e);
      if (u?.canBuild && !u.transport && u.orders.length === 0) builders++;
    }
    for (const e of game.buildingsOf(localId)) {
      const b = game.getBuilding(e);
      if (b?.active && b.def?.production && !b.paused && b.queue.length === 0) factories++;
    }
    return { builders, factories };
  }

  private idleWorkforceMarkup(builders: number, factories: number): string {
    return `<div class="workforce-strip">
      <button class="idle-action" data-action="idle-builders" title="대기 중인 건설 유닛 전체 선택 (.)">
        <span class="idle-icon">${iconSVG('engineer', 17)}</span>
        <span class="idle-copy"><b>건설 유닛</b><small><em data-live-overview="idleBuilders">${builders}</em> 대기</small></span>
      </button>
      <button class="idle-action" data-action="idle-factories" title="대기 중인 공장 순환 선택 (/)">
        <span class="idle-icon">${iconSVG('factory', 17)}</span>
        <span class="idle-copy"><b>공장</b><small><em data-live-overview="idleFactories">${factories}</em> 대기</small></span>
      </button>
    </div>`;
  }

  private renderOverview(game: Game): void {
    const local = game.getLocalPlayer();
    if (!local) return;
    this.refs['ctx-title']!.textContent = '지휘';
    this.refs['ctx-sub']!.textContent = '실시간';
    const idle = this.idleCounts(game, local.id);
    const myUnits = game.unitsOf(local.id);
    const myBuildings = game.buildingsOf(local.id);
    const factory = myBuildings.find((e) => {
      const b = game.getBuilding(e);
      return b?.active && (b.defId === 'factory' || b.defId === 'factory2');
    });
    const commander = myUnits.find((e) => game.getUnit(e)?.def.id === 'commander');
    const objective = !factory
      ? '지상 공장을 건설하세요'
      : !commander
        ? '군대를 늘리세요'
        : '확장 · 기술 · 섬멸';
    const detail = !factory
      ? '지휘 메카로 기지를 건설할 수 있습니다. 지상 공장을 지어 생산을 시작하세요.'
      : '수정 지대에 추출기를, 그리고 발전기와 T1 공장을 지으세요. T1 공병은 고급 공장을 짓고, 야전 공병은 나머지 T2와 제트기, 주력함을 열어 줍니다.';
    if (!this.overviewExpanded) {
      this.refs['ctx-sub']!.textContent = '최소화됨';
      this.refs['context-content']!.innerHTML = `
        <div class="overview-mini">
          <h3>${escapeText(objective)}</h3>
          <p>${escapeText(detail)}</p>
          <div class="mini-stats">
            <span>군대 <b data-live-overview="army">${myUnits.length}</b></span>
            <span>질량 <b data-live-overview="mass">+${local.incomeMass.toFixed(1)}</b></span>
            <span>PWR <b data-live-overview="power">+${local.incomeEnergy.toFixed(0)}</b></span>
          </div>
          ${this.idleWorkforceMarkup(idle.builders, idle.factories)}
          <button class="wide-btn" data-action="expand-overview">지휘 개요 펼치기</button>
        </div>`;
      return;
    }
    this.refs['context-content']!.innerHTML = `
      <button class="wide-btn compact-action" data-action="collapse-overview">개요 접기</button>
      <div class="overview-hero">
        <h2>${escapeText(objective)}</h2>
        <p>${escapeText(detail)}</p>
      </div>
      <div class="stat-grid">
        <div class="stat"><span>군대</span><b data-live-overview="army">${myUnits.length}</b></div>
        <div class="stat"><span>구조물</span><b data-live-overview="structures">${myBuildings.length}</b></div>
        <div class="stat"><span>질량 수입</span><b data-live-overview="mass">+${local.incomeMass.toFixed(1)}</b></div>
        <div class="stat"><span>에너지 수입</span><b data-live-overview="power">+${local.incomeEnergy.toFixed(0)}</b></div>
      </div>
      <div class="intel-block">
        <div class="eyebrow">작업 인력</div>
        ${this.idleWorkforceMarkup(idle.builders, idle.factories)}
      </div>
      <div class="intel-block">
        <div class="eyebrow">전장 메모</div>
        <div class="intel-row"><span>헥스 간격</span><b>2.8 M</b></div>
        <div class="intel-row"><span>영역</span><b>지상 · 공중 · 해상</b></div>
        <div class="intel-row"><span>경제</span><b>연속 흐름</b></div>
        <div class="intel-row"><span>건설력</span><b>ENGINEER ASSIST</b></div>
      </div>
      <div class="quick-keys">
        <div><kbd>WASD</kbd><span>이동</span><div><kbd>Q</kbd><kbd>E</kbd><span>회전</span></div></div>
        <div><kbd>T</kbd><span>공격 이동</span><div><kbd>B</kbd><span>건설 메뉴</span></div></div>
        <div><kbd>ESC</kbd><span>일시정지 / 취소</span><div><kbd>F1</kbd><span>교범</span></div></div>
      </div>
      <div class="intel-block">
        <div class="eyebrow">시트 범례</div>
        <div class="legend-row"><i class="legend-swatch mass"></i><span>질량 흐름</span></div>
        <div class="legend-row"><i class="legend-swatch energy"></i><span>전력망</span></div>
        <div class="legend-row"><i class="legend-swatch team"></i><span>아군 자산</span></div>
        <div class="legend-row"><i class="legend-swatch threat"></i><span>위협 / 부족</span></div>
      </div>
      <button class="wide-btn" data-action="manual">야전 교범 열기 <span>F1</span></button>
    `;
  }

  private renderBuildMenu(game: Game, builders: Entity[]): void {
    const work = builders.map((e) => this.work(e));
    const buildPower = work.reduce((n, s) => n + s.buildPower, 0);
    const drawMass = work.reduce((n, s) => n + s.massPerSecond, 0);
    const drawEnergy = work.reduce((n, s) => n + s.energyPerSecond, 0);
    const paused =
      builders.length > 0 && builders.every((e) => game.getUnit(e)?.workPaused);
    this.refs['ctx-title']!.textContent = '건설';
    this.refs['ctx-sub']!.textContent = `건설 유닛 ${builders.length}`;
    const defs = this.buildableDefs(builders);
    const categories: BuildCategoryTab[] = [
      'all',
      ...CATEGORY_ORDER.filter((cat) => defs.some((d) => d.category === cat)),
    ];
    if (!categories.includes(this.buildCategory)) this.buildCategory = 'all';
    const visibleDefs =
      this.buildCategory === 'all' ? defs : defs.filter((def) => def.category === this.buildCategory);
    const maxBuilderTier = builders.reduce(
      (tier, e) => Math.max(tier, game.getUnit(e)?.builderTier ?? 1),
      1,
    );
    const card = (def: BuildingDef): string => {
      const active = this.host.mode === 'build' && this.host.placementDefId === def.id;
      const requiredTier = requiredBuilderTier(def);
      const maxTierForDomain = builders.reduce((tier, e) => {
        const u = game.getUnit(e);
        if (!u) return tier;
        if (def.requiredBuilderDomain && u.def.domain !== def.requiredBuilderDomain) return tier;
        return Math.max(tier, u.builderTier ?? 1);
      }, 0);
      const tierLocked = requiredTier > maxTierForDomain;
      const lockedLabel =
        requiredTier > 1
          ? def.requiredBuilderDomain === 'water'
            ? 'T2 해상 건설 유닛 필요'
            : 'T2 건설 유닛 필요'
          : '해상 건설 유닛 필요';
      return `<button class="build-card ${active ? 'active' : ''} ${tierLocked ? 'locked' : ''}" data-build="${def.id}" data-tip-def="${def.id}" ${tierLocked ? 'disabled' : ''}>
        ${def.hotkey ? `<span class="kbd">ALT·${def.hotkey}</span>` : ''}
        <span class="card-icon">${iconSVG(def.icon, 34)}</span>
        <span class="card-name">${escapeText(def.name)}</span>
        <span class="card-cost">${costHtml(def.cost)}</span>
        <span class="card-sub">${tierLocked ? lockedLabel : `${BUILDING_CATEGORY_LABEL[def.category]} · T${def.tier} · ${def.buildTime}S`}</span>
        ${tierLocked ? '<span class="lock-tag">T2</span>' : ''}
      </button>`;
    };
    const tierMeta: Record<number, { title: string; hint: string }> = {
      1: { title: '티어 1', hint: '표준 · T2 개방' },
      2: { title: '티어 2', hint: maxBuilderTier >= 2 ? '고급' : 'T2 기술에는 고급 건설 유닛이 필요' },
      3: { title: '티어 3', hint: '실험' },
    };
    const tierSections = groupBuildingsByTier(visibleDefs)
      .map(({ tier, defs: tierDefs }) => {
        const cards = tierDefs.map(card).join('');
        const meta = tierMeta[tier];
        return `<section class="build-tier">
          <div class="build-tier-head"><b>${meta!.title}</b><small>${meta!.hint}</small></div>
          <div class="build-grid">${cards}</div>
        </section>`;
      })
      .join('');
    this.refs['context-content']!.innerHTML = `
      <div class="builder-banner">
        <span class="pulse-dot"></span>
        <div><b>건설 유닛 ${builders.length}기 준비 완료</b><small>구조물을 고른 뒤 유효한 헥스에 배치하세요.</small></div>
      </div>
      <div class="stat-strip">
        <span>건설력 <b data-live-work="buildPower">${buildPower.toFixed(1)}</b></span>
        <span>소모 <b data-live-work="draw">${drawReadout(drawMass, drawEnergy)}</b></span>
        <span>건설 유닛 <b>${builders.length}${paused ? ' · 일시정지' : ''}</b></span>
      </div>
      <div class="category-tabs">
        ${categories
          .map(
            (cat) => `<button class="cat-tab ${cat === this.buildCategory ? 'active' : ''}" data-cat="${cat}" aria-pressed="${cat === this.buildCategory}">${cat === 'all' ? '전체' : BUILDING_CATEGORY_LABEL[cat]}</button>`,
          )
          .join('')}
      </div>
      <div class="build-tier-list">${tierSections || '<div class="empty-slot">구조물 없음</div>'}</div>
      <div class="context-actions">
        <button class="wide-btn" data-action="toggle-work">${paused ? '건설 재개' : '건설 일시정지'} <span>H</span></button>
      </div>
      <div class="context-foot">
        <span><kbd>좌클릭</kbd> 배치</span><span><kbd>SHIFT</kbd> 예약</span><span><kbd>SHIFT+우클릭 드래그</kbd> 채우기</span><span><kbd>ALT+키</kbd> 건설</span><span><kbd>H</kbd> ${paused ? '재개' : '일시정지'}</span><span><kbd>ESC</kbd> 취소</span>
      </div>
    `;
    this.trackLiveWork(builders);
  }

  private queueEta(game: Game, facility: Entity): string {
    const b = game.getBuilding(facility);
    const def = b?.def;
    if (!b || !def?.production || !b.queue.length) return '';
    if (b.paused) return '일시정지';
    const power = def.production.buildPower + b.assistPower;
    let seconds = 0;
    for (let i = 0; i < b.queue.length; i++) {
      const item = b.queue[i]!;
      const unit = UNIT_DEFS[item.defId];
      if (!unit) continue;
      const remaining = i === 0 ? 1 - item.progress : 1;
      seconds += (remaining * unit.buildTime) / Math.max(0.01, power);
    }
    if (seconds < 60) return `~${Math.max(1, Math.ceil(seconds))}S`;
    return `~${Math.floor(seconds / 60)}M ${Math.ceil(seconds % 60)}S`;
  }

  private renderProduction(game: Game, factories: Entity[], selectedBuildings: Entity[]): void {
    const first = factories[0];
    const b = first ? game.getBuilding(first) : null;
    if (!b) return;
    const def = b.def;
    if (!def?.production) return;
    // Group same-type facilities so every queue is visible and manageable.
    const group = factories.filter((e) => game.getBuilding(e)?.defId === b.defId);
    if (!group.length) group.push(first!);
    const repeatOn = group.every((e) => !!game.getBuilding(e)?.repeat);
    const totalQueued = group.reduce((n, e) => n + (game.getBuilding(e)?.queue.length ?? 0), 0);
    const totalAssist = group.reduce((n, e) => n + (game.getBuilding(e)?.assistPower ?? 0), 0);
    const work = group.map((e) => this.work(e));
    const paused = group.length > 0 && group.every((e) => game.getBuilding(e)?.paused);
    const idle = totalQueued === 0 && !paused;
    const drawMass = work.reduce((n, s) => n + s.massPerSecond, 0);
    const drawEnergy = work.reduce((n, s) => n + s.energyPerSecond, 0);
    this.refs['ctx-title']!.textContent = def.name;
    this.refs['ctx-sub']!.textContent = `T${def.tier} · ${group.length} ${
      paused ? '일시정지' : idle ? '대기' : '가동'
    }`;

    const unitIds = def.production.units;
    const groups = [1, 2, 3]
      .map((tier) => {
        const units = unitIds
          .map((id) => UNIT_DEFS[id])
          .filter((u): u is UnitDef => !!u && u.tier === tier);
        if (!units.length) return '';
        return `<div class="tier-block"><div class="tier-label">티어 ${tier}</div>
          <div class="prod-grid">${units
            .map((u) => {
              const seconds = u.buildTime / Math.max(0.01, def.production!.buildPower);
              return `<button class="prod-card" data-produce="${u.id}" data-tip-unit-def="${u.id}" data-tip-unit-time="${seconds.toFixed(2)}">
                ${u.hotkey ? `<span class="kbd">ALT·${u.hotkey}</span>` : ''}
                <span class="card-icon">${iconSVG(u.icon, 34)}</span>
                <span class="card-name">${escapeText(u.name)}</span>
                <span class="card-cost">${costHtml(u.cost)}</span>
                <span class="card-sub">~${Math.max(1, Math.ceil(seconds))}S · ${u.role.toUpperCase()}</span>
              </button>`;
            })
            .join('')}</div></div>`;
      })
      .join('');

    const queueMarkup = group
      .map((facility, index) => {
        const fb = game.getBuilding(facility);
        if (!fb) return '';
        const rows = groupConsecutiveQueue(fb.queue)
          .map((run) => {
            const u = UNIT_DEFS[run.defId];
            if (!u) return '';
            const label = run.count > 1 ? `${run.count}× ${escapeText(u.name)}` : escapeText(u.name);
            const cancelIndex = run.start + run.count - 1;
            return `<div class="queue-row">
              <span class="q-icon">${iconSVG(u.icon, 18)}</span>
              <span class="q-name">${label}</span>
              <span class="q-pct">${Math.floor(run.progress * 100)}%</span>
              <div class="q-bar"><i data-queue-progress data-building="${facility}" data-index="${run.start}" style="transform:scaleX(${Math.max(0, Math.min(1, run.progress))})"></i></div>
              <button class="q-cancel" data-cancel-prod="${cancelIndex}" data-building="${facility}" title="Cancel one" aria-label="Cancel ${escapeAttr(u.name)}">×</button>
            </div>`;
          })
          .join('');
        return `<div class="queue-group">
          <div class="queue-group-head">
            <span>${iconSVG(def.icon, 14)} FACILITY ${index + 1}</span>
            <span>대기열 ${fb.queue.length}</span>
            <span class="q-eta" data-queue-eta="${facility}">${this.queueEta(game, facility)}</span>
          </div>
          ${rows || '<div class="empty-slot queue-empty">대기열 비어 있음</div>'}
        </div>`;
      })
      .join('');

    const catalog = groups || '<div class="empty-slot">생산 가능한 유닛 없음</div>';
    const queueBody =
      queueMarkup ||
      '<div class="empty-slot production-queue-empty"><span class="empty-mark">◇</span><b>대기열 비어 있음</b><small>목록에서 유닛을 골라 생산을 시작하세요.</small></div>';
    const tab = this.productionTab;
    this.refs['context-content']!.innerHTML = `
      <div class="factory-head">
        <div class="factory-icon">${iconSVG(def.icon, 46)}</div>
        <div class="factory-copy"><h3>${escapeText(def.name)} <span>T${def.tier} · ${def.role.toUpperCase()}</span></h3>
        <p title="${escapeAttr(def.desc)}">${escapeText(def.desc)}</p></div>
        <span class="status-chip ${paused ? 'warn' : idle ? 'idle' : 'online'}">${paused ? '일시정지' : idle ? '대기' : '가동'}</span>
      </div>
      <div class="stat-strip production-stats">
        <span>건설력 <b data-live-work="buildPower">${(def.production.buildPower * group.length + totalAssist).toFixed(1)}</b></span>
        <span>소모 <b data-live-work="draw">${drawReadout(drawMass, drawEnergy)}</b></span>
        <span>시설 <b>${group.length}</b></span>
        <span>유닛 <b>${unitIds.length}</b></span>
      </div>
      <div class="context-tabs" role="tablist" aria-label="Production views">
        <button role="tab" id="prod-tab-catalog" aria-controls="prod-tab-body" aria-selected="${tab === 'catalog'}" tabindex="${tab === 'catalog' ? '0' : '-1'}" class="context-tab ${tab === 'catalog' ? 'active' : ''}" data-prod-tab="catalog">목록 <span>${unitIds.length}</span></button>
        <button role="tab" id="prod-tab-queue" aria-controls="prod-tab-body" aria-selected="${tab === 'queue'}" tabindex="${tab === 'queue' ? '0' : '-1'}" class="context-tab ${tab === 'queue' ? 'active' : ''}" data-prod-tab="queue">대기열 <span>${totalQueued}</span></button>
        <span class="context-tab-meta">${repeatOn ? '반복 켜짐' : '반복 꺼짐'}</span>
      </div>
      <div class="production-tab-body ${tab === 'queue' ? 'is-queue' : 'is-catalog'}" id="prod-tab-body" role="tabpanel" tabindex="0" aria-labelledby="${tab === 'queue' ? 'prod-tab-queue' : 'prod-tab-catalog'}">
        ${tab === 'queue' ? `<div class="queue-panel">${queueBody}</div>` : catalog}
      </div>
      <div class="context-actions">
        <button class="wide-btn" data-action="rally">집결지 <span>Y</span></button>
        <button class="wide-btn" data-action="toggle-work">${paused ? '재개' : '일시정지'} <span>H</span></button>
        <button class="wide-btn ${repeatOn ? 'accent' : ''}" data-action="repeat">${repeatOn ? '반복 켜짐' : '반복 꺼짐'} <span>Z</span></button>
        ${totalQueued > 0 ? '<button class="wide-btn danger" data-action="cancel-all-queues">대기열 비우기</button>' : ''}
      </div>
      <div class="context-foot"><span><kbd>좌클릭</kbd> 유닛 예약</span><span><kbd>SHIFT+좌클릭</kbd> ×5</span><span><kbd>ALT+키</kbd> 예약</span><span><kbd>H</kbd> ${paused ? '재개' : '일시정지'}</span><span><kbd>Z</kbd> 반복</span></div>
    `;
    if (selectedBuildings.length > group.length) {
      const extra = document.createElement('div');
      extra.className = 'multi-note';
      extra.textContent = `${def.name.toUpperCase()} ${group.length}개 묶음 · 다른 구조물 ${selectedBuildings.length - group.length}개 제외`;
      this.refs['context-content']!.prepend(extra);
    }
    this.trackLiveWork(group);
  }

  private structureAbilityStats(def: BuildingDef): Array<[string, string]> {
    const stats: Array<[string, string]> = [];
    if (def.radar) stats.push(['레이더', `${Math.round(def.radar.range)} M`]);
    if (def.shield) {
      stats.push(['실드', `${Math.round(def.shield.radius)} M · ${Math.round(def.shield.strength)}`]);
    }
    if (def.repairAura) {
      stats.push([
        'REPAIR',
        `${Math.round(def.repairAura.radius)} M · +${def.repairAura.hpPerSecond}/S`,
      ]);
    }
    if (def.storage) stats.push(['저장', `+${fmt(def.storage)} M/E`]);
    return stats;
  }

  private renderBuildingDossier(game: Game, buildings: Entity[]): void {
    const first = buildings[0]!;
    const b = game.getBuilding(first);
    if (!b) return;
    const def = b.def;
    if (!def) return;
    const h = game.getHealth(first!);
    const p = game.players[b.player];
    const work = this.work(first!);
    const pauseTargets = buildings.filter((e) => {
      const site = game.getBuilding(e);
      return !!site && (!site.active || !!site.def.production);
    });
    const canPauseWork = pauseTargets.length > 0;
    const allWorkPaused =
      pauseTargets.length > 0 &&
      pauseTargets.every((e) => !!game.getBuilding(e)?.paused);
    const pauseLabel = `${allWorkPaused ? '작업 재개' : '작업 일시정지'}${
      pauseTargets.length > 1 ? ' (전체)' : ''
    }`;
    const idle = !!def.production && b.active && !b.paused && b.queue.length === 0;
    const count = buildings.length;
    this.refs['ctx-title']!.textContent = def.name;
    this.refs['ctx-sub']!.textContent = `${def.category.toUpperCase()} · T${def.tier}${
      b.paused ? ' · 일시정지' : idle ? ' · 대기' : ''
    }${count > 1 ? ` · ${count}개 선택` : ''}`;
    const income = def.massIncome
      ? `질량 +${def.massIncome.toFixed(1)}/초`
      : def.energyIncome
        ? `에너지 +${def.energyIncome.toFixed(0)}/초`
        : def.energyToMass
          ? `질량 +${def.energyToMass.massPerSecond.toFixed(1)}/초 · 전력 −${def.energyToMass.energyPerSecond.toFixed(0)}/초`
          : def.energyUse
            ? `에너지 −${def.energyUse.toFixed(0)}/초`
            : '흐름 없음';
    this.refs['context-content']!.innerHTML = `
      <div class="dossier-head">
        <div class="dossier-icon">${iconSVG(def.icon, 54)}</div>
        <div class="dossier-title">
          <h2 title="${escapeAttr(def.name)}">${escapeText(def.name)}</h2>
          <div class="owner-line"><span class="team-dot" style="--team:#${(p?.color ?? 0xffffff).toString(16).padStart(6, '0')}"></span>${escapeText(p?.name ?? '')} · T${def.tier} · ${escapeText(def.role).toUpperCase()}</div>
        </div>
        <div class="tier-tag">${count > 1 ? `×${count}` : `T${def.tier}`}</div>
      </div>
      <p class="dossier-desc">${escapeText(def.desc)}</p>
      <div class="hp-row"><span>내구도</span><b data-live-hp-text="${first}">${fmt(h?.hp ?? 0)} / ${fmt(h?.maxHp ?? 0)}</b></div>
      <div class="big-hp"><i data-live-hp="${first}" style="transform:scaleX(${Math.max(0, Math.min(1, (h?.hp ?? 0) / Math.max(1, h?.maxHp ?? 1)))})"></i></div>
      <div class="stat-grid compact">
        <div class="stat"><span>${def.terrain === 'water' ? '수상' : '점유'}</span><b>${FOOTPRINTS[def.footprint].length} 헥스</b></div>
        <div class="stat"><span>시야</span><b>${Math.round(def.vision)} m</b></div>
        <div class="stat"><span>흐름</span><b>${income}</b></div>
        <div class="stat"><span>상태</span><b>${b.paused ? '일시정지' : b.active ? idle ? '대기' : '가동' : '건설 중'}</b></div>
        <div class="stat"><span>건설력</span><b data-live-work="buildPower">${work.buildPower.toFixed(1)}</b></div>
        <div class="stat"><span>소모</span><b data-live-work="draw">${drawReadout(work.massPerSecond, work.energyPerSecond)}</b></div>
        ${this.structureAbilityStats(def)
          .map(([label, value]) => `<div class="stat"><span>${label}</span><b>${value}</b></div>`)
          .join('')}
      </div>
      ${!b.active ? `<div class="construct-row"><span>건설</span><div class="q-bar"><i data-live-construct-bar="${first}" style="transform:scaleX(${Math.max(0, Math.min(1, b.progress))})"></i></div><b data-live-construct-pct="${first}">${Math.floor(b.progress * 100)}%</b></div>` : ''}
      ${
        def.production
          ? `<div class="intel-block"><div class="eyebrow">생산</div>
              <div class="intel-row"><span>유닛</span><b>${def.production.units.length}</b></div>
              <div class="intel-row"><span>건설력</span><b>${def.production.buildPower.toFixed(1)}</b></div>
              <div class="intel-row"><span>티어</span><b>T${def.tier}</b></div></div>`
          : ''
      }
      ${
        canPauseWork
          ? `<button class="wide-btn" data-action="toggle-work">${pauseLabel} <span>H</span></button>`
          : ''
      }
      <button class="wide-btn danger" data-action="self-destruct">자폭${count > 1 ? ` (구조물 ${count}개)` : ''} <span>DEL</span></button>
      <div class="context-foot"><span><kbd>우클릭</kbd> 공병 배정</span>${def.production ? '<span><kbd>Y</kbd> 집결지</span>' : ''}${canPauseWork ? `<span><kbd>H</kbd> 작업 ${allWorkPaused ? '재개' : '일시정지'}</span>` : ''}<span><kbd>DEL</kbd> 자폭 ${count > 1 ? `전체 ${count}개` : '구조물'}</span></div>
    `;
    this.trackLiveWork([first]);
  }

  private renderSelectionDossier(game: Game, sel: Entity[]): void {
    const groups = this.currentGroups();
    this.refs['ctx-title']!.textContent = '선택';
    this.refs['ctx-sub']!.textContent = `${sel.length}개 개체`;
    let builderCount = 0;
    let buildPower = 0;
    let drawMass = 0;
    let drawEnergy = 0;
    let workableCount = 0;
    let anyWorkPaused = false;
    let allWorkPaused = true;
    for (const e of sel) {
      const u = game.getUnit(e);
      const b = u ? undefined : game.getBuilding(e);
      if (u?.canBuild) builderCount++;
      if (!u?.canBuild && !b) continue;
      const s = this.work(e);
      buildPower += s.buildPower;
      drawMass += s.massPerSecond;
      drawEnergy += s.energyPerSecond;
      const workable = !!u?.canBuild || (!!b && (!b.active || !!b.def.production));
      if (!workable) continue;
      workableCount++;
      if (s.paused) anyWorkPaused = true;
      else allWorkPaused = false;
    }
    if (workableCount === 0) allWorkPaused = false;
    const first = groups[0];
    if (!first) return;
    const primary = first.ids[0];
    const u = first.kind === 'unit' ? game.getUnit(primary!) : null;
    const def = u?.def;
    const hp = game.getHealth(primary!);
    const mixed = groups.length > 1;
    const totalHp = groups.reduce((sum, group) => sum + group.hp, 0);
    const totalMaxHp = groups.reduce((sum, group) => sum + group.maxHp, 0);
    const ownerId = game.getUnit(primary!)?.player ?? game.getBuilding(primary!)?.player ?? -1;
    const owner = game.players[ownerId];
    const weaponRows = def
      ? def.weapons
          .map(
            (w) =>
              `<div class="weapon-row"><span>${escapeText(w.name)}</span><b>피해 ${Math.round(w.damage)}</b><small>${Math.round(w.range)}m · ${w.projectile === 'beam' ? '즉시 명중' : `${Math.round(w.speed)} m/초`} · ${w.targets.map(domainLabel).join('/')}</small></div>`,
          )
          .join('')
      : '';
    this.refs['context-content']!.innerHTML = `
      <div class="dossier-head">
        <div class="dossier-icon">${iconSVG(first.icon, 54)}</div>
        <div class="dossier-title">
          <h2 title="${escapeAttr(first.name)}">${escapeText(first.name)}</h2>
          <div class="owner-line"><span class="team-dot" style="--team:#${(owner?.color ?? 0xffffff).toString(16).padStart(6, '0')}"></span>${escapeText(owner?.name ?? '')} · ${groups.length > 1 ? '혼성 부대' : def ? escapeText(def.role).toUpperCase() : '구조물'}</div>
        </div>
        <div class="tier-tag selection-count">×${sel.length}</div>
      </div>
      ${def ? `<p class="dossier-desc">${escapeText(def.desc)}</p>` : ''}
      ${
        mixed
          ? `<div class="hp-row"><span>부대 내구도</span><b data-live-formation-hp>${fmt(totalHp)} / ${fmt(totalMaxHp)}</b></div>
             <div class="big-hp"><i data-live-formation-bar style="transform:scaleX(${Math.max(0, Math.min(1, totalHp / Math.max(1, totalMaxHp)))})"></i></div>`
          : `<div class="hp-row"><span>내구도</span><b data-live-hp-text="${primary}">${fmt(hp?.hp ?? 0)} / ${fmt(hp?.maxHp ?? 0)}</b></div>
             <div class="big-hp"><i data-live-hp="${primary}" style="transform:scaleX(${Math.max(0, Math.min(1, (hp?.hp ?? 0) / Math.max(1, hp?.maxHp ?? 1)))})"></i></div>`
      }
      ${
        def
          ? `<div class="stat-grid compact">
              <div class="stat"><span>영역</span><b>${domainLabel(def.domain)}</b></div>
              <div class="stat"><span>헥스</span><b>${def.hexFootprint ?? 1}</b></div>
              <div class="stat"><span>무장</span><b>${def.weapons.length}</b></div>
              <div class="stat"><span>속도</span><b>${def.speed.toFixed(1)} m/초</b></div>
              <div class="stat"><span>시야</span><b>${def.vision} m</b></div>
            </div>`
          : ''
      }
      ${def?.transportCapacity ? `<div class="intel-block"><div class="eyebrow">공수</div><div class="intel-row"><span>적재 칸</span><b>${u?.cargo.length ?? 0} / ${def.transportCapacity}</b></div><div class="intel-row"><span>탑승 / 하차</span><b>L / U</b></div></div>` : ''}
      ${weaponRows ? `<div class="intel-block"><div class="eyebrow">무장</div>${weaponRows}</div>` : ''}
      ${
        workableCount
          ? `<div class="intel-block"><div class="eyebrow">작업${
              allWorkPaused ? ' · 일시정지' : anyWorkPaused ? ' · 일부 정지' : ''
            }</div>
              <div class="intel-row"><span>건설력</span><b data-live-work="buildPower">${buildPower.toFixed(1)}</b></div>
              <div class="intel-row"><span>소모</span><b data-live-work="draw">${drawReadout(drawMass, drawEnergy)}</b></div>
            </div>`
          : ''
      }
      ${builderCount ? `<div class="builder-banner compact"><span class="pulse-dot"></span><div><b>건설 유닛 ${builderCount}기</b><small>건설 메뉴를 열어 구조물을 배치하세요.</small></div></div>` : ''}
      ${
        groups.length > 1
          ? `<div class="group-list">${groups
              .slice(0, 8)
              .map(
                (g) =>
                  `<button data-card-key="${escapeAttr(g.key)}" class="group-row"><span>${iconSVG(g.icon, 18)}</span><b>${escapeText(g.name)}</b><em>×${g.ids.length}</em></button>`,
              )
              .join('')}</div>`
          : ''
      }
      ${
        workableCount
          ? `<button class="wide-btn" data-action="toggle-work">${allWorkPaused ? '작업 재개' : '작업 일시정지'} <span>H</span></button>`
          : ''
      }
      <div class="context-foot"><span><kbd>우클릭</kbd> 상황 명령</span><span><kbd>T</kbd> 공격 이동</span>${workableCount ? `<span><kbd>H</kbd> 작업 ${allWorkPaused ? '재개' : '일시정지'}</span>` : ''}</div>
    `;
    this.trackLiveWork(this.contextBuilders.concat(this.contextBuildings));
  }

  // ── Selection, cards, orders ────────────────────────────────────────────

  private groupInfos(): GroupInfo[] {
    const game = this.game;
    if (!game) return [];
    const groups = new Map<string, GroupInfo>();
    for (const e of this.host.selection) {
      if (!game.isAlive(e)) continue;
      const u = game.getUnit(e);
      const b = game.getBuilding(e);
      if (!u && !b) continue;
      if (u?.transport) continue;
      const kind = u ? 'unit' : 'building';
      const defId = u ? u.def.id : b!.defId;
      const key = `${kind}:${defId}`;
      let info = groups.get(key);
      if (!info) {
        const def = u ? u.def : BUILDING_DEFS[defId];
        info = {
          key,
          kind,
          name: def?.name ?? defId,
          icon: def?.icon ?? 'generic',
          ids: [],
          hp: 0,
          maxHp: 0,
        };
        groups.set(key, info);
      }
      const h = game.getHealth(e);
      info.ids.push(e);
      info.hp += h?.hp ?? 0;
      info.maxHp += h?.maxHp ?? 1;
    }
    return [...groups.values()].sort(
      (a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'unit' ? -1 : 1),
    );
  }

  private currentGroups(): GroupInfo[] {
    if (!this.groupsCache) this.groupsCache = this.groupInfos();
    return this.groupsCache;
  }

  private refreshCards(groups = this.currentGroups()): void {
    const game = this.game;
    if (!game) return;
    const focusToken = this.captureFocus(this.refs['cards']);
    this.liveGroups = groups;
    const aliveSelected = groups.reduce((sum, g) => sum + g.ids.length, 0);
    const totalHp = groups.reduce((sum, g) => sum + g.hp, 0);
    const totalMaxHp = groups.reduce((sum, g) => sum + g.maxHp, 0);
    const integrity = Math.max(0, Math.min(1, totalHp / Math.max(1, totalMaxHp)));
    this.setText('sel-title', groups.length ? `${aliveSelected}개 선택` : '선택 없음');
    this.setText(
      'sel-meta',
      groups.length ? `${groups.length}종` : '',
    );
    this.setText(
      'hud-live',
      groups.length
        ? `${aliveSelected} selected: ${groups
            .slice(0, 5)
            .map((g) => `${g.ids.length} ${g.name}`)
            .join(', ')}${groups.length > 5 ? `, and ${groups.length - 5} more types` : ''}`
        : 'Selection cleared',
    );
    if (!groups.length) {
      this.refs['cards']!.innerHTML =
        '<div class="empty-slot"><span class="empty-mark">◎</span><b>선택된 부대 없음</b><small>좌클릭 선택 · 드래그 상자 · CTRL+1-9 부대 지정</small></div>';
      this.refs['selection-summary']!.innerHTML = '';
      this.refs['selection-summary']!.classList.add('hidden');
      this.cardBars = [];
      this.selectionIntegrity = null;
      this.selectionIntegrityPct = null;
      this.restoreFocus(this.refs['cards'], focusToken);
      return;
    }
    this.refs['cards']!.innerHTML =
      groups
        .slice(0, 20)
        .map((g, i) => {
          const fill = Math.max(0, Math.min(1, g.hp / Math.max(1, g.maxHp)));
          return `<button class="sel-card" data-card-key="${escapeAttr(g.key)}" title="${escapeAttr(g.name)}" aria-label="${escapeAttr(`${g.name}, ${g.ids.length} selected`)}">
          <span class="sel-icon">${iconSVG(g.icon, 32)}</span>
          <span class="sel-count">${g.ids.length}</span>
          <span class="sel-name">${escapeText(g.name)}</span>
          <span class="sel-hp"><i data-card-hp="${i}" style="transform:scaleX(${fill})"></i></span>
        </button>`;
        })
        .join('') +
      (groups.length > 20 ? `<div class="more-chip">+${groups.length - 20}</div>` : '');
    this.refs['selection-summary']!.innerHTML = `
        <div class="summary-row"><span>자산</span><b>${aliveSelected}</b></div>
        <div class="summary-row"><span>종류</span><b>${groups.length}</b></div>
        <div class="summary-integrity"><span>내구도</span><div class="summary-bar"><i data-selection-integrity style="transform:scaleX(${integrity})"></i></div><b data-selection-integrity-pct>${Math.round(integrity * 100)}%</b></div>
        <div class="summary-hints"><kbd>SHIFT</kbd> 추가 <kbd>CTRL</kbd> 부대 지정</div>`;
    this.refs['selection-summary']!.classList.remove('hidden');
    this.cardBars = Array.from(
      this.refs['cards']!.querySelectorAll<HTMLElement>('[data-card-hp]'),
    );
    this.selectionIntegrity = this.refs['selection-summary']!.querySelector<HTMLElement>(
      '[data-selection-integrity]',
    );
    this.selectionIntegrityPct = this.refs['selection-summary']!.querySelector<HTMLElement>(
      '[data-selection-integrity-pct]',
    );
    this.restoreFocus(this.refs['cards'], focusToken);
  }

  /** Stable selector for the focused control across an innerHTML rebuild. */
  private captureFocus(container: HTMLElement | undefined): string | null {
    const active = document.activeElement;
    if (!container || !(active instanceof HTMLElement) || !container.contains(active)) {
      return null;
    }
    const attrValue = (value: string): string =>
      value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    if (active.hasAttribute('data-cancel-prod')) {
      const index = attrValue(active.getAttribute('data-cancel-prod') ?? '');
      const building = attrValue(active.getAttribute('data-building') ?? '');
      return `[data-cancel-prod="${index}"][data-building="${building}"]`;
    }
    for (const attribute of [
      'data-card-key',
      'data-action',
      'data-build',
      'data-produce',
      'data-order',
      'data-prod-tab',
      'data-cat',
      'data-group',
    ]) {
      const value = active.getAttribute(attribute);
      if (value !== null) {
        return `[${attribute}="${attrValue(value)}"]`;
      }
    }
    if (!active.id) return null;
    return typeof CSS !== 'undefined' && CSS.escape
      ? `#${CSS.escape(active.id)}`
      : `#${active.id}`;
  }

  private restoreFocus(container: HTMLElement | undefined, token: string | null): void {
    if (!container || !token) return;
    const target = container.querySelector<HTMLElement>(token);
    if (target) {
      target.focus({ preventScroll: true });
      return;
    }
    // The focused control disappeared (last queue row, cancelled mode action).
    // Focus the non-activating panel container instead of the first remaining
    // button, which Space/Enter could trigger by accident.
    container.tabIndex = -1;
    container.focus({ preventScroll: true });
  }

  private refreshOrders(): void {
    const game = this.game;
    if (!game) return;
    // Selection composition was already classified once for this panel pass.
    const units = this.contextUnits;
    const builders = this.contextBuilders;
    const transports = units.filter(
      (e) => (game.getUnit(e)?.def.transportCapacity ?? 0) > 0,
    );
    const loadedTransports = transports.filter(
      (e) => (game.getUnit(e)?.cargo.length ?? 0) > 0,
    );
    const factories = this.contextFactories;
    const structures = this.contextBuildings;
    const buttons: Array<{
      action: string;
      label: string;
      hotkey: string;
      icon: string;
      active: boolean;
      desc: string;
    }> = [];
    if (units.length) {
      buttons.push({
        action: 'attackMove',
        label: '공격 이동',
        hotkey: 'T',
        icon: 'attack',
        active: this.host.mode === 'attackMove',
        desc: '부대를 이동시키고 마주친 목표와 교전합니다.',
      });
      buttons.push({
        action: 'patrol',
        label: '순찰',
        hotkey: 'P',
        icon: 'patrol',
        active: this.host.mode === 'patrol',
        desc: '두 지점 사이를 순찰하며 적과 교전합니다.',
      });
      buttons.push({
        action: 'stop',
        label: '정지',
        hotkey: 'X',
        icon: 'stop',
        active: false,
        desc: '예약된 명령을 모두 취소하고 제자리를 지킵니다.',
      });
    }
    if (transports.length) {
      buttons.push({
        action: 'load',
        label: '탑승',
        hotkey: 'L',
        icon: 'load',
        active: this.host.mode === 'load',
        desc: '아군 지상 유닛을 선택한 공중 수송기에 태웁니다.',
      });
    }
    if (loadedTransports.length) {
      buttons.push({
        action: 'unload',
        label: '하차',
        hotkey: 'U',
        icon: 'unload',
        active: this.host.mode === 'unload',
        desc: '착륙 헥스를 골라 실린 유닛을 모두 내립니다.',
      });
    }
    if (builders.length) {
      buttons.push({
        action: 'repair',
        label: '수리',
        hotkey: 'R',
        icon: 'repair',
        active: this.host.mode === 'repair',
        desc: '손상된 아군 유닛이나 구조물을 골라 수리합니다.',
      });
      buttons.push({
        action: 'assist',
        label: '지원',
        hotkey: 'G',
        icon: 'assist',
        active: this.host.mode === 'assist',
        desc: '건설이나 공장 생산을 지원합니다.',
      });
    }
    if (factories.length) {
      buttons.push({
        action: 'rally',
        label: '집결지',
        hotkey: 'Y',
        icon: 'rally',
        active: this.host.mode === 'rally',
        desc: '선택한 공장의 출고 집결지를 설정합니다.',
      });
    }
    if (factories.length) {
      const targetDefId =
        this.contextMode === 'production'
          ? game.getBuilding(factories[0]!)?.defId
          : undefined;
      const repeatTargets = targetDefId
        ? factories.filter((e) => game.getBuilding(e)?.defId === targetDefId)
        : factories;
      const repeatOn = repeatTargets.every((e) => !!game.getBuilding(e)?.repeat);
      buttons.push({
        action: 'repeat',
        label: repeatOn ? '반복 켜짐' : '반복 꺼짐',
        hotkey: 'Z',
        icon: 'repeat',
        active: repeatOn,
        desc: '선택한 공장의 무한 반복 생산을 켜고 끕니다.',
      });
    }
    if (structures.length) {
      buttons.push({
        action: 'self-destruct',
        label: '자폭',
        hotkey: 'DEL',
        icon: 'selfDestruct',
        active: false,
        desc: '선택한 아군 구조물을 즉시 파괴합니다.',
      });
    }
    if (this.host.mode !== 'none') {
      buttons.push({
        action: 'cancel',
        label: '취소',
        hotkey: 'ESC',
        icon: 'stop',
        active: false,
        desc: '현재 지정 또는 배치 모드를 취소합니다.',
      });
    }
    const orders = this.refs['orders'];
    if (this.hoverAnchor && orders?.contains(this.hoverAnchor)) this.hideTooltip();
    orders!.innerHTML =
      buttons
        .map((btn) => {
          const pressed = [
            'attackMove',
            'patrol',
            'repair',
            'assist',
            'load',
            'unload',
            'rally',
            'repeat',
          ].includes(btn.action)
            ? ` aria-pressed="${btn.active}"`
            : '';
          return `<button class="order-btn ${btn.active ? 'active' : ''}" data-order="${btn.action}" data-tip-order="${btn.action}" aria-describedby="tooltip"${pressed}>
            <span class="order-ico">${iconSVG(btn.icon, 22)}</span>
            <span class="order-label">${btn.label}</span>
            <span class="kbd">${btn.hotkey}</span>
          </button>`;
        })
        .join('') ||
        '<div class="empty-slot"><span class="empty-mark">⌖</span><b>지휘 권한 없음</b><small>부대나 구조물을 선택해 명령을 내리세요</small></div>';
    this.orderTooltips = new Map(buttons.map((b) => [b.action, b.desc]));
  }

  private orderTooltips = new Map<string, string>();

  private refreshModeHint(): void {
    const mode = this.host.mode;
    this.setText('mode-hint', MODE_HINTS[mode]);
    const banner = this.refs['mode-banner'];
    if (!banner) return;
    if (mode === 'none' || mode === 'build') {
      banner.classList.add('hidden');
      banner.innerHTML = '';
      banner.dataset['mode'] = '';
      return;
    }
    const info = MODE_DETAILS[mode];
    const signature = `${mode}`;
    if (banner.dataset['mode'] !== signature) {
      banner.dataset['mode'] = signature;
      banner.innerHTML = `<span class="mode-banner-icon">${iconSVG(info.icon, 18)}</span>
        <div class="mode-banner-copy"><span>명령 모드</span><b>${info.label}</b><small>${info.detail}</small></div>
        <button class="mode-banner-cancel" data-action="cancel">취소 <kbd>ESC</kbd></button>`;
    }
    banner.classList.remove('hidden');
  }

  private refreshControlGroups(): void {
    const ribbon = this.refs['group-ribbon'];
    if (!ribbon) return;
    const counts = this.host.controlGroupCounts();
    const signature = counts.join(',');
    if (signature === this.controlGroupSignature) return;
    this.controlGroupSignature = signature;
    ribbon.classList.toggle('hidden', !counts.some((count) => count > 0));
    const slots = ribbon.querySelectorAll<HTMLElement>('[data-group]');
    for (let index = 0; index < slots.length; index++) {
      const count = counts[index] ?? 0;
      const countText = count > 0 ? String(count) : '';
      if (this.groupCountText[index] === countText) continue;
      this.groupCountText[index] = countText;
      const slot = slots[index]!;
      slot.classList.toggle('assigned', count > 0);
      const label =
        count > 0
          ? `부대 ${index + 1}, 자산 ${count}개. 클릭하면 호출합니다.`
          : `Control group ${index + 1}, empty`;
      slot.setAttribute('aria-label', label);
      slot.title = label;
      const countEl = slot.querySelector<HTMLElement>('.group-count');
      if (countEl) countEl.textContent = countText;
    }
  }

  private refreshPlayers(): void {
    const game = this.game;
    if (!game) return;
    let signature = '';
    for (const p of game.players) {
      signature += `${p.id}:${p.defeated}:${p.name}:${p.team}:${p.color}|`;
    }
    if (signature !== this.lastPlayerSignature) {
      this.lastPlayerSignature = signature;
      this.refs['players']!.innerHTML = game.players
        .map((p) => {
          const color = `#${p.color.toString(16).padStart(6, '0')}`;
          return `<div class="player-row ${p.defeated ? 'dead' : ''} ${p.id === game.localPlayer ? 'self' : ''}" title="${escapeAttr(p.name)}">
            <span class="team-dot" style="--team:${color}"></span>
            <div class="player-identity">
              <span class="player-name"><b class="player-name-text">${escapeText(p.name)}</b>${p.id === game.localPlayer ? '<em>YOU</em>' : ''}${p.isBot ? '<em class="bot">BOT</em>' : ''}</span>
              <span class="player-sub"><span class="player-team">T${p.team + 1}</span><span class="player-army"></span><span class="player-income"></span></span>
            </div>
          </div>`;
        })
        .join('');
      this.playerArmyEls = Array.from(
        this.refs['players']!.querySelectorAll<HTMLElement>('.player-army'),
      );
      this.playerIncomeEls = Array.from(
        this.refs['players']!.querySelectorAll<HTMLElement>('.player-income'),
      );
      this.playerArmyText = [];
      this.playerIncomeText = [];
    }
    for (const p of game.players) {
      const army = this.playerArmyEls[p.id];
      const income = this.playerIncomeEls[p.id];
      if (army) {
        const text = `${p.unitCount}U · ${p.buildingCount}S`;
        if (this.playerArmyText[p.id] !== text) {
          this.playerArmyText[p.id] = text;
          army.textContent = text;
        }
      }
      if (income) {
        const text = `+${p.incomeMass.toFixed(1)} M`;
        if (this.playerIncomeText[p.id] !== text) {
          this.playerIncomeText[p.id] = text;
          income.textContent = text;
        }
      }
    }
  }

  // ── Input callbacks from App/Input ──────────────────────────────────────

  showEntityTooltip(e: Entity, x: number, y: number): void {
    const game = this.game;
    if (!game || !game.isAlive(e)) {
      this.hideTooltip();
      return;
    }
    const local = game.getLocalPlayer();
    const u = game.getUnit(e);
    if (u?.transport) {
      this.hideTooltip();
      return;
    }
    if (local && game.getOwner(e) !== local.id && !game.isVisibleTo(local.id, e)) {
      this.hideTooltip();
      return;
    }
    this.hoverTooltipBaseKey = '';
    this.resourceEls = null;
    const b = game.getBuilding(e);
    if (!u && !b) {
      this.hideTooltip();
      return;
    }
    const def = u ? u.def : BUILDING_DEFS[b!.defId];
    if (!def) {
      this.hideTooltip();
      return;
    }
    this.hoveredTooltipEntity = e;
    this.hoveredTooltipX = x;
    this.hoveredTooltipY = y;
    const h = game.getHealth(e);
    const owner = game.players[u?.player ?? b!.player];
    const color = owner ? `#${owner.color.toString(16).padStart(6, '0')}` : '#e8eef0';
    const role = u ? u.def.role : def.role;
    const level = b ? ` · T${b.def?.tier ?? 1}` : '';
    const tooltip = this.refs['tooltip'];
    // Rebuild only when the entity/owner/definition changes; hit points and
    // construction progress are patched through cached nodes.
    const key = `${e}|${u?.player ?? b!.player ?? -1}|${def.id}`;
    if (key !== this.entityTooltipKey) {
      this.entityTooltipKey = key;
      tooltip!.innerHTML = `
        <div class="tt-head"><span class="tt-icon">${iconSVG(def.icon, 20)}</span><div class="tt-title"><b>${escapeText(def.name)}</b><small><span class="team-dot" style="--team:${color}"></span>${escapeText(owner?.name ?? '')}${level}</small></div></div>
        <div class="tt-role">${escapeText(role)}</div>
        ${
          h
            ? `<div class="tt-hp"><span data-tt-hp-bar style="transform:scaleX(${Math.max(0, Math.min(1, h.hp / Math.max(1, h.maxHp)))})"></span></div><div class="tt-stats"><span data-tt-hp-text>HP ${fmt(h.hp)}/${fmt(h.maxHp)}</span><span data-tt-shield class="${h.shield > 0 ? '' : 'hidden'}">SH ${Math.round(h.shield)}</span></div>`
            : ''
        }
        ${b ? `<div class="tt-stats ${b.active ? 'hidden' : ''}" data-tt-build><span>건설 ${Math.floor(b.progress * 100)}%</span></div>` : ''}
      `;
      this.entityTooltipHpBar = tooltip!.querySelector<HTMLElement>('[data-tt-hp-bar]');
      this.entityTooltipHpText = tooltip!.querySelector<HTMLElement>('[data-tt-hp-text]');
      this.entityTooltipShield = tooltip!.querySelector<HTMLElement>('[data-tt-shield]');
      this.entityTooltipBuild = tooltip!.querySelector<HTMLElement>('[data-tt-build]');
      this.entityTooltipNeedsMeasure = true;
    }
    if (h) {
      if (this.entityTooltipHpBar) {
        this.entityTooltipHpBar.style.transform = `scaleX(${Math.max(0, Math.min(1, h.hp / Math.max(1, h.maxHp)))})`;
      }
      if (this.entityTooltipHpText) {
        const text = `HP ${fmt(h.hp)}/${fmt(h.maxHp)}`;
        if (this.entityTooltipHpText.textContent !== text) this.entityTooltipHpText.textContent = text;
      }
      if (this.entityTooltipShield) {
        const show = h.shield > 0;
        if (this.entityTooltipShield.classList.contains('hidden') === show) {
          this.entityTooltipShield.classList.toggle('hidden', !show);
          this.entityTooltipNeedsMeasure = true;
        }
        if (show) {
          const text = `SH ${Math.round(h.shield)}`;
          if (this.entityTooltipShield.textContent !== text) {
            this.entityTooltipShield.textContent = text;
          }
        }
      }
    }
    if (b && this.entityTooltipBuild) {
      const wasHidden = this.entityTooltipBuild.classList.contains('hidden');
      this.entityTooltipBuild.classList.toggle('hidden', b.active);
      if (wasHidden !== b.active) this.entityTooltipNeedsMeasure = true;
      if (!b.active) {
        const text = `건설 ${Math.floor(b.progress * 100)}%`;
        const span = this.entityTooltipBuild.firstElementChild;
        if (span && span.textContent !== text) span.textContent = text;
      }
    }
    tooltip!.classList.remove('hidden');
    // Measure while visible, then keep the card inside the viewport. Hovering
    // near the dock must not push HP and status data off-screen.
    if (this.entityTooltipNeedsMeasure || this.entityTooltipWidth <= 0) {
      this.entityTooltipWidth = tooltip!.offsetWidth || 272;
      this.entityTooltipHeight = tooltip!.offsetHeight || 120;
      this.entityTooltipNeedsMeasure = false;
    }
    const margin = 12;
    const minTop = 84;
    const cardWidth = this.entityTooltipWidth;
    const cardHeight = this.entityTooltipHeight;
    const left = Math.min(
      Math.max(margin, window.innerWidth - cardWidth - margin),
      Math.max(margin, x + 18),
    );
    let top = y - 16;
    if (top + cardHeight + margin > window.innerHeight) top = y - cardHeight - 16;
    top = Math.max(
      minTop,
      Math.min(top, Math.max(minTop, window.innerHeight - cardHeight - margin)),
    );
    tooltip!.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  hideTooltip(): void {
    this.hoverTooltipBaseKey = '';
    this.resourceEls = null;
    this.tooltipHeight = 0;
    this.hoverAnchor = null;
    this.hoverAnchorRect = null;
    this.entityTooltipKey = '';
    this.hoveredTooltipEntity = 0;
    this.entityTooltipWidth = 0;
    this.entityTooltipHeight = 0;
    this.entityTooltipNeedsMeasure = true;
    this.entityTooltipHpBar = null;
    this.entityTooltipHpText = null;
    this.entityTooltipShield = null;
    this.entityTooltipBuild = null;
    this.refs['tooltip']?.classList.add('hidden');
  }

  setPlacementInfo(defId: string | null, valid = true, reason = ''): void {
    const el = this.refs['placement'];
    if (!el) return;
    if (!defId) {
      el.classList.add('hidden');
      return;
    }
    const def = BUILDING_DEFS[defId];
    if (!def) {
      el.classList.add('hidden');
      return;
    }
    el.classList.toggle('invalid', !valid);
    const signature = `${defId}|${valid}|${reason}`;
    if (signature !== this.placementSignature) {
      this.placementSignature = signature;
      el.innerHTML = `<div class="place-sigil">${iconSVG(def.icon, 26)}</div>
        <div><div class="eyebrow">배치: ${def.category.toUpperCase()}</div><b>${escapeText(def.name)}</b>
        <div class="place-cost">${costHtml(def.cost)} <span>· ${def.buildTime}S</span></div></div>
        <div class="place-status ${valid ? 'ok' : 'bad'}">${valid ? '배치' : escapeText(reason || '불가')}</div>`;
    }
    el.classList.remove('hidden');
  }

  showToast(text: string, color = 'var(--ice)', icon?: string): void {
    if (this.root.classList.contains('hidden')) return;
    const box = this.refs['toasts'];
    const id = ++this.toastSeq;
    const el = document.createElement('div');
    el.className = `toast${color === 'var(--flag)' ? ' alert' : ''}`;
    el.style.setProperty('--toast', color);
    el.dataset['toast'] = String(id);
    const dot = document.createElement('span');
    dot.className = 'toast-beacon';
    const label = document.createElement('b');
    label.textContent = text;
    el.append(dot);
    if (icon) {
      const glyph = document.createElement('span');
      glyph.className = 'toast-icon';
      glyph.innerHTML = iconSVG(icon, 16);
      el.appendChild(glyph);
    }
    el.appendChild(label);
    if (box!.childElementCount >= 6) box!.firstElementChild?.remove();
    box!.appendChild(el);
    window.setTimeout(() => {
      el.classList.add('out');
      window.setTimeout(() => el.remove(), 300);
    }, color === 'var(--flag)' ? 4600 : 3400);
  }

  setPausedView(paused: boolean): void {
    this.refreshPauseButton();
    this.refreshModeHint();
    this.setText('feed-status', paused ? '정지' : '실시간');
    if (paused) {
      const game = this.game;
      const session = game
        ? `<div class="modal-session"><span>로컬 시뮬레이션</span><span>T+${clock(game.timeSeconds)}</span><span>${game.map.width} × ${game.map.height}</span><span>${this.host.backendLabel}</span></div>`
        : '';
      this.showModal(`
        <div class="modal-kicker">시뮬레이션 정지</div>
        <h1 class="modal-title">일시정지</h1>
        <p class="modal-copy">전장이 멈췄습니다. 명령을 내리거나 시점을 옮기려면 재개하세요.</p>
        ${session}
        <div class="modal-actions">
          <button class="wide-btn accent" data-modal-action="resume">지휘 재개 <span>ESC</span></button>
          <button class="wide-btn" data-modal-action="settings">인터페이스 설정 <span>UI</span></button>
          <button class="wide-btn" data-modal-action="manual">야전 교범 <span>F1</span></button>
          <button class="wide-btn" data-modal-action="restart">전장 다시 시작</button>
          <button class="wide-btn danger" data-modal-action="quit">메뉴로 중단</button>
        </div>
      `, '', false);
    } else {
      this.closeModal(false);
    }
  }

  showOnlineSession(): void {
    this.showModal(`
      <div class="modal-kicker">온라인 전장 · 락스텝</div>
      <h1 class="modal-title">세션</h1>
      <p class="modal-copy">락스텝 대전은 한 클라이언트만 일시정지할 수 없습니다. 모든 지휘관에게 시뮬레이션이 계속 진행됩니다. 교범을 보거나 전장을 떠날 수 있습니다.</p>
      <div class="modal-actions">
        <button class="wide-btn accent" data-modal-action="session-close">지휘로 복귀 <span>ESC</span></button>
        <button class="wide-btn" data-modal-action="settings">인터페이스 설정 <span>UI</span></button>
        <button class="wide-btn" data-modal-action="manual">야전 교범 <span>F1</span></button>
        <button class="wide-btn danger" data-modal-action="leave-theater">전장 떠나기</button>
      </div>
    `, '', true);
  }

  private scoreboardMarkup(game: Game): string {
    const local = game.getLocalPlayer();
    const players = [...game.players].sort((a, b) => a.team - b.team || a.id - b.id);
    const active = players.filter((p) => !p.defeated).length;
    const totalAssets = players.reduce((sum, p) => sum + p.unitCount + p.buildingCount, 0);
    let rows = '';
    let lastTeam = -1;
    for (const p of players) {
      if (p.team !== lastTeam) {
        lastTeam = p.team;
        const team = players.filter((member) => member.team === p.team);
        const units = team.reduce((sum, member) => sum + member.unitCount, 0);
        const buildings = team.reduce((sum, member) => sum + member.buildingCount, 0);
        const kills = team.reduce((sum, member) => sum + member.stats.kills, 0);
        const living = team.filter((member) => !member.defeated).length;
        rows += `<tr class="team"><td colspan="7"><div class="result-team"><span>팀 ${p.team + 1}</span><em>생존 ${living}/${team.length} · 유닛 ${units} · 구조물 ${buildings} · 처치 ${kills}</em></div></td></tr>`;
      }
      const color = `#${p.color.toString(16).padStart(6, '0')}`;
      rows += `<tr class="${p.id === local?.id ? 'self' : ''} ${p.defeated ? 'defeated' : ''}">
        <td><span class="team-dot" style="--team:${color}"></span>${escapeText(p.name)}${p.id === local?.id ? ' <em>YOU</em>' : ''}${p.isBot ? ' <em>BOT</em>' : ''}</td>
        <td>T${p.team + 1}</td>
        <td>${p.unitCount}U · ${p.buildingCount}S</td>
        <td>+${p.incomeMass.toFixed(1)} M · +${p.incomeEnergy.toFixed(0)} E</td>
        <td>${p.stats.kills}</td>
        <td>${fmt(p.stats.massGathered)}</td>
        <td><span class="score-status ${p.defeated ? 'out' : 'active'}">${p.defeated ? '탈락' : '진행'}</span></td>
      </tr>`;
    }
    return `<div class="scoreboard-summary">
        <div><span>전장 시계</span><b>T+${clock(game.timeSeconds)}</b></div>
        <div><span>생존 지휘관</span><b>${active} / ${players.length}</b></div>
        <div><span>가동 자산</span><b>${fmt(totalAssets)}</b></div>
        <div><span>구역</span><b>${game.map.width} × ${game.map.height}</b></div>
      </div>
      <div class="result-table-wrap">
        <table class="result-table">
          <thead><tr><th>지휘관</th><th>팀</th><th>전력</th><th>수입</th><th>처치</th><th>질량</th><th>상태</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="scoreboard-note"><span>실시간 전력 텔레메트리</span><span>1초마다 갱신</span></div>`;
  }

  /** Hold a single-player simulation while an opaque reference modal is open. */
  private pauseForReferenceModal(): void {
    if (this.host.isPaused || !this.host.canPauseSimulation()) return;
    this.host.togglePause();
  }

  showScoreboard(): void {
    if (!this.game) return;
    this.pauseForReferenceModal();
    this.showModal(`
      <div class="modal-kicker">전장 텔레메트리</div>
      <h1 class="modal-title">전력 현황</h1>
      <p class="modal-copy">전장의 모든 지휘관에 대한 실시간 집계입니다. 탈락한 지휘관도 경기가 끝날 때까지 목록에 남습니다.</p>
      <div data-scoreboard>${this.scoreboardMarkup(this.game)}</div>
      <div class="modal-actions"><button class="wide-btn accent" data-modal-action="close">현황 닫기</button></div>
    `, 'wide', true);
    this.scoreboardActive = true;
    this.scoreboardTimer = 0;
  }

  private confirmDestructive(kind: 'quit' | 'leave' | 'restart'): void {
    const quit = kind === 'quit';
    const restart = kind === 'restart';
    const action = quit ? 'confirm-quit' : restart ? 'confirm-restart' : 'confirm-leave';
    const title = quit ? '전장을 중단할까요?' : restart ? '전장을 다시 시작할까요?' : '연결을 끊을까요?';
    const copy = quit
      ? '현재 작전이 사라지고 전장이 프로토콜 선택 화면으로 돌아갑니다. 되돌릴 수 없습니다.'
      : restart
        ? '같은 방식, 상대, 시드로 로컬 전장을 다시 시작합니다. 현재 진행 상황이 모두 사라집니다.'
        : '진행 중인 락스텝 작전을 떠날까요? 로컬 시뮬레이션이 끝나며, 다시 참가하려면 새 방이나 초대가 필요합니다.';
    const label = quit ? '메뉴로 중단' : restart ? '전장 다시 시작' : '전장 떠나기';
    this.showModal(`
      <div class="modal-kicker bad">명령 확인</div>
      <h1 class="modal-title">${title}</h1>
      <p class="modal-copy">${copy}</p>
      <div class="modal-actions">
        <button class="wide-btn accent" data-modal-action="confirm-cancel">취소 <span>ESC</span></button>
        <button class="wide-btn danger" data-modal-action="${action}">${label}</button>
      </div>
    `, '', true);
  }

  private openSettingsFromCommandBar(): void {
    if (!this.game || this.game.gameOver) return;
    this.showSettings();
  }

  showSettings(): void {
    // Settings are safe to inspect mid-match; in single-player the match holds
    // behind an opaque modal while no simulation input is accepted.
    this.pauseForReferenceModal();
    this.showModal(`
      <div class="modal-kicker">시스템 // 인터페이스</div>
      <h1 class="modal-title">설정</h1>
      <p class="modal-copy">인터페이스 설정은 즉시 적용되며 이 브라우저에 저장됩니다.</p>
      ${settingsMarkup()}
      <div class="modal-actions settings-actions"><button class="wide-btn accent" data-modal-action="close">설정 닫기</button></div>
    `, 'settings', true);
    syncPreferenceControls(this.modalRoot);
  }

  toggleManual(): void {
    if (this.resultsShown || this.terminalModal) return;
    if (this.modalRoot.querySelector('.modal-manual')) {
      this.closeModal();
      return;
    }
    this.showManual();
  }

  showManual(): void {
    this.pauseForReferenceModal();
    this.showModal(`
      <div class="modal-kicker">야전 교범 · REV 04.2</div>
      <h1 class="modal-title">지휘 교리</h1>
      <div class="manual-panel-body modal-manual">${manualShell('<section><h3>교범 불러오는 중…</h3></section>')}</div>
      <div class="modal-actions"><button class="wide-btn accent" data-modal-action="close">교범 닫기</button></div>
    `, 'wide');
    const load = ++this.manualLoad;
    void import('./manual').then(({ MANUAL_HTML }) => {
      if (load !== this.manualLoad || !this.modalRoot.classList.contains('open')) return;
      const body = this.modalRoot.querySelector<HTMLElement>('[data-manual-content]');
      if (!body) return;
      body.innerHTML = MANUAL_HTML;
      this.manualCleanup = initManual(this.modalRoot) ?? null;
    }).catch((error) => {
      if (load !== this.manualLoad || !this.modalRoot.classList.contains('open')) return;
      const body = this.modalRoot.querySelector<HTMLElement>('[data-manual-content]');
      if (body) body.textContent = '야전 교범을 불러올 수 없습니다. 새로고침 후 다시 시도하세요.';
      console.error('manual load failed', error);
    });
  }

  showMatchStopped(reason: string): void {
    if (!this.game || this.root.classList.contains('hidden')) return;
    if (this.resultsShown || this.terminalModal) return;
    const game = this.game;
    this.showModal(`
      <div class="modal-kicker bad">동기화 오류</div>
      <h1 class="modal-title bad">경기 중단</h1>
      <p class="modal-copy">명령 동기화가 중단되었습니다${reason ? ` (${escapeText(reason)})` : ''}. 전장이 더 이상 결정론적으로 진행될 수 없습니다.</p>
      <div class="modal-session">
        <span>LOCKSTEP</span>
        <span>중단됨</span>
        ${game ? `<span>T+${clock(game.timeSeconds)}</span>` : ''}
        <span>로컬 시계</span>
      </div>
      <div class="modal-actions">
        <button class="wide-btn danger" data-modal-action="confirm-quit">메뉴로 돌아가기</button>
      </div>
    `, '', false, true);
  }

  showConnectionLost(reason: string): void {
    if (!this.game || this.root.classList.contains('hidden')) return;
    if (this.resultsShown || this.terminalModal) return;
    const game = this.game;
    this.showModal(`
      <div class="modal-kicker bad">릴레이 오류</div>
      <h1 class="modal-title bad">연결 끊김</h1>
      <p class="modal-copy">릴레이 연결이 끝났습니다${reason ? ` (${escapeText(reason)})` : ''}. 다른 지휘관과의 명령 동기화가 멈춰 이 전장을 계속할 수 없습니다.</p>
      <div class="modal-session">
        <span>LOCKSTEP</span>
        <span>릴레이 오프라인</span>
        ${game ? `<span>T+${clock(game.timeSeconds)}</span>` : ''}
        <span>WEB TRANSPORT / WS</span>
      </div>
      <div class="modal-actions">
        <button class="wide-btn danger" data-modal-action="confirm-quit">메뉴로 돌아가기</button>
      </div>
    `, '', false, true);
  }

  showDesync(tick: number): void {
    if (!this.game || this.root.classList.contains('hidden')) return;
    if (this.resultsShown || this.terminalModal) return;
    const game = this.game;
    this.showModal(`
      <div class="modal-kicker bad">시뮬레이션 오류</div>
      <h1 class="modal-title bad">동기 불일치</h1>
      <p class="modal-copy">틱 <b>${tick}</b>에서 피어 간 상태가 어긋났습니다. 더 이상의 상태 이탈을 막기 위해 락스텝 세션을 중단했습니다.</p>
      <div class="modal-session">
        <span>로컬 T+${game ? clock(game.timeSeconds) : '00:00'}</span>
        <span>체크섬 ${game?.lastChecksum ? game.lastChecksum.toString(16).toUpperCase() : '없음'}</span>
        <span>세션 중단</span>
      </div>
      <div class="modal-actions">
        <button class="wide-btn danger" data-modal-action="confirm-quit">메뉴로 돌아가기</button>
      </div>
    `, '', false, true);
  }

  showResults(winnerTeam: number): void {
    if (!this.game || this.resultsShown || this.terminalModal) return;
    this.resultsShown = true;
    const game = this.game;
    const local = game.getLocalPlayer();
    const won = local ? local.team === winnerTeam : winnerTeam >= 0;
    const outcome = winnerTeam < 0 ? '' : won ? 'good' : 'bad';
    const title = winnerTeam < 0 ? '무승부' : won ? '전장 확보' : '지휘 상실';
    const kicker = winnerTeam < 0 ? '상호 섬멸' : won ? '작전 완료' : '작전 실패';
    const rows = game.players
      .map((p) => {
        const color = `#${p.color.toString(16).padStart(6, '0')}`;
        return `<tr class="${p.team === winnerTeam ? 'winner' : ''} ${p.id === local?.id ? 'self' : ''} ${p.defeated ? 'defeated' : ''}">
          <td><span class="team-dot" style="--team:${color}"></span>${escapeText(p.name)}${p.id === local?.id ? ' <em>YOU</em>' : ''}${p.isBot ? ' <em>BOT</em>' : ''}</td>
          <td>T${p.team + 1}</td>
          <td>${p.stats.kills}</td>
          <td>${p.stats.unitsBuilt}</td>
          <td>${p.stats.buildingsBuilt}</td>
          <td>${fmt(p.stats.massGathered)}</td>
          <td><span class="score-status ${p.defeated ? 'out' : 'active'}">${p.defeated ? '탈락' : '진행'}</span></td>
        </tr>`;
      })
      .join('');
    const myStats = local?.stats;
    this.showModal(`
      <div class="modal-kicker ${outcome}">${kicker}</div>
      <h1 class="modal-title ${outcome}">${title}</h1>
      <p class="modal-copy">${winnerTeam < 0 ? '모든 지휘 체계가 무너졌습니다.' : `팀 ${winnerTeam + 1}이(가) 전장을 장악했습니다.`}</p>
      <div class="result-summary">
        <div><span>경과 시간</span><b>${clock(game.timeSeconds)}</b></div>
        <div><span>내 처치</span><b>${myStats?.kills ?? 0}</b></div>
        <div><span>생산한 유닛</span><b>${myStats?.unitsBuilt ?? 0}</b></div>
        <div><span>구조물</span><b>${myStats?.buildingsBuilt ?? 0}</b></div>
        <div><span>수집한 질량</span><b>${fmt(myStats?.massGathered ?? 0)}</b></div>
        <div><span>구역</span><b>${game.map.width} × ${game.map.height}</b></div>
      </div>
      <div class="result-table-wrap">
        <table class="result-table"><thead><tr><th>지휘관</th><th>팀</th><th>처치</th><th>유닛</th><th>구조물</th><th>질량</th><th>상태</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      <div class="result-meta">
        <span>시드 <b>${game.map.seed}</b></span>
        <span>지휘관 ${game.players.length}명 · ${game.map.width} × ${game.map.height}</span>
      </div>
      <div class="modal-actions">
        ${this.host.canRematch() ? '<button class="wide-btn accent" data-modal-action="rematch">전장 다시 시작</button>' : ''}
        <button class="wide-btn" data-modal-action="confirm-quit">메뉴로 돌아가기</button>
      </div>
    `, 'result', false, true);
  }

  private hideModalBackground(): void {
    if (this.modalBackgroundHidden) return;
    this.modalBackgroundHidden = true;
    this.modalBackground = [];
    for (const el of [this.root, document.getElementById('menu-root')]) {
      if (!el) continue;
      this.modalBackground.push({
        el,
        aria: el.getAttribute('aria-hidden'),
        inert: el.inert,
      });
      el.setAttribute('aria-hidden', 'true');
      el.inert = true;
    }
  }

  private restoreModalBackground(): void {
    if (!this.modalBackgroundHidden) return;
    this.modalBackgroundHidden = false;
    for (const entry of this.modalBackground) {
      if (entry.aria === null) entry.el.removeAttribute('aria-hidden');
      else entry.el.setAttribute('aria-hidden', entry.aria);
      entry.el.inert = entry.inert;
    }
    this.modalBackground = [];
  }

  private showModal(
    html: string,
    size = '',
    closable = true,
    terminal = false,
  ): void {
    this.terminalModal = terminal;
    this.scoreboardActive = false;
    this.hideTooltip();
    this.setPlacementInfo(null);
    this.manualCleanup?.();
    this.manualCleanup = null;
    if (!this.modalRoot.classList.contains('open')) {
      this.modalReturnFocus =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    this.modalRoot.innerHTML = `<div class="modal-scrim"></div><div class="modal panel ${size}" role="dialog" aria-modal="true" tabindex="-1">
      ${closable ? '<button class="modal-close" data-modal-action="close" aria-label="Close dialog">×</button>' : ''}
      ${html}
    </div>`;
    const modal = this.modalRoot.querySelector<HTMLElement>('.modal');
    const title = modal?.querySelector('.modal-title')?.textContent?.trim();
    const kicker = modal?.querySelector('.modal-kicker')?.textContent?.trim();
    const label = kicker && title ? `${kicker} · ${title}` : title ?? kicker;
    if (modal && label) modal.setAttribute('aria-label', label);
    this.modalRoot.classList.add('open');
    this.hideModalBackground();
    modal?.focus({ preventScroll: true });
  }

  private closeModal(restorePause = true): void {
    this.terminalModal = false;
    this.scoreboardActive = false;
    this.manualCleanup?.();
    this.manualCleanup = null;
    const returnFocus = this.modalReturnFocus;
    this.modalReturnFocus = null;
    this.manualLoad++;
    this.pendingScuttle.length = 0;
    this.modalRoot.classList.remove('open');
    this.modalRoot.innerHTML = '';
    this.restoreModalBackground();
    if (restorePause && this.host.isPaused && !this.resultsShown) {
      this.setPausedView(true);
      // setPausedView captures the now-removed dialog as body focus; carry the
      // original opener through so RESUME lands somewhere meaningful.
      if (returnFocus?.isConnected) this.modalReturnFocus = returnFocus;
      return;
    }
    if (returnFocus?.isConnected && !this.root.classList.contains('hidden')) {
      returnFocus.focus({ preventScroll: true });
    }
  }

  // ── Event wiring ────────────────────────────────────────────────────────

  private selectProductionTab(tab: 'catalog' | 'queue'): void {
    this.productionTab = tab;
    this.lastContextSignature = '';
    this.refreshContext();
    requestAnimationFrame(() => {
      this.refs['context-content']!
        .querySelector<HTMLElement>(`[data-prod-tab="${tab}"]`)
        ?.focus({ preventScroll: true });
    });
  }

  private bindEvents(): void {
    this.root.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>(
        '[data-build],[data-produce],[data-cat],[data-prod-tab],[data-order],[data-cancel-prod],[data-card-key],[data-group],[data-action]',
      );
      if (!target) return;
      if (target.dataset['group'] !== undefined) {
        this.host.recallControlGroup(Number(target.dataset['group']), event.shiftKey);
        return;
      }
      if (target.dataset['prodTab'] === 'catalog' || target.dataset['prodTab'] === 'queue') {
        this.selectProductionTab(target.dataset['prodTab']);
        return;
      }
      if (target.dataset['build']) {
        this.host.startPlacement(target.dataset['build']);
        return;
      }
      if (target.dataset['produce']) {
        const shift = event.shiftKey;
        const count = shift ? 5 : 1;
        const buildings = this.selectedOwn().filter((e) => {
          const b = this.game?.getBuilding(e);
          return b && b.active && !!b.def?.production;
        });
        if (buildings.length) {
          this.host.issue({
            t: 'produce',
            buildings,
            defId: target.dataset['produce'],
            count,
          });
        }
        return;
      }
      if (target.dataset['cat']) {
        this.buildCategory = target.dataset['cat'] as BuildCategoryTab;
        this.lastContextSignature = '';
        this.refreshContext();
        const activeCategory = this.buildCategory;
        requestAnimationFrame(() => {
          this.refs['context-content']!
            .querySelector<HTMLElement>(`[data-cat="${activeCategory}"]`)
            ?.focus({ preventScroll: true });
        });
        return;
      }
      if (target.dataset['cancelProd'] !== undefined) {
        this.host.issue({
          t: 'cancelProduction',
          building: Number(target.dataset['building']),
          index: Number(target.dataset['cancelProd']),
        });
        return;
      }
      if (target.dataset['order']) {
        this.handleOrderAction(target.dataset['order']);
        return;
      }
      if (target.dataset['cardKey'] !== undefined) {
        const info = this.currentGroups().find((g) => g.key === target.dataset['cardKey']);
        if (!info) return;
        this.host.selectGroup(info.ids, event.shiftKey);
        return;
      }
      if (target.dataset['action'] === 'manual') {
        this.showManual();
        return;
      }
      if (target.dataset['action'] === 'scoreboard') {
        this.showScoreboard();
        return;
      }
      if (target.dataset['action']) {
        this.handleOrderAction(target.dataset['action']);
        return;
      }
    });

    this.root.addEventListener('keydown', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-prod-tab]');
      if (!target) return;
      // Leave browser/system shortcuts (e.g. Alt+Left, Ctrl+Arrow) alone.
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowRight' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const current = this.productionTab;
      let next: 'catalog' | 'queue';
      if (event.key === 'Home') next = 'catalog';
      else if (event.key === 'End') next = 'queue';
      else next = current === 'catalog' ? 'queue' : 'catalog';
      this.selectProductionTab(next);
    });

    this.root.addEventListener('dblclick', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-card-key]');
      if (!target) return;
      const info = this.currentGroups().find((g) => g.key === target.dataset['cardKey']);
      if (info?.ids[0] !== undefined) this.host.focusEntity(info.ids[0]);
    });

    this.root.addEventListener('pointermove', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>(
        '[data-tip-def],[data-tip-unit-def],[data-tip-order],[data-tip-resource]',
      );
      if (!target) {
        this.hideTooltip();
        return;
      }
      this.showHoverTooltip(target);
    });
    this.root.addEventListener('pointerleave', () => this.hideTooltip());
    this.root.addEventListener('focusin', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>(
        '[data-tip-def],[data-tip-unit-def],[data-tip-order],[data-tip-resource]',
      );
      if (target) this.showHoverTooltip(target);
    });
    this.root.addEventListener('focusout', () => this.hideTooltip());

    document.getElementById('pause-btn')?.addEventListener('click', () => this.host.togglePause());
    document.getElementById('settings-btn')?.addEventListener('click', () => this.openSettingsFromCommandBar());
    document.getElementById('help-btn')?.addEventListener('click', () => this.showManual());
    const chatForm = this.refs['chat-form'] as HTMLFormElement | undefined;
    const chatInput = this.refs['chat-input'] as HTMLInputElement | undefined;
    chatInput?.addEventListener('compositionstart', () => {
      this.chatComposing = true;
    });
    chatInput?.addEventListener('compositionend', () => {
      this.chatComposing = false;
    });
    chatForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.chatComposing) return;
      const text = chatInput?.value.trim() ?? '';
      if (!text) return;
      if (!this.host.sendChat(text)) {
        this.showToast('릴레이 채팅을 사용할 수 없습니다', 'var(--flag)');
        return;
      }
      if (chatInput) chatInput.value = '';
    });
    chatInput?.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (chatInput.value) chatInput.value = '';
      else chatInput.blur();
    });
    this.root.querySelectorAll<HTMLElement>('[data-mini-camera]').forEach((button) => {
      button.addEventListener('click', () => {
        if (button.dataset['miniCamera'] === 'home') this.host.focusHomeBase();
        else if (button.dataset['miniCamera'] === 'fit') this.host.fitTheater();
      });
    });

    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab') return;
      const modal = this.modalRoot.querySelector<HTMLElement>('.modal');
      if (!modal) return;
      const focusable = Array.from(
        modal.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      if (!focusable.length) {
        event.preventDefault();
        modal.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (active === modal || !(active instanceof Node) || !modal.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === modal)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });

    this.modalRoot.addEventListener('click', (event) => {
      if (onPreferenceClick(event)) return;
      const target = (event.target as HTMLElement).closest<HTMLElement>('[data-modal-action]');
      if (!target) {
        if (
          !this.terminalModal &&
          (event.target as HTMLElement).classList.contains('modal-scrim')
        ) {
          // The pause dialog has no close action; its scrim click is a no-op
          // rather than a destroy/rebuild that loses the return-focus target.
          if (!this.modalRoot.querySelector('[data-modal-action="resume"]')) this.closeModal();
        }
        return;
      }
      const action = target.dataset['modalAction'];
      if (action === 'resume') this.host.togglePause();
      else if (action === 'session-close') this.closeModal(false);
      else if (action === 'leave-theater') this.confirmDestructive('leave');
      else if (action === 'settings') this.showSettings();
      else if (action === 'manual') this.showManual();
      else if (action === 'restart') this.confirmDestructive('restart');
      else if (action === 'quit') this.confirmDestructive('quit');
      else if (action === 'confirm-cancel') this.closeModal();
      else if (action === 'confirm-quit') this.host.quitToMenu();
      else if (action === 'confirm-restart') this.host.restartMatch();
      else if (action === 'confirm-leave') this.host.quitToMenu();
      else if (action === 'confirm-scuttle') {
        const buildings = this.pendingScuttle;
        this.pendingScuttle = [];
        const wasPaused = this.host.isPaused;
        this.closeModal(false);
        if (wasPaused) this.host.togglePause();
        if (buildings.length) this.host.issue({ t: 'selfDestruct', buildings });
      } else if (action === 'rematch') this.host.restartMatch();
      else if (action === 'close') this.closeModal();
    });
  }

  private actionBuildings(game: Game, buildings: Entity[]): Entity[] {
    if (this.contextMode === 'building') return buildings.slice(0, 1);
    if (this.contextMode === 'production') {
      // The panel is rendered from the first active production building, not
      // from selection order. Use that same definition so PAUSE/REPEAT/CLEAR
      // target the structure whose catalog is visible.
      const first = this.contextFactories[0];
      if (!first) return [];
      const defId = game.getBuilding(first)?.defId;
      return buildings.filter((e) => {
        const building = game.getBuilding(e);
        return !!building && building.defId === defId && building.active;
      });
    }
    return buildings;
  }

  private handleOrderAction(action: string): void {
    const game = this.game;
    if (!game) return;
    const sel = this.selectedOwn();
    const units = sel.filter((e) => game.getUnit(e));
    const buildings = this.actionBuildings(
      game,
      sel.filter((e) => game.getBuilding(e)),
    );
    const allBuildings = sel.filter((e) => game.getBuilding(e));
    switch (action) {
      case 'attackMove':
        this.host.startMode('attackMove');
        break;
      case 'patrol':
        this.host.startMode('patrol');
        break;
      case 'stop':
        if (units.length) this.host.issue({ t: 'stop', units });
        break;
      case 'repair':
        this.host.startMode('repair');
        break;
      case 'assist':
        this.host.startMode('assist');
        break;
      case 'load': {
        const transports = units.filter(
          (e) => (game.getUnit(e)?.def.transportCapacity ?? 0) > 0,
        );
        const cargo = units.filter((e) => {
          const u = game.getUnit(e);
          return (
            !!u &&
            !u.transport &&
            !u.def.transportCapacity &&
            u.def.domain === 'ground' &&
            u.def.transportable !== false
          );
        });
        if (transports.length && cargo.length) {
          this.host.issue({ t: 'load', transports, units: cargo });
        } else {
          this.host.startMode('load');
        }
        break;
      }
      case 'unload':
        this.host.startMode('unload');
        break;
      case 'rally':
        this.host.startMode('rally');
        break;
      case 'idle-builders':
        this.host.selectIdleWork('builders');
        break;
      case 'idle-factories':
        this.host.selectIdleWork('factories');
        break;
      case 'expand-overview':
        this.overviewExpanded = true;
        this.lastContextSignature = '';
        this.refreshContext();
        break;
      case 'collapse-overview':
        this.overviewExpanded = false;
        this.lastContextSignature = '';
        this.refreshContext();
        break;
      case 'toggle-work': {
        const builders = units.filter((e) => game.getUnit(e)?.canBuild);
        // Building dossier selects many sites whose individual buttons act on
        // the whole selection. Production panels stay scoped to the displayed
        // facility group, mixed selections use their full building list, and
        // the construction panel pauses only its builders.
        const pausableSource =
          this.contextMode === 'building'
            ? allBuildings
            : this.contextMode === 'build'
              ? []
              : buildings;
        const pausable = pausableSource.filter((e) => {
          const b = game.getBuilding(e);
          return !!b && (!b.active || !!b.def.production);
        });
        if (!builders.length && !pausable.length) break;
        const targetPaused =
          builders.some((e) => !game.getUnit(e)?.workPaused) ||
          pausable.some((e) => !game.getBuilding(e)?.paused);
        const toggleUnits = builders.filter(
          (e) => !!game.getUnit(e)?.workPaused !== targetPaused,
        );
        const toggleBuildings = pausable.filter(
          (e) => !!game.getBuilding(e)?.paused !== targetPaused,
        );
        if (!toggleUnits.length && !toggleBuildings.length) break;
        this.host.issue({
          t: 'toggleWork',
          ...(toggleUnits.length ? { units: toggleUnits } : {}),
          ...(toggleBuildings.length ? { buildings: toggleBuildings } : {}),
        });
        break;
      }
      case 'repeat': {
        const production = buildings.filter((e) => {
          const b = game.getBuilding(e);
          return !!b?.active && !!BUILDING_DEFS[b.defId]?.production;
        });
        if (production.length) {
          const on = !production.every((e) => !!game.getBuilding(e)?.repeat);
          this.host.issue({ t: 'setRepeat', buildings: production, enabled: on });
        }
        break;
      }
      case 'cancel-all-queues': {
        const production = buildings.filter((e) => {
          const b = game.getBuilding(e);
          return !!b?.active && !!BUILDING_DEFS[b.defId]?.production;
        });
        if (production.length) {
          this.host.issue({ t: 'clearProduction', buildings: production });
        }
        break;
      }
      case 'toggle-operators':
        this.operatorsCollapsed = !this.operatorsCollapsed;
        this.refs['operators-panel']!.classList.toggle('collapsed', this.operatorsCollapsed);
        this.refs['operators-toggle']!.textContent = this.operatorsCollapsed ? '+' : '−';
        this.refs['operators-panel']!
          .querySelector<HTMLElement>('[data-action="toggle-operators"]')
          ?.setAttribute('aria-expanded', String(!this.operatorsCollapsed));
        break;
      case 'self-destruct':
        if (allBuildings.length) this.confirmSelfDestruct();
        break;
      case 'cancel':
        this.host.cancelMode();
        break;
      default:
        break;
    }
  }

  private showHoverTooltip(target: HTMLElement): void {
    const tooltip = this.refs['tooltip'];
    const resource = target.dataset['tipResource'];
    const local = this.game?.getLocalPlayer();
    // Structure depends on which definition/order is hovered; resource totals
    // update through cached nodes so hovering a resource block does not
    // rebuild markup or force layout on every pointermove.
    const orderLabel = target.dataset['tipOrder']
      ? target.querySelector('.order-label')?.textContent ?? ''
      : '';
    const baseKey = resource
      ? `res:${resource}`
      : `${target.dataset['tipDef'] ?? ''}|${target.dataset['tipUnitDef'] ?? ''}|${
          target.dataset['tipOrder'] ?? ''
        }|${target.dataset['tipUnitTime'] ?? ''}|${orderLabel}`;
    let rebuilt = false;
    if (baseKey !== this.hoverTooltipBaseKey) {
      this.hoverTooltipBaseKey = baseKey;
      this.hoveredTooltipEntity = 0;
      this.entityTooltipKey = '';
      this.resourceEls = null;
      let html = '';
      if (resource) {
        const isMass = resource === 'mass';
        html = `<div class="tt-head"><span class="tt-icon">${iconSVG(resource, 20)}</span><div class="tt-title"><b>${isMass ? '질량' : '에너지'}</b><small data-tt-res-note></small></div></div>
          <div class="tt-resource-total"><b data-tt-res-value></b><span data-tt-res-cap></span><em data-tt-res-pct></em></div>
          <div class="tt-hp ${resource}"><span data-tt-res-bar></span></div>
          <div class="tt-resource-flow">
            <span>수입</span><b data-tt-res-income class="good"></b>
            <span>소모</span><b data-tt-res-drain></b>
            <span>NET</span><b data-tt-res-net></b>
          </div>
          <p class="tt-desc">${isMass ? '질량 추출기와 제조기가 비축량을 채웁니다. 건설, 생산, 수리는 같은 질량 풀을 공유합니다.' : '발전기가 전력망을 채웁니다. 건설, 생산, 수리가 계속 전력을 쓰며, 비축 보호 장치가 전체 고갈을 막습니다.'}</p>`;
      } else if (target.dataset['tipDef']) {
        const def = BUILDING_DEFS[target.dataset['tipDef']];
        if (!def) {
          this.hideTooltip();
          return;
        }
        const abilities = this.structureAbilityStats(def)
          .map(([label, value]) => `<span>${label} ${value}</span>`)
          .join('');
        html = `<div class="tt-head"><span class="tt-icon">${iconSVG(def.icon, 20)}</span><div class="tt-title"><b>${escapeText(def.name)}</b><small>${def.category.toUpperCase()} · T${def.tier}</small></div></div>
          <div class="tt-role">${escapeText(def.role)}</div><p class="tt-desc">${escapeText(def.desc)}</p>
          <div class="tt-stats tt-cost"><span>${costHtml(def.cost)}</span><span>${def.buildTime}초</span><span>${FOOTPRINTS[def.footprint].length} 헥스</span><span>HP ${def.hp}</span>${abilities}</div>`;
      } else if (target.dataset['tipUnitDef']) {
        const def = UNIT_DEFS[target.dataset['tipUnitDef']];
        if (!def) {
          this.hideTooltip();
          return;
        }
        const tipSeconds = Number(target.dataset['tipUnitTime']);
        const timeLabel =
          target.dataset['tipUnitTime'] && Number.isFinite(tipSeconds)
            ? `~${Math.max(1, Math.ceil(tipSeconds))}S`
            : `${def.buildTime}S`;
        html = `<div class="tt-head"><span class="tt-icon">${iconSVG(def.icon, 20)}</span><div class="tt-title"><b>${escapeText(def.name)}</b><small>티어 ${def.tier} · ${domainLabel(def.domain)}</small></div></div>
          <div class="tt-role">${escapeText(def.role)}</div><p class="tt-desc">${escapeText(def.desc)}</p>
          <div class="tt-stats tt-cost"><span>${costHtml(def.cost)}</span><span>${timeLabel}</span><span>${def.hexFootprint ?? 1} 헥스</span><span>HP ${def.hp}</span><span>무장 ${def.weapons.length}</span>${def.transportCapacity ? `<span>적재 ${def.transportCapacity}</span>` : ''}</div>`;
      } else if (target.dataset['tipOrder']) {
        const icon = target.querySelector('.order-ico')?.innerHTML ?? '';
        html = `<div class="tt-head">${icon ? `<span class="tt-icon">${icon}</span>` : ''}<div class="tt-title"><b>${escapeText(target.querySelector('.order-label')?.textContent ?? '')}</b><small>${target.querySelector('.kbd')?.textContent ?? ''}</small></div></div><p class="tt-desc">${escapeText(this.orderTooltips.get(target.dataset['tipOrder']) ?? '')}</p>`;
      }
      if (!html) {
        this.hideTooltip();
        return;
      }
      tooltip!.innerHTML = html;
      this.entityTooltipKey = '';
      if (resource) {
        this.resourceEls = {
          note: tooltip!.querySelector<HTMLElement>('[data-tt-res-note]'),
          value: tooltip!.querySelector<HTMLElement>('[data-tt-res-value]'),
          cap: tooltip!.querySelector<HTMLElement>('[data-tt-res-cap]'),
          pct: tooltip!.querySelector<HTMLElement>('[data-tt-res-pct]'),
          bar: tooltip!.querySelector<HTMLElement>('[data-tt-res-bar]'),
          income: tooltip!.querySelector<HTMLElement>('[data-tt-res-income]'),
          drain: tooltip!.querySelector<HTMLElement>('[data-tt-res-drain]'),
          net: tooltip!.querySelector<HTMLElement>('[data-tt-res-net]'),
        };
      }
      rebuilt = true;
    }
    if (resource && local) {
      const isMass = resource === 'mass';
      const value = isMass ? local.mass : local.energy;
      const cap = Math.max(1, isMass ? local.massCap : local.energyCap);
      const income = isMass ? local.incomeMass : local.incomeEnergy;
      const drain = isMass ? local.massDrain : local.energyDrain;
      const net = income - drain;
      const pct = Math.max(0, Math.min(100, Math.round((value / cap) * 100)));
      const drainText = drain < 0.05 ? '0.0' : rate(drain, false);
      const netText = Math.abs(net) < 0.05 ? '0.0' : rate(net, net > 0);
      const els = this.resourceEls;
      if (els) {
        if (els.note) els.note.textContent = `연속 흐름 · ${pct}% 저장`;
        if (els.value) els.value.textContent = fmt(value);
        if (els.cap) els.cap.textContent = `/ ${fmt(cap)}`;
        if (els.pct) els.pct.textContent = `${pct}%`;
        if (els.bar) els.bar.style.transform = `scaleX(${value / cap})`;
        if (els.income) els.income.textContent = rate(income, true);
        if (els.drain) {
          els.drain.textContent = drainText;
          els.drain.className = drain < 0.05 ? '' : 'bad';
        }
        if (els.net) {
          els.net.textContent = netText;
          els.net.className = Math.abs(net) < 0.05 ? '' : net >= 0 ? 'good' : 'bad';
        }
      }
    }
    if (rebuilt) {
      // .hidden is display:none, so measure only after revealing the card.
      tooltip!.classList.remove('hidden');
      this.tooltipHeight = tooltip!.offsetHeight || 120;
      this.tooltipWidth = tooltip!.offsetWidth || 272;
    }
    tooltip!.classList.remove('hidden');
    const tw = this.tooltipWidth || 272;
    const margin = 12;
    if (target !== this.hoverAnchor || !this.hoverAnchorRect) {
      this.hoverAnchor = target;
      this.hoverAnchorRect = target.getBoundingClientRect();
      this.hoverRailRight =
        target.closest<HTMLElement>('.left-column')?.getBoundingClientRect().right ?? 0;
      this.hoverInTopbar = !!target.closest<HTMLElement>('.topbar');
    }
    const rect = this.hoverAnchorRect;
    const banner = this.refs['mode-banner'];
    const bannerBottom =
      banner && !banner.classList.contains('hidden')
        ? banner.getBoundingClientRect().bottom + 8
        : 0;
    const minTop = Math.max(84, bannerBottom);
    const maxTop = Math.max(minTop, window.innerHeight - this.tooltipHeight - margin);
    const roomRight = window.innerWidth - rect.right - margin;
    const roomLeft = rect.left - margin;
    let left: number;
    let top: number;
    if (this.hoverInTopbar) {
      left = Math.max(margin, Math.min(window.innerWidth - tw - margin, rect.left + rect.width / 2 - tw / 2));
      top = Math.max(minTop, rect.bottom + 10);
    } else if (rect.top > window.innerHeight - 220) {
      left = Math.max(margin, Math.min(window.innerWidth - tw - margin, rect.left + rect.width / 2 - tw / 2));
      top = Math.max(minTop, rect.top - this.tooltipHeight - 10);
    } else if (this.hoverRailRight > 0 && this.hoverRailRight + tw + 12 <= window.innerWidth) {
      left = this.hoverRailRight + 12;
      top = Math.max(minTop, Math.min(maxTop, rect.top));
    } else if (roomRight >= tw) {
      left = rect.right + 10;
      top = Math.max(minTop, Math.min(maxTop, rect.top));
    } else if (roomLeft >= tw) {
      left = rect.left - tw - 10;
      top = Math.max(minTop, Math.min(maxTop, rect.top));
    } else {
      left = Math.max(margin, Math.min(window.innerWidth - tw - margin, rect.left + rect.width / 2 - tw / 2));
      top = Math.max(minTop, Math.min(maxTop, rect.top - this.tooltipHeight - 10));
    }
    tooltip!.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

}
