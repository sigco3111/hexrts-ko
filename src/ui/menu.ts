import type { App, SkirmishOptions } from '../app';
import { randomSeed } from '../core/rng';
import type { Difficulty } from '../sim/types';
import { defaultRelayUrl, normalizeRelayUrl } from '../net/transport';
import type { NetSnapshot } from '../net/client';
import {
  DEFAULT_INPUT_DELAY,
  isMode,
  MATCH_MODES,
  PROTOCOL_VERSION,
  type ChatLine,
  type MatchMode,
  type RoomSummary,
  type RoomView,
} from '../net/protocol';
import { mapDimensions } from '../sim/matchMeta';
import { escapeAttr, escapeText } from './html';
import { iconSVG } from './icons';
import { initManual, manualShell } from './manualView';
import { cancelMapPreview } from './mapPreviewLifecycle';
import { onPreferenceClick, settingsMarkup, syncPreferenceControls } from './preferences';

function isRelayEndpoint(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
      parsed.hostname.length > 0 &&
      parsed.hash === '' &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

const EMBLEM = `<svg viewBox="0 0 600 600" fill="none" aria-hidden="true">
  <circle cx="300" cy="300" r="274" stroke="currentColor" stroke-width="0.8" stroke-dasharray="2 11" opacity=".7"/>
  <circle cx="300" cy="300" r="238" stroke="currentColor" stroke-width="1"/>
  <circle cx="300" cy="300" r="202" stroke="currentColor" stroke-width="0.7" stroke-dasharray="1 7" opacity=".8"/>
  <path d="M300 8 V78 M300 522 V592 M8 300 H78 M522 300 H592" stroke="currentColor" stroke-width="1"/>
  <path d="M74 74 L126 126 M526 74 L474 126 M74 526 L126 474 M526 526 L474 474" stroke="currentColor" stroke-width="0.9" opacity=".7"/>
  <path d="M154 300 C154 218 222 154 300 154 C378 154 446 218 446 300 C446 382 378 446 300 446 C222 446 154 382 154 300 Z" stroke="currentColor" stroke-width="0.8" opacity=".55"/>
  <path d="M186 330 C186 260 236 206 300 206 C364 206 414 260 414 330 C414 400 364 450 300 450 C236 450 186 400 186 330 Z" stroke="currentColor" stroke-width="0.7" stroke-dasharray="4 5" opacity=".75"/>
  <path d="M226 356 C226 314 258 272 300 272 C342 272 374 314 374 356 C374 398 342 430 300 430 C258 430 226 398 226 356 Z" stroke="currentColor" stroke-width="0.7" opacity=".5"/>
  <g opacity=".45">
    <path d="M300 118 L376 162 L376 250 L300 294 L224 250 L224 162 Z" stroke="currentColor" stroke-width="0.8"/>
    <path d="M300 306 L376 350 L376 438 L300 482 L224 438 L224 350 Z" stroke="currentColor" stroke-width="0.8"/>
    <path d="M188 212 L264 256 L264 344 L188 388 L112 344 L112 256 Z" stroke="currentColor" stroke-width="0.7" stroke-dasharray="3 6"/>
    <path d="M412 212 L488 256 L488 344 L412 388 L336 344 L336 256 Z" stroke="currentColor" stroke-width="0.7" stroke-dasharray="3 6"/>
  </g>
  <g opacity=".9">
    <path d="M272 262 H328 L340 292 L332 334 H268 L260 292 Z" stroke="currentColor" stroke-width="2"/>
    <path d="M280 334 V386 M320 334 V386 M280 386 L272 404 M320 386 L328 404" stroke="currentColor" stroke-width="2"/>
    <path d="M260 278 L232 268 M340 278 L368 268" stroke="currentColor" stroke-width="2"/>
    <circle cx="300" cy="300" r="10" stroke="currentColor" stroke-width="2"/>
    <path d="M300 244 V218" stroke="currentColor" stroke-width="1.4"/>
    <circle cx="300" cy="214" r="4" stroke="currentColor" stroke-width="1.4"/>
  </g>
  <circle cx="300" cy="300" r="4" fill="currentColor"/>
  <circle cx="300" cy="26" r="3" fill="currentColor"/>
  <circle cx="574" cy="300" r="3" fill="currentColor"/>
  <circle cx="300" cy="574" r="3" fill="currentColor"/>
  <circle cx="26" cy="300" r="3" fill="currentColor"/>
</svg>`;

const MODE_LABELS: Record<Difficulty, string> = {
  easy: '사관생도',
  normal: '베테랑',
  hard: '정예',
};

const DIFFICULTY_NOTES: Record<Difficulty, string> = {
  easy: '여유로운 경제와 너그러운 봇 압박. 첫 전투에 추천합니다.',
  normal: '표준 속도: 봇이 지체 없이 확장하고 정찰하며 지도를 다툽니다.',
  hard: '공격적인 생산과 이른 공세. 여러 전선에서 지속적인 압박이 이어집니다.',
};

export function parseSeedInput(text: string): number | undefined {
  const trimmed = text.trim();
  // Accept only plain decimal digits: Number('0x10') and Number('1e3') would
  // otherwise silently reinterpret text the player did not type as a seed.
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (value > 0xffffffff) return undefined;
  return value;
}

const SHELL = `
<div class="menu-hex-field"></div>
<div class="menu-frame">
  <div class="menu-topline">
    <div class="signal"><span class="signal-dot"></span> 현장 측량 연결 활성</div>
    <div>시트 01 // 지휘 표지 // REV 04.2</div>
    <div class="menu-topline-tail">
      <span id="menu-renderer">렌더러 점검</span>
      <button class="menu-settings-btn" data-menu="settings" aria-label="인터페이스 설정" title="인터페이스 설정">${iconSVG('settings', 16)}</button>
    </div>
  </div>
  <div class="menu-mobile-brand"><b>VECTOR <em>헥스</em></b><span>야전 지휘 시스템</span></div>
  <div class="menu-body">
    <div class="menu-left">
      <div class="menu-emblem">${EMBLEM}</div>
      <h1 class="game-title">벡터<span class="outline">헥스</span></h1>
      <p class="menu-tagline">
        2.8미터 칸으로 이루어진 헥스 격자 위에서 연속 흐름 전쟁 경제를 지휘하세요. 전장을 정찰하고, 추출기와 발전기를 세우고, 다리를 건너 지상, 공중, 해상 전력을 밀어붙이세요.
      </p>
      <div class="menu-specs">
        <div class="menu-spec"><span>격자</span><b>육각 · <em>2.8 m</em></b></div>
        <div class="menu-spec"><span>시뮬</span><b>결정론적 · <em>30 Hz</em></b></div>
        <div class="menu-spec"><span>그래픽</span><b id="menu-api">WEBGPU</b></div>
        <div class="menu-spec"><span>경제</span><b>질량 · <em>에너지</em></b></div>
      </div>
    </div>
    <div class="menu-panel" id="menu-panel"></div>
  </div>
  <div class="menu-footer">
    <span>© 2187 벡터 프런티어 당국 // 측량 관제</span>
    <span class="accent">구역 지도 01 // 싱글플레이 + 락스텝</span>
  </div>
</div>
`;

export class Menu {
  private app: App;
  private root: HTMLElement;
  private panel: HTMLElement;
  private callsign = '지휘관';
  private difficulty: Difficulty = 'normal';
  private teamMode: MatchMode = '1v1';
  private seedText = '';
  private serverUrl = defaultRelayUrl();
  private mpMode: MatchMode = '1v1';
  private mpDifficulty: Difficulty = 'normal';
  private mpSeedText = '';
  private roomName = '';
  private netPoll: number | null = null;
  private netRevision = -1;
  private netChatRevision = -1;
  private view: 'main' | 'skirmish' | 'multiplayer' | 'manual' | 'settings' = 'main';
  private settingsReturnView: 'main' | 'skirmish' | 'multiplayer' | 'manual' = 'main';
  private previewSeed = randomSeed();
  private previewVersion = 0;
  private previewTimer = 0;
  private previewSignature = '';
  private lobbyChatDraft = '';
  private lobbyChatSignature: string | null = null;
  private lobbyChatAtBottom = true;
  private lobbyChatRendered: ChatLine[] = [];
  private composing = false;
  private lobbyPreviewVersion = 0;
  private lobbyPreviewSignature = '';
  private lobbyStructure = '';
  private browserSignature = '';
  private skirmishTeamMode: MatchMode | null = null;
  private skirmishRefs: {
    seedInput: HTMLInputElement;
    seedError: HTMLElement | null;
    deploy: HTMLButtonElement | null;
    previewSeed: HTMLElement | null;
    previewMeta: HTMLElement | null;
    formatCount: HTMLElement | null;
    formatHint: HTMLElement | null;
    difficultyLabel: HTMLElement | null;
    difficultyHint: HTMLElement | null;
    teamSeg: HTMLElement | null;
    difficultySeg: HTMLElement | null;
    coords: HTMLElement | null;
    note: HTMLElement | null;
    dims: HTMLElement | null;
    format: HTMLElement | null;
    opposition: HTMLElement | null;
    commanders: HTMLElement | null;
  } | null = null;
  private lobbyRefs: {
    players: HTMLElement | null;
    readinessCount: HTMLElement | null;
    readinessBar: HTMLElement | null;
    readinessNote: HTMLElement | null;
    readyBtn: HTMLButtonElement | null;
    startBtn: HTMLButtonElement | null;
  } | null = null;
  private manualCleanup: (() => void) | null = null;
  private manualLoad = 0;

  constructor(app: App) {
    this.app = app;
    const root = document.getElementById('menu-root');
    if (!root) throw new Error('#menu-root missing');
    this.root = root;
    this.root.dataset['view'] = 'main';
    this.root.innerHTML = SHELL;
    const panel = document.getElementById('menu-panel');
    if (!panel) throw new Error('menu panel missing');
    this.panel = panel;
    this.panel.addEventListener('compositionstart', () => {
      this.composing = true;
    }, true);
    this.panel.addEventListener('compositionend', () => {
      this.composing = false;
    }, true);
    this.panel.addEventListener('focusout', () => {
      this.composing = false;
    }, true);
    const api = document.getElementById('menu-api');
    if (api) api.textContent = typeof navigator !== 'undefined' && 'gpu' in navigator ? 'WEBGPU' : 'WEBGL2';
    const probe = document.getElementById('menu-renderer');
    if (probe) probe.textContent = '렌더러 점검 // 시스템 준비 완료';
    try {
      const saved = localStorage.getItem('hexrts.callsign');
      if (saved) this.callsign = saved;
      const savedRelay = localStorage.getItem('hexrts.relayUrl');
      if (savedRelay?.trim()) this.serverUrl = savedRelay.trim();
      const prefs = JSON.parse(localStorage.getItem('hexrts.prefs') ?? '{}') as {
        teamMode?: unknown;
        difficulty?: unknown;
      };
      if (isMode(prefs.teamMode)) this.teamMode = prefs.teamMode;
      if (prefs.difficulty === 'easy' || prefs.difficulty === 'normal' || prefs.difficulty === 'hard') {
        this.difficulty = prefs.difficulty;
      }
    } catch {
      // Storage is optional.
    }
    this.root.addEventListener('click', (event) => this.onClick(event));
    this.root.addEventListener('input', (event) => {
      const input = event.target;
      if (input instanceof HTMLInputElement && input.id === 'lobby-chat-input') {
        this.lobbyChatDraft = input.value;
      }
      if (input instanceof HTMLInputElement && input.id === 'server-input') {
        document.getElementById('relay-endpoint-error')?.classList.add('hidden');
        input.removeAttribute('aria-invalid');
      }
      this.syncFormValues();
    });
    this.root.addEventListener('submit', (event) => this.onSubmit(event));
    this.root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.isComposing || this.composing) return;
      const target = event.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (target instanceof HTMLInputElement && target.id === 'lobby-chat-input') {
        if (target.value) {
          target.value = '';
          this.lobbyChatDraft = '';
        } else {
          target.blur();
        }
        return;
      }
      // Escape in any other field cancels that edit; it must not abandon the
      // whole deployment or server-browser view.
      target.blur();
    });
    window.addEventListener('keydown', (event) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        this.composing ||
        this.root.classList.contains('hidden') ||
        this.view === 'main'
      ) {
        return;
      }
      if (this.view === 'settings') {
        event.preventDefault();
        this.closeSettings();
        return;
      }
      // Escape must not silently abandon a live lobby; the host/guest has an
      // explicit leave action for that. From a nested view, return to the
      // lobby instead of dropping to the main menu while still seated.
      const room = this.app.netSnapshot()?.room;
      if (room) {
        if (this.view === 'multiplayer') return;
        event.preventDefault();
        this.showMultiplayer();
        return;
      }
      event.preventDefault();
      if (this.view === 'multiplayer') this.closeRelaySession();
      this.showMain();
    });
  }

  showMain(): void {
    const previousView = this.view;
    this.view = 'main';
    this.composing = false;
    this.clearManual();
    this.skirmishRefs = null;
    this.skirmishTeamMode = null;
    this.lobbyRefs = null;
    this.lobbyStructure = '';
    this.browserSignature = '';
    this.lobbyPreviewSignature = '';
    this.cancelPreviewWork();
    this.root.dataset['view'] = 'main';
    this.root.scrollLeft = 0;
    this.root.scrollTop = 0;
    this.root.querySelector<HTMLElement>('.menu-frame')?.scrollTo(0, 0);
    this.stopNetPoll();
    this.root.classList.remove('hidden');
    this.panel.innerHTML = `
      <div class="menu-panel-head"><h2>목차</h2><span>시트 목차</span></div>
      <div class="mode-list">
        <button class="mode-btn" data-menu="skirmish">
          <span class="mode-index">01</span>
          <span class="mode-icon">${iconSVG('commander', 30)}</span>
          <span class="mode-copy"><b>소규모 교전</b><small>모듈형 AI를 상대로 한 로컬 결정론적 시뮬레이션. 1대1, 2대2 협동, 4대4, 12대12.</small></span>
          <span class="mode-state">로컬</span>
          <span class="mode-arrow">→</span>
        </button>
        <button class="mode-btn" data-menu="multiplayer">
          <span class="mode-index">02</span>
          <span class="mode-icon">${iconSVG('network', 30)}</span>
          <span class="mode-copy"><b>멀티플레이</b><small>최대 24명 지휘관을 위한 락스텝 명령 릴레이. 협동, 팀전, 봇, 결정론적 WebSocket 릴레이.</small></span>
          <span class="mode-state">릴레이</span>
          <span class="mode-arrow">→</span>
        </button>
        <button class="mode-btn" data-menu="manual">
          <span class="mode-index">03</span>
          <span class="mode-icon">${iconSVG('manual', 30)}</span>
          <span class="mode-copy"><b>야전 교범</b><small>조작, 경제 교리, 영역, 네트워크 안내.</small></span>
          <span class="mode-state">기록</span>
          <span class="mode-arrow">→</span>
        </button>
      </div>
      <div class="mode-footnote">
        <span><i class="signal-dot"></i> 측량 준비 완료</span>
        <span>구역 지도 // 텔레메트리 없음</span>
      </div>
      <div class="menu-version">
        <span>지휘 빌드 / 0.2.0</span>
        <span>로컬 시뮬 · 30 Hz · 24 슬롯</span>
      </div>
    `;
    this.animatePanel();
    this.focusPanelHeading(previousView);
  }

  private animatePanel(): void {
    const panel = this.panel;
    panel.classList.remove('view-enter');
    void panel.offsetWidth;
    panel.classList.add('view-enter');
  }

  /**
   * Move focus to the new panel heading after a view swap so the next Tab
   * starts inside the sheet and screen readers announce the section.
   */
  private focusPanelHeading(previousView: string): void {
    if (previousView === this.view) return;
    const heading = this.panel.querySelector<HTMLElement>('.menu-panel-head h2');
    const target = heading ?? this.panel;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  private clearManual(): void {
    this.manualCleanup?.();
    this.manualCleanup = null;
  }

  /** Cancel preview timers and worker work when a preview leaves the screen. */
  private cancelPreviewWork(): void {
    this.previewVersion++;
    this.lobbyPreviewVersion++;
    if (this.previewTimer) {
      window.clearTimeout(this.previewTimer);
      this.previewTimer = 0;
    }
    cancelMapPreview();
  }

  hide(): void {
    this.composing = false;
    this.stopNetPoll();
    this.clearManual();
    this.cancelPreviewWork();
    this.root.classList.add('hidden');
  }

  private showMultiplayerUnavailable(): void {
    if (document.getElementById('mp-unavailable')) return;
    const overlay = document.createElement('div');
    overlay.id = 'mp-unavailable';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'mp-unavailable-title');
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.65);padding:16px;';
    overlay.innerHTML = `
      <div style="max-width:460px;width:100%;background:#14181f;color:#e8ecf2;border:1px solid #3a4658;border-radius:10px;padding:22px;font-size:14px;line-height:1.6;box-shadow:0 10px 40px rgba(0,0,0,.6);">
        <h2 id="mp-unavailable-title" style="margin:0 0 10px;font-size:18px;">멀티플레이는 이 페이지에서 사용할 수 없습니다</h2>
        <p style="margin:0 0 8px;">멀티플레이는 WebSocket 릴레이 서버가 따로 실행되어 있어야 동작합니다. 이 한글판은 GitHub Pages(정적 호스팅)로 배포되어 있어서 릴레이 서버가 없고, 서버를 둘 수도 없습니다.</p>
        <ul style="margin:0 0 10px;padding-left:20px;">
          <li>접속할 공개 릴레이 주소가 제공되지 않습니다.</li>
          <li>직접 릴레이 서버를 실행하는 방법은 원작 저장소(README)를 참고하세요.</li>
          <li>지금은 <b>소규모 교전</b>(AI 상대 솔로 플레이)만 이용할 수 있습니다.</li>
        </ul>
        <div style="text-align:right;"><button type="button" id="mp-unavailable-ok" class="wide-btn accent">확인</button></div>
      </div>`;
    const close = (): void => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    const ok = overlay.querySelector<HTMLButtonElement>('#mp-unavailable-ok');
    ok?.addEventListener('click', close);
    ok?.focus();
  }

  private onClick(event: MouseEvent): void {
    if (onPreferenceClick(event)) return;
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-menu]');
    if (!target) return;
    const action = target.dataset['menu'];
    if (action === 'settings') this.showSettings();
    else if (action === 'settings-close') this.closeSettings();
    else if (action === 'skirmish') this.showSkirmish();
    else if (action === 'multiplayer') this.showMultiplayerUnavailable();
    else if (action === 'manual') {
      this.showManual();
    } else if (action === 'back') {
      this.showMain();
    } else if (action === 'team') {
      if (isMode(target.dataset['value'])) this.teamMode = target.dataset['value'];
      this.savePreferences();
      this.showSkirmish();
      requestAnimationFrame(() => {
        this.panel
          .querySelector<HTMLElement>(`[data-menu="team"][data-value="${this.teamMode}"]`)
          ?.focus({ preventScroll: true });
      });
    } else if (action === 'difficulty') {
      const value = target.dataset['value'];
      if (value === 'easy' || value === 'normal' || value === 'hard') this.difficulty = value;
      this.savePreferences();
      this.showSkirmish();
      requestAnimationFrame(() => {
        this.panel
          .querySelector<HTMLElement>(`[data-menu="difficulty"][data-value="${this.difficulty}"]`)
          ?.focus({ preventScroll: true });
      });
    } else if (action === 'deploy') {
      this.syncFormValues();
      if (this.seedText.trim() && parseSeedInput(this.seedText) === undefined) {
        this.refreshPreviewValidity();
        return;
      }
      const seed = parseSeedInput(this.seedText) ?? this.previewSeed;
      this.savePreferences();
      try {
        localStorage.setItem('hexrts.callsign', this.callsign);
      } catch {
        // Optional.
      }
      const options: SkirmishOptions = {
        callsign: this.callsign,
        teamMode: this.teamMode,
        difficulty: this.difficulty,
        seed,
      };
      void this.app.startSkirmish(options);
    } else if (action === 'manual-close') {
        this.showMain();
    } else if (action === 'mp-connect') {
      this.connectRelay();
    } else if (action === 'mp-create') {
      this.resetLobbyChatState();
      this.createRoom();
    } else if (action === 'mp-join') {
      this.resetLobbyChatState();
      this.joinRoom(target.dataset['room'] ?? '');
    } else if (action === 'mp-leave') {
      this.resetLobbyChatState();
      this.app.leaveOnlineRoom();
      this.netRevision = -1;
      this.refreshMultiplayer(true);
    } else if (action === 'mp-ready') {
      this.toggleReady();
    } else if (action === 'mp-start') {
      this.app.startOnlineRoom();
    } else if (action === 'mp-refresh') {
      this.app.requestOnlineRooms();
    } else if (action === 'mp-copy') {
      void this.copyText(target.dataset['room'] ?? '', target);
    } else if (action === 'mp-disconnect') {
      this.resetLobbyChatState();
      this.app.disconnectRelay();
      this.netRevision = -1;
      this.refreshMultiplayer(true);
    } else if (action === 'mp-mode') {
      if (isMode(target.dataset['value'])) this.mpMode = target.dataset['value'];
      this.refreshMultiplayer(true);
    } else if (action === 'sk-seed') {
      this.seedText = String(randomSeed());
      const input = document.getElementById('seed-input') as HTMLInputElement | null;
      if (input) input.value = this.seedText;
      this.refreshPreviewValidity();
      this.scheduleMapPreview(0);
    } else if (action === 'mp-seed') {
      this.mpSeedText = String(randomSeed());
      const input = document.getElementById('mp-seed') as HTMLInputElement | null;
      if (input) input.value = this.mpSeedText;
      this.refreshMpSeedValidity();
    } else if (action === 'mp-difficulty') {
      const value = target.dataset['value'];
      if (value === 'easy' || value === 'normal' || value === 'hard') this.mpDifficulty = value;
      this.refreshMultiplayer(true);
    } else if (action === 'mp-reset-url') {
      this.serverUrl = defaultRelayUrl();
      const input = document.getElementById('server-input') as HTMLInputElement | null;
      if (input) input.value = this.serverUrl;
      document.getElementById('relay-endpoint-error')?.classList.add('hidden');
      input?.removeAttribute('aria-invalid');
      try {
        localStorage.removeItem('hexrts.relayUrl');
      } catch {
        // Storage is optional.
      }
    } else if (action === 'mp-back') {
      this.closeRelaySession();
      this.showMain();
    }
  }

  private syncFormValues(): void {
    const callsign = document.getElementById('callsign-input') as HTMLInputElement | null;
    if (callsign) this.callsign = callsign.value;
    const seed = document.getElementById('seed-input') as HTMLInputElement | null;
    if (seed) {
      const changed = seed.value !== this.seedText;
      this.seedText = seed.value;
      if (changed && this.view === 'skirmish') {
        this.refreshPreviewValidity();
        this.scheduleMapPreview(260);
      }
    }
    const server = document.getElementById('server-input') as HTMLInputElement | null;
    if (server) this.serverUrl = server.value;
    const mpName = document.getElementById('mp-callsign') as HTMLInputElement | null;
    if (mpName) this.callsign = mpName.value;
    const room = document.getElementById('room-name') as HTMLInputElement | null;
    if (room) this.roomName = room.value;
    const mpSeed = document.getElementById('mp-seed') as HTMLInputElement | null;
    if (mpSeed) {
      const changed = mpSeed.value !== this.mpSeedText;
      this.mpSeedText = mpSeed.value;
      if (changed && this.view === 'multiplayer') this.refreshMpSeedValidity();
    }
  }

  /** Mirror the skirmish seed contract in the lobby create form. */
  private refreshMpSeedValidity(): void {
    const input = document.getElementById('mp-seed') as HTMLInputElement | null;
    const error = document.getElementById('mp-seed-error');
    const create = document.getElementById('mp-create') as HTMLButtonElement | null;
    const invalid = !!this.mpSeedText.trim() && parseSeedInput(this.mpSeedText) === undefined;
    input?.classList.toggle('invalid', invalid);
    input?.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    if (invalid) input?.setAttribute('aria-describedby', 'mp-seed-error');
    else input?.removeAttribute('aria-describedby');
    error?.classList.toggle('hidden', !invalid);
    if (create) create.disabled = invalid;
  }

  private showSkirmish(): void {
    const previousView = this.view;
    if (previousView !== 'skirmish') this.cancelPreviewWork();
    this.view = 'skirmish';
    this.root.dataset['view'] = 'skirmish';
    this.root.scrollLeft = 0;
    this.root.scrollTop = 0;
    this.root.querySelector<HTMLElement>('.menu-frame')?.scrollTo(0, 0);
    this.stopNetPoll();
    this.root.classList.remove('hidden');
    const spec = MATCH_MODES[this.teamMode];
    const dims = mapDimensions(spec.totalPlayers);
    const seed = parseSeedInput(this.seedText) ?? this.previewSeed;
    // Format and difficulty buttons only change a handful of fields. Patch the
    // mounted panel so the preview canvas (and its generated map) survives.
    if (previousView === 'skirmish' && this.skirmishRefs && this.panel.querySelector('#skirmish-map-preview')) {
      const teamChanged = this.skirmishTeamMode !== this.teamMode;
      this.patchSkirmishView(spec, dims, seed);
      if (teamChanged) {
        this.previewVersion++;
        this.scheduleMapPreview(0);
      }
      this.refreshPreviewValidity();
      return;
    }
    this.previewVersion++;
    this.clearManual();
    this.lobbyRefs = null;
    this.lobbyStructure = '';
    this.browserSignature = '';
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>소규모 교전</h2></div>
        <span class="panel-status"><i class="signal-dot"></i> 시뮬레이션 준비 완료</span>
      </div>
      <div class="deploy-layout">
        <div class="deploy-form">
          <div class="form-row">
            <label class="form-label" for="callsign-input">호출명 <em>최대 18자</em></label>
            <input class="text-input" id="callsign-input" maxlength="18" value="${escapeAttr(this.callsign)}" autocomplete="off" spellcheck="false">
          </div>
          <div class="form-row">
            <span class="form-label">전장 방식 <em data-sk-format-count>${spec.totalPlayers} 지휘관</em></span>
            <div class="segmented" data-sk-team>${this.modeButtons(this.teamMode, 'team')}</div>
            <div class="form-hint" data-sk-format-hint>${spec.description}</div>
          </div>
          <div class="form-row">
            <span class="form-label">상대 <em data-sk-difficulty-label>${MODE_LABELS[this.difficulty]}</em></span>
            <div class="segmented" data-sk-difficulty>
              <button data-menu="difficulty" data-value="easy" aria-pressed="${this.difficulty === 'easy'}" class="${this.difficulty === 'easy' ? 'active' : ''}">사관생도</button>
              <button data-menu="difficulty" data-value="normal" aria-pressed="${this.difficulty === 'normal'}" class="${this.difficulty === 'normal' ? 'active' : ''}">베테랑</button>
              <button data-menu="difficulty" data-value="hard" aria-pressed="${this.difficulty === 'hard'}" class="${this.difficulty === 'hard' ? 'active' : ''}">정예</button>
            </div>
            <div class="form-hint" data-sk-difficulty-hint>${DIFFICULTY_NOTES[this.difficulty]}</div>
          </div>
          <div class="form-row">
            <label class="form-label" for="seed-input">절차 생성 시드 <em>32비트 / 실시간 미리보기</em></label>
            <div class="seed-row">
              <input class="seed-input" id="seed-input" inputmode="numeric" pattern="[0-9]*" placeholder="자동 생성" value="${escapeAttr(this.seedText)}" autocomplete="off">
              <button class="wide-btn" data-menu="sk-seed">다시 뽑기</button>
            </div>
            <div class="form-hint">미리보기는 이 시드로 실제 지도 생성기가 만듭니다. 비워 두면 오른쪽에 표시된 스캔을 사용합니다.</div>
            <div class="field-error hidden" id="seed-error">시드는 부호 없는 32비트 정수여야 합니다</div>
          </div>
          <div class="deploy-note-panel">
            <span class="eyebrow">배치 안내</span>
            <p data-sk-note>로컬 지휘 권한. 봇 지휘관 ${spec.totalPlayers - 1}명이 빈 슬롯을 채웁니다. 창이 포커스를 잃으면 시뮬레이션이 멈춥니다.</p>
          </div>
        </div>
        <aside class="deploy-brief">
          <div class="map-preview-card">
            <div class="preview-head"><span>구역 스캔</span><span id="preview-seed">시드 ${seed}</span></div>
            <div class="map-preview" id="skirmish-map-preview" data-state="loading">
              <canvas id="skirmish-map-canvas" role="img" aria-label="생성된 전장 미리보기"></canvas>
              <div class="map-preview-grid"></div>
              <div class="map-preview-loading"><span class="preview-spinner"></span><span data-preview-status>구역 생성 중</span></div>
              <div class="preview-coordinates" data-sk-coords>북쪽 // 구역 격자 ${dims.width}×${dims.height}</div>
              <div class="preview-legend"><span><i class="legend-spawn"></i>시작 위치</span><span><i class="legend-mass"></i>질량</span></div>
            </div>
            <div class="preview-foot"><span id="preview-meta">${dims.width} × ${dims.height} · 스캔 중</span><span>대칭</span></div>
          </div>
          <div class="deploy-summary">
            <div><span>전장</span><b data-sk-dims>${dims.width} × ${dims.height}</b></div>
            <div><span>방식</span><b data-sk-format>${spec.label}</b></div>
            <div><span>상대</span><b data-sk-opposition>${MODE_LABELS[this.difficulty]}</b></div>
            <div><span>지휘관</span><b data-sk-commanders>사람 1 · 봇 ${spec.totalPlayers - 1}</b></div>
          </div>
          <button class="deploy-btn" id="skirmish-deploy" data-menu="deploy">배치 <span>전장 입장 →</span></button>
          <button class="back-link" data-menu="back">← 프로토콜 선택으로 돌아가기</button>
        </aside>
      </div>
    `;
    this.skirmishTeamMode = this.teamMode;
    this.cacheSkirmishRefs();
    // A fresh canvas starts empty; use an empty signature so the (cached)
    // preview is painted into it.
    this.previewSignature = '';
    this.scheduleMapPreview(0);
    this.refreshPreviewValidity();
    this.animatePanel();
    this.focusPanelHeading(previousView);
  }

  private cacheSkirmishRefs(): void {
    const seedInput = document.getElementById('seed-input');
    if (!(seedInput instanceof HTMLInputElement)) {
      this.skirmishRefs = null;
      return;
    }
    this.skirmishRefs = {
      seedInput,
      seedError: document.getElementById('seed-error'),
      deploy: document.getElementById('skirmish-deploy') as HTMLButtonElement | null,
      previewSeed: document.getElementById('preview-seed'),
      previewMeta: document.getElementById('preview-meta'),
      formatCount: this.panel.querySelector<HTMLElement>('[data-sk-format-count]'),
      formatHint: this.panel.querySelector<HTMLElement>('[data-sk-format-hint]'),
      difficultyLabel: this.panel.querySelector<HTMLElement>('[data-sk-difficulty-label]'),
      difficultyHint: this.panel.querySelector<HTMLElement>('[data-sk-difficulty-hint]'),
      teamSeg: this.panel.querySelector<HTMLElement>('[data-sk-team]'),
      difficultySeg: this.panel.querySelector<HTMLElement>('[data-sk-difficulty]'),
      coords: this.panel.querySelector<HTMLElement>('[data-sk-coords]'),
      note: this.panel.querySelector<HTMLElement>('[data-sk-note]'),
      dims: this.panel.querySelector<HTMLElement>('[data-sk-dims]'),
      format: this.panel.querySelector<HTMLElement>('[data-sk-format]'),
      opposition: this.panel.querySelector<HTMLElement>('[data-sk-opposition]'),
      commanders: this.panel.querySelector<HTMLElement>('[data-sk-commanders]'),
    };
  }

  private patchSkirmishView(
    spec: (typeof MATCH_MODES)[MatchMode],
    dims: { width: number; height: number },
    seed: number,
  ): void {
    const refs = this.skirmishRefs;
    if (!refs) return;
    this.skirmishTeamMode = this.teamMode;
    if (refs.formatCount) refs.formatCount.textContent = `지휘관 ${spec.totalPlayers}명`;
    if (refs.formatHint) refs.formatHint.textContent = spec.description;
    if (refs.difficultyLabel) refs.difficultyLabel.textContent = MODE_LABELS[this.difficulty];
    if (refs.difficultyHint) refs.difficultyHint.textContent = DIFFICULTY_NOTES[this.difficulty];
    if (refs.teamSeg) {
      for (const button of refs.teamSeg.querySelectorAll<HTMLElement>('[data-value]')) {
        const active = button.dataset['value'] === this.teamMode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }
    if (refs.difficultySeg) {
      for (const button of refs.difficultySeg.querySelectorAll<HTMLElement>('[data-value]')) {
        const active = button.dataset['value'] === this.difficulty;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }
    if (refs.dims) refs.dims.textContent = `${dims.width} × ${dims.height}`;
    if (refs.format) refs.format.textContent = spec.label;
    if (refs.opposition) refs.opposition.textContent = MODE_LABELS[this.difficulty];
    if (refs.commanders) refs.commanders.textContent = `사람 1 · 봇 ${spec.totalPlayers - 1}`;
    if (refs.coords) refs.coords.textContent = `북쪽 // 구역 격자 ${dims.width}×${dims.height}`;
    if (refs.note) {
      refs.note.textContent = `로컬 지휘 권한. 봇 지휘관 ${spec.totalPlayers - 1}명이 빈 슬롯을 채웁니다. 창이 포커스를 잃으면 시뮬레이션이 멈춥니다.`;
    }
    if (refs.previewSeed) refs.previewSeed.textContent = `시드 ${seed}`;
  }

  private refreshPreviewValidity(): void {
    const refs = this.skirmishRefs;
    const input = refs?.seedInput ?? (document.getElementById('seed-input') as HTMLInputElement | null);
    const error = refs?.seedError ?? document.getElementById('seed-error');
    const deploy =
      refs?.deploy ?? (document.getElementById('skirmish-deploy') as HTMLButtonElement | null);
    const invalid = !!this.seedText.trim() && parseSeedInput(this.seedText) === undefined;
    input?.classList.toggle('invalid', invalid);
    input?.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    if (invalid) input?.setAttribute('aria-describedby', 'seed-error');
    else input?.removeAttribute('aria-describedby');
    error?.classList.toggle('hidden', !invalid);
    if (deploy) deploy.disabled = invalid;
  }

  private scheduleMapPreview(delay: number): void {
    if (this.previewTimer) window.clearTimeout(this.previewTimer);
    this.previewTimer = window.setTimeout(() => {
      this.previewTimer = 0;
      this.refreshMapPreview();
    }, delay);
  }

  private refreshMapPreview(): void {
    if (this.view !== 'skirmish') return;
    const canvas = document.getElementById('skirmish-map-canvas');
    const frame = document.getElementById('skirmish-map-preview');
    if (!(canvas instanceof HTMLCanvasElement) || !frame) return;
    const spec = MATCH_MODES[this.teamMode];
    const parsed = parseSeedInput(this.seedText);
    if (parsed !== undefined) this.previewSeed = parsed;
    const seed = parsed ?? this.previewSeed;
    const signature = `${seed}|${spec.totalPlayers}`;
    if (signature === this.previewSignature) return;
    this.previewSignature = signature;
    const version = ++this.previewVersion;
    frame.dataset['state'] = 'loading';
    frame.setAttribute('aria-busy', 'true');
    const loading = frame.querySelector<HTMLElement>('[data-preview-status]');
    if (loading) loading.textContent = '구역 생성 중';
    const seedEl = document.getElementById('preview-seed');
    if (seedEl) seedEl.textContent = `시드 ${seed}`;
    const meta = document.getElementById('preview-meta');
    if (meta) meta.textContent = `지휘관 ${spec.totalPlayers}명 · 스캔 중`;

    void import('./mapPreview')
      .then(({ drawMapPreview }) => {
        if (
          version !== this.previewVersion ||
          this.view !== 'skirmish' ||
          !canvas.isConnected
        ) {
          return null;
        }
        return drawMapPreview(canvas, seed, spec.totalPlayers);
      })
      .then((result) => {
        if (!result) return;
        if (version !== this.previewVersion || this.view !== 'skirmish' || !canvas.isConnected) return;
        frame.dataset['state'] = 'ready';
        frame.removeAttribute('aria-busy');
        canvas.setAttribute(
          'aria-label',
          `전장 미리보기, 시드 ${result.seed}, ${result.width} × ${result.height}, 육지 ${result.landPercent}퍼센트, 질량 광맥 ${result.deposits}개`,
        );
        if (seedEl) seedEl.textContent = `시드 ${result.seed}`;
        if (meta) {
          meta.textContent = `${result.width}×${result.height} · ${result.landPercent}% 육지 · 광맥 ${result.deposits}`;
        }
      })
      .catch((error) => {
        if (version !== this.previewVersion || this.view !== 'skirmish') return;
        // Do not pin the failed seed/format as successfully rendered; a later
        // reroll or format change must be allowed to try again.
        this.previewSignature = '';
        frame.dataset['state'] = 'error';
        frame.removeAttribute('aria-busy');
        if (loading) loading.textContent = '구역 스캔 불가';
        if (meta) meta.textContent = '미리보기 실패 · 배치는 계속 가능';
        console.error('sector preview failed', error);
      });
  }

  private closeRelaySession(): void {
    const snapshot = this.app.netSnapshot();
    if (snapshot?.room) this.app.leaveOnlineRoom();
    // Disconnect even when no NetClient exists yet: NetworkSession.connect()
    // awaits a dynamic import before assigning its client, and only a bumped
    // generation prevents that pending handshake from opening a live socket
    // behind the menu.
    this.app.disconnectRelay();
    this.netRevision = -1;
    this.lobbyChatSignature = null;
    this.lobbyChatRendered = [];
    this.lobbyChatDraft = '';
  }

  private closeSettings(): void {
    // A live room always returns to its lobby; otherwise restore the exact
    // setup/browser/manual view the gear was opened from.
    if (this.app.netSnapshot()?.room) {
      this.showMultiplayer();
      return;
    }
    switch (this.settingsReturnView) {
      case 'skirmish':
        this.showSkirmish();
        break;
      case 'multiplayer':
        this.showMultiplayer();
        break;
      case 'manual':
        this.showManual();
        break;
      case 'main':
        this.showMain();
        break;
    }
  }

  private showSettings(): void {
    const previousView = this.view;
    if (previousView !== 'settings') this.settingsReturnView = previousView;
    const inRoom = !!this.app.netSnapshot()?.room;
    this.view = 'settings';
    this.clearManual();
    this.skirmishRefs = null;
    this.lobbyRefs = null;
    this.lobbyStructure = '';
    this.browserSignature = '';
    this.cancelPreviewWork();
    this.root.dataset['view'] = 'settings';
    this.root.scrollLeft = 0;
    this.root.scrollTop = 0;
    this.root.querySelector<HTMLElement>('.menu-frame')?.scrollTo(0, 0);
    this.stopNetPoll();
    this.root.classList.remove('hidden');
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>설정</h2></div>
        <span class="panel-status"><i class="signal-dot"></i>로컬 설정</span>
      </div>
      ${settingsMarkup()}
      <div class="modal-actions settings-actions">
        <button class="wide-btn accent" data-menu="settings-close">${inRoom ? '전장으로 돌아가기' : '지휘로 돌아가기'}</button>
      </div>
    `;
    syncPreferenceControls(this.panel);
    this.animatePanel();
    this.focusPanelHeading(previousView);
  }

  private showManual(): void {
    const previousView = this.view;
    this.view = 'manual';
    this.clearManual();
    this.skirmishRefs = null;
    this.lobbyRefs = null;
    this.lobbyStructure = '';
    this.browserSignature = '';
    this.cancelPreviewWork();
    this.root.dataset['view'] = 'manual';
    this.root.scrollLeft = 0;
    this.root.scrollTop = 0;
    this.root.querySelector<HTMLElement>('.menu-frame')?.scrollTo(0, 0);
    this.stopNetPoll();
    this.root.classList.remove('hidden');
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>지휘 교리</h2></div>
        <span class="panel-status"><i class="signal-dot"></i>야전 교범 · REV 04.2</span>
      </div>
      <div class="manual-panel-body">${manualShell('<section><h3>교범 불러오는 중…</h3></section>')}</div>
      <div class="modal-actions"><button class="wide-btn accent" data-menu="manual-close">교범 닫기</button></div>
    `;
    this.animatePanel();
    this.focusPanelHeading(previousView);
    const load = ++this.manualLoad;
    void import('./manual').then(({ MANUAL_HTML }) => {
      if (load !== this.manualLoad || this.view !== 'manual') return;
      const body = this.panel.querySelector<HTMLElement>('[data-manual-content]');
      if (!body) return;
      body.innerHTML = MANUAL_HTML;
      this.manualCleanup = initManual(this.panel) ?? null;
    }).catch((error) => {
      if (load !== this.manualLoad || this.view !== 'manual') return;
      const body = this.panel.querySelector<HTMLElement>('[data-manual-content]');
      if (body) body.textContent = '야전 교범을 불러올 수 없습니다. 새로고침 후 다시 시도하세요.';
      console.error('manual load failed', error);
    });
  }

  private showMultiplayer(): void {
    const previousView = this.view;
    this.view = 'multiplayer';
    this.clearManual();
    this.skirmishRefs = null;
    this.lobbyRefs = null;
    this.lobbyStructure = '';
    this.browserSignature = '';
    this.lobbyPreviewSignature = '';
    this.cancelPreviewWork();
    this.root.dataset['view'] = 'multiplayer';
    this.root.scrollLeft = 0;
    this.root.scrollTop = 0;
    this.root.querySelector<HTMLElement>('.menu-frame')?.scrollTo(0, 0);
    this.root.classList.remove('hidden');
    this.startNetPoll();
    this.refreshMultiplayer(true);
    this.animatePanel();
    this.focusPanelHeading(previousView);
  }

  private startNetPoll(): void {
    this.stopNetPoll();
    this.netPoll = window.setInterval(() => {
      if (this.root.classList.contains('hidden')) {
        this.stopNetPoll();
        return;
      }
      const chatRevision = this.app.netChatRevision();
      if (chatRevision !== this.netChatRevision) {
        this.netChatRevision = chatRevision;
        this.renderLobbyChat(this.app.netChatLines());
      }
      const revision = this.app.netRevision();
      if (revision !== this.netRevision) this.refreshMultiplayer(false);
    }, 450);
  }

  private stopNetPoll(): void {
    if (this.netPoll !== null) {
      window.clearInterval(this.netPoll);
      this.netPoll = null;
    }
  }

  private refreshMultiplayer(force: boolean): void {
    const revision = this.app.netRevision();
    if (!force && revision === this.netRevision) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panelInput =
      active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
        ? active
        : null;
    if (panelInput && this.panel.contains(panelInput) && this.composing) {
      // Replacing the panel destroys the composition; leave the revision
      // untouched so the next poll re-renders once composition ends.
      return;
    }
    this.netRevision = revision;
    this.netChatRevision = this.app.netChatRevision();
    const snapshot = this.app.netSnapshot();
    const focusedMenu = this.panel.contains(active) ? active?.dataset['menu'] : undefined;
    const focusWasInPanel = !!active && this.panel.contains(active);
    const focusedValue = active?.dataset['value'];
    const focusedRoom = focusedMenu === 'mp-join' ? active?.dataset['room'] : undefined;
    const focusedId = active?.id;
    const selectionStart = panelInput?.selectionStart;
    const selectionEnd = panelInput?.selectionEnd;
    if (active instanceof HTMLInputElement && active.id === 'lobby-chat-input') {
      this.lobbyChatDraft = active.value;
    }
    if (!snapshot || snapshot.status === 'offline') {
      this.renderConnectPanel(snapshot);
    } else if (snapshot.status === 'connecting') {
      this.renderRelayHold('릴레이에 연결 중', '지휘 채널 협상 중…');
    } else if (snapshot.room) {
      this.renderLobby(snapshot, snapshot.room);
      this.renderLobbyChat(this.app.netChatLines());
    } else {
      this.renderServerBrowser(snapshot);
    }
    let restored: HTMLElement | null = null;
    if (focusedMenu) {
      const valueSelector = focusedValue
        ? `[data-value="${CSS.escape(focusedValue)}"]`
        : '';
      const roomSelector = focusedRoom
        ? `[data-room="${CSS.escape(focusedRoom)}"]`
        : '';
      restored = this.panel.querySelector<HTMLElement>(
        `[data-menu="${CSS.escape(focusedMenu)}"]${valueSelector}${roomSelector}`,
      );
    } else if (focusedId) {
      restored = document.getElementById(focusedId);
    }
    if (restored && (restored as HTMLButtonElement).disabled) restored = null;
    restored?.focus({ preventScroll: true });
    if (!restored && focusWasInPanel) {
      const heading = this.panel.querySelector<HTMLElement>('.menu-panel-head h2');
      const target = heading ?? this.panel;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
    if (
      restored instanceof HTMLInputElement ||
      restored instanceof HTMLTextAreaElement
    ) {
      if (typeof selectionStart === 'number' && typeof selectionEnd === 'number') {
        restored.setSelectionRange(selectionStart, selectionEnd);
      }
    }
  }

  private renderConnectPanel(snapshot: NetSnapshot | null): void {
    const error = snapshot?.error
      ? `<div class="lobby-status error" role="alert"><b>릴레이 오류</b><span>${escapeText(snapshot.error)}</span></div>`
      : '';
    const status = snapshot?.error ? '연결 오류' : '연결 대기';
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>멀티플레이</h2></div>
        <span class="panel-status ${snapshot?.error ? 'bad' : ''}"><i class="signal-dot"></i>${status}</span>
      </div>
      <div class="net-layout">
        <div class="net-form">
          <div class="form-row">
            <label class="form-label" for="server-input">릴레이 주소 <em>WS:// · WSS:// · HTTP(S):// · HOST:PORT</em></label>
            <input class="text-input" id="server-input" value="${escapeAttr(this.serverUrl)}" autocomplete="off" spellcheck="false" aria-describedby="relay-endpoint-hint relay-endpoint-error">
            <div class="form-hint" id="relay-endpoint-hint">릴레이의 WebSocket URL, 제공 중인 HTTP(S) 주소, 또는 <code>host:port</code>만 입력하세요. 주소만 입력하면 <code>/ws</code>를 사용합니다. <button class="link-btn" data-menu="mp-reset-url">이 주소 사용</button></div>
            <div class="field-error hidden" id="relay-endpoint-error" role="alert">올바른 WS:// 또는 WSS:// 릴레이 주소를 입력하세요</div>
          </div>
          <div class="form-row">
            <label class="form-label" for="mp-callsign">호출명 <em>최대 18자</em></label>
            <input class="text-input" id="mp-callsign" maxlength="18" value="${escapeAttr(this.callsign)}" autocomplete="off" spellcheck="false">
          </div>
          ${error || `<div class="lobby-status relay-ready"><b>로컬 릴레이</b><span>내장 릴레이는 <kbd>npm run server</kbd>로 시작합니다. 프로덕션 빌드를 제공하고 같은 포트에서 락스텝 입력을 중계합니다.</span></div>`}
          <button class="deploy-btn" data-menu="mp-connect">릴레이 연결 <span>채널 열기 →</span></button>
          <button class="back-link" data-menu="back">← 프로토콜 선택으로 돌아가기</button>
        </div>
        <aside class="net-brief">
          <div class="net-card">
            <div class="net-card-head"><span>릴레이 프로토콜</span><span>v${PROTOCOL_VERSION}</span></div>
            <div class="net-spec"><span>전송</span><b>WebSocket</b></div>
            <div class="net-spec"><span>지휘 모델</span><b>결정론적 락스텝</b></div>
            <div class="net-spec"><span>입력 지연</span><b>${DEFAULT_INPUT_DELAY}–${DEFAULT_INPUT_DELAY + 3} 틱</b></div>
            <div class="net-spec"><span>전장 한도</span><b>지휘관 24명</b></div>
          </div>
          <div class="net-card net-note">
            <div class="net-card-head"><span>작전 안내</span><span>로컬 우선</span></div>
            <p>계정은 필요 없습니다. 릴레이는 방 상태와 명령 프레임만 전달하며, 모든 피어가 같은 전장을 시뮬레이션합니다. 봇이 빈 슬롯을 결정론적으로 채웁니다.</p>
          </div>
          <div class="net-signal">
            <span class="signal-dot"></span><span>릴레이 데몬</span><b>${snapshot ? '오프라인' : '대기'}</b>
          </div>
        </aside>
      </div>
    `;
  }

  private renderRelayHold(title: string, copy: string): void {
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>멀티플레이</h2></div>
        <span class="panel-status" role="status" aria-live="polite"><i class="signal-dot"></i>협상 중</span>
      </div>
      <div class="relay-hold">
        <div class="relay-radar" aria-hidden="true"><i></i><i></i><i></i><span></span></div>
        <div class="eyebrow">지휘 채널</div>
        <h3>${escapeText(title)}</h3>
        <p>${escapeText(copy)}</p>
        <div class="relay-steps">
          <span class="active">01 핸드셰이크</span><span class="active">02 권한</span><span>03 로비</span>
        </div>
        <div class="relay-progress"><i></i></div>
        <button class="back-link" data-menu="mp-back">← 연결 중단</button>
      </div>
    `;
    const heading = this.panel.querySelector<HTMLElement>('.menu-panel-head h2');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }

  private renderServerBrowser(snapshot: NetSnapshot): void {
    const signature = `${snapshot.name}|${snapshot.error ?? ''}|${this.mpMode}|${
      this.mpDifficulty
    }|${snapshot.rooms
      .map(
        (room) =>
          `${room.id}:${room.name}:${room.mode}:${room.difficulty}:${room.status}:${room.humans}`,
      )
      .join('|')}`;
    if (signature === this.browserSignature && this.panel.querySelector('[data-browser]')) return;
    this.browserSignature = signature;
    if (this.lobbyRefs) this.lobbyRefs = null;
    if (this.lobbyStructure) this.lobbyStructure = '';
    const error = snapshot.error
      ? `<div class="lobby-status error" role="alert"><b>릴레이 오류</b><span>${escapeText(snapshot.error)}</span></div>`
      : '';
    const live = snapshot.rooms.filter((room) => room.status === 'lobby').length;
    const rooms = snapshot.rooms.length
      ? snapshot.rooms.map((room) => this.roomRow(room)).join('')
      : `<div class="room-empty"><span class="empty-mark">◇</span><b>등록된 전장 없음</b><span>여기서 전장을 열거나, 방장에게 하나 열어 달라고 요청하세요.</span></div>`;
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>전장 목록</h2></div>
        <span class="panel-status"><i class="signal-dot"></i>채널 온라인</span>
      </div>
      <div class="net-layout" data-browser>
        <div class="net-form">
          <div class="section-head">
            <span>열린 전장 <em>${live} 준비</em></span>
            <button class="link-btn net-refresh" data-menu="mp-refresh" aria-label="열린 전장 새로고침" title="열린 전장 새로고침">↻</button>
          </div>
          <div class="room-list">${rooms}</div>
          ${error}
          <div class="relay-session">
            <span class="signal-dot"></span>
            <div><span>릴레이 세션</span><b>${escapeText(snapshot.name)}</b></div>
            <small>전장 ${snapshot.rooms.length}개</small>
          </div>
          <button class="wide-btn danger" data-menu="mp-disconnect">릴레이 연결 해제</button>
          <button class="back-link" data-menu="mp-back">← 프로토콜 선택으로 돌아가기</button>
        </div>
        <aside class="net-brief">
          <div class="net-card create-card">
            <div class="net-card-head"><span>전장 생성</span><span>방장</span></div>
            <div class="form-row">
              <label class="form-label" for="room-name">전장 이름</label>
              <input class="text-input" id="room-name" maxlength="24" placeholder="전장 이름" value="${escapeAttr(this.roomName)}">
            </div>
            <div class="form-row">
              <span class="form-label">방식 <em>${MATCH_MODES[this.mpMode].label}</em></span>
              <div class="segmented">${this.modeButtons(this.mpMode, 'mp-mode')}</div>
              <div class="form-hint">${MATCH_MODES[this.mpMode].description}</div>
            </div>
            <div class="form-row">
              <span class="form-label">상대 <em>${MODE_LABELS[this.mpDifficulty]}</em></span>
              <div class="segmented">
                <button data-menu="mp-difficulty" data-value="easy" aria-pressed="${this.mpDifficulty === 'easy'}" class="${this.mpDifficulty === 'easy' ? 'active' : ''}">사관생도</button>
                <button data-menu="mp-difficulty" data-value="normal" aria-pressed="${this.mpDifficulty === 'normal'}" class="${this.mpDifficulty === 'normal' ? 'active' : ''}">베테랑</button>
                <button data-menu="mp-difficulty" data-value="hard" aria-pressed="${this.mpDifficulty === 'hard'}" class="${this.mpDifficulty === 'hard' ? 'active' : ''}">정예</button>
              </div>
            </div>
            <div class="form-row">
              <label class="form-label" for="mp-seed">절차 생성 시드 <em>선택</em></label>
              <div class="seed-row">
                <input class="seed-input" id="mp-seed" inputmode="numeric" pattern="[0-9]*" placeholder="자동" value="${escapeAttr(this.mpSeedText)}" autocomplete="off">
                <button class="wide-btn" data-menu="mp-seed">다시 뽑기</button>
              </div>
              <div class="field-error hidden" id="mp-seed-error">시드는 부호 없는 32비트 정수여야 합니다</div>
            </div>
            <button class="deploy-btn" id="mp-create" data-menu="mp-create" aria-label="전장 생성">생성 <span>방장 →</span></button>
          </div>
          <div class="net-card net-note">
            <div class="net-card-head"><span>전장 규칙</span><span>락스텝</span></div>
            <p>빈 슬롯은 모든 피어에서 결정론적 봇이 됩니다. 시작은 방장이 정하며, 모든 사람이 배치 전에 준비 완료를 눌러야 합니다.</p>
          </div>
        </aside>
      </div>
    `;
    this.refreshMpSeedValidity();
  }

  private roomRow(room: RoomSummary): string {
    const mode = MATCH_MODES[room.mode];
    const full = room.humans >= mode.maxHumans;
    const closed = room.status !== 'lobby';
    const disabled = full || closed;
    const label = closed ? '진행 중' : full ? '가득 참' : '참가';
    return `<div class="room-card ${closed ? 'closed' : ''} ${full ? 'full' : ''}">
      <span class="room-status"><i></i>${room.status === 'lobby' ? '열림' : '진행'}</span>
      <div class="room-copy">
        <b>${escapeText(room.name)}</b>
        <div class="room-meta">
          <span>${MATCH_MODES[room.mode].label}</span>
          <span>${MODE_LABELS[room.difficulty]}</span>
          <span>${room.humans}/${mode.maxHumans} 사람</span>
          <span>${mode.totalPlayers} 슬롯</span>
        </div>
      </div>
      <button class="room-join" data-menu="mp-join" data-room="${escapeAttr(room.id)}" ${disabled ? 'disabled' : ''}>${label} <span>→</span></button>
    </div>`;
  }

  private renderLobby(snapshot: NetSnapshot, room: RoomView): void {
    const isHost = room.hostClientId === snapshot.clientId;
    const me = room.humans.find((h) => h.clientId === snapshot.clientId);
    const allReady = room.humans.every((h) => h.ready);
    const readyHumans = room.humans.filter((h) => h.ready).length;
    // Ready states and counts are patched in place; only roster/format changes
    // rebuild the lobby DOM.
    const structure = `${room.id}|${room.name}|${room.mode}|${room.difficulty}|${room.seed}|${room.status}|${room.hostClientId}|${snapshot.clientId}|${snapshot.error ?? ''}|${room.humans.map((h) => `${h.clientId}:${h.name}`).join(',')}`;
    if (this.lobbyStructure === structure && this.lobbyRefs && this.panel.querySelector('#lobby-map-preview')) {
      this.patchLobby(snapshot, room);
      return;
    }
    this.lobbyStructure = structure;
    const rows = room.humans
      .map((human, index) => {
        const humanIsHost = human.clientId === room.hostClientId;
        return `<div class="lobby-player ${human.ready ? 'is-ready' : ''}" data-lobby-human="${index}">
            <span class="team-dot" style="--team:${humanIsHost ? '#6fb6cf' : '#7a9aa6'}"></span>
            <div class="lobby-player-name"><b>${escapeText(human.name)}</b><span>${humanIsHost ? '방장' : '지휘관'}${human.clientId === snapshot.clientId ? ' · 나' : ''}</span></div>
            <span class="ready-state ${human.ready ? 'ready' : 'wait'}">${human.ready ? '준비' : '대기'}</span>
          </div>`;
      })
      .join('');
    const error = snapshot.error
      ? `<div class="lobby-status error" role="alert"><b>릴레이 오류</b><span>${escapeText(snapshot.error)}</span></div>`
      : '';
    const mode = MATCH_MODES[room.mode];
    const bots = mode.totalPlayers - room.humans.length;
    const oldChatLog = this.panel.querySelector<HTMLElement>('[data-lobby-chat-log]');
    if (oldChatLog) {
      this.lobbyChatAtBottom =
        oldChatLog.scrollHeight - oldChatLog.scrollTop - oldChatLog.clientHeight < 24;
    }
    this.panel.innerHTML = `
      <div class="menu-panel-head deploy-head">
        <div><h2>${escapeText(room.name)}</h2></div>
        <span class="panel-status"><i class="signal-dot"></i>로비 열림</span>
      </div>
      <div class="lobby-layout">
        <section class="lobby-roster">
          <div class="section-head"><span>지휘관 <em>${room.humans.length}/${mode.maxHumans} 사람</em></span><span>${mode.totalPlayers} 슬롯</span></div>
          <div class="lobby-players">${rows}</div>
          <div class="bot-card">
            <div>${iconSVG('drone', 24)}</div>
            <div><b>봇 지휘관 ${bots}명</b><span>경기 시작 시 결정론적 AI가 모든 빈 슬롯을 채웁니다.</span></div>
          </div>
          <div class="lobby-readiness">
            <div class="readiness-head"><span>준비 상태</span><b data-lobby-ready-count>${readyHumans} / ${room.humans.length}</b></div>
            <div class="readiness-bar"><i data-lobby-ready-bar style="transform:scaleX(${readyHumans / Math.max(1, room.humans.length)})"></i></div>
            <small data-lobby-ready-note role="status" aria-live="polite">${allReady ? '모든 사람 지휘관 준비 완료' : '사람 지휘관의 준비를 기다리는 중'}</small>
          </div>
          <div class="lobby-chat">
            <div class="lobby-chat-head"><span>릴레이 채팅</span><em>실시간</em></div>
            <div class="lobby-chat-log" data-lobby-chat-log role="log" aria-live="polite" aria-relevant="additions" aria-label="로비 채팅"></div>
            <form class="chat-bar" data-lobby-chat>
              <label class="sr-only" for="lobby-chat-input">릴레이 메시지</label>
              <input id="lobby-chat-input" maxlength="180" placeholder="릴레이 메시지" autocomplete="off" spellcheck="false">
              <button type="submit" aria-label="릴레이 메시지 보내기">↑</button>
            </form>
          </div>
          ${error}
          <div class="lobby-controls">
            <button class="wide-btn ${me?.ready ? 'accent' : ''}" data-menu="mp-ready" data-lobby-ready-btn aria-pressed="${me?.ready ? 'true' : 'false'}">${me?.ready ? '준비 ✓' : '준비 완료'} <span>${me?.ready ? '배치 준비됨' : '지휘 표시'}</span></button>
            <button class="deploy-btn" data-menu="mp-start" data-lobby-start-btn ${!isHost || !allReady ? 'disabled' : ''}>${isHost ? (allReady ? '전장 시작' : '준비 대기') : '방장 대기'} <span>${isHost ? '시작 →' : '방장 제어'}</span></button>
          </div>
          <button class="wide-btn danger" data-menu="mp-leave">전장 떠나기</button>
          <button class="back-link" data-menu="mp-back">← 프로토콜 선택으로 돌아가기</button>
        </section>
        <aside class="lobby-brief">
          <div class="map-preview-card">
            <div class="preview-head"><span>전장 스캔</span><span>시드 ${room.seed}</span></div>
            <div class="map-preview" id="lobby-map-preview" data-state="loading">
              <canvas id="lobby-map-canvas" role="img" aria-label="로비 전장 미리보기"></canvas>
              <div class="map-preview-grid"></div>
              <div class="map-preview-loading"><span class="preview-spinner"></span><span data-preview-status>구역 생성 중</span></div>
              <div class="preview-legend"><span><i class="legend-spawn"></i>시작 위치</span><span><i class="legend-mass"></i>질량</span></div>
            </div>
            <div class="preview-foot"><span id="lobby-preview-meta">${mapDimensions(MATCH_MODES[room.mode].totalPlayers).width} × ${mapDimensions(MATCH_MODES[room.mode].totalPlayers).height}</span><span>${MATCH_MODES[room.mode].label}</span></div>
          </div>
          <div class="deploy-summary">
            <div><span>방식</span><b>${MATCH_MODES[room.mode].label}</b></div>
            <div><span>상대</span><b>${MODE_LABELS[room.difficulty]}</b></div>
            <div><span>사람</span><b>${room.humans.length} / ${mode.maxHumans}</b></div>
            <div><span>봇</span><b>${bots}</b></div>
          </div>
          <div class="theater-id">
            <span>전장 ID</span>
            <code title="${escapeAttr(room.id)}">${escapeText(room.id.slice(0, 18))}</code>
            <button class="link-btn" data-menu="mp-copy" data-room="${escapeAttr(room.id)}">복사</button>
          </div>
        </aside>
      </div>
    `;
    this.lobbyRefs = {
      players: this.panel.querySelector<HTMLElement>('.lobby-players'),
      readinessCount: this.panel.querySelector<HTMLElement>('[data-lobby-ready-count]'),
      readinessBar: this.panel.querySelector<HTMLElement>('[data-lobby-ready-bar]'),
      readinessNote: this.panel.querySelector<HTMLElement>('[data-lobby-ready-note]'),
      readyBtn: this.panel.querySelector<HTMLButtonElement>('[data-lobby-ready-btn]'),
      startBtn: this.panel.querySelector<HTMLButtonElement>('[data-lobby-start-btn]'),
    };
    this.lobbyChatSignature = null;
    this.lobbyChatRendered = [];
    this.lobbyPreviewSignature = '';
    this.refreshLobbyPreview(room);
  }

  private patchLobby(snapshot: NetSnapshot, room: RoomView): void {
    const refs = this.lobbyRefs;
    if (!refs) return;
    const me = room.humans.find((h) => h.clientId === snapshot.clientId);
    const isHost = room.hostClientId === snapshot.clientId;
    const allReady = room.humans.every((h) => h.ready);
    const readyHumans = room.humans.filter((h) => h.ready).length;
    if (refs.players) {
      const rows = refs.players.querySelectorAll<HTMLElement>('[data-lobby-human]');
      for (let index = 0; index < rows.length; index++) {
        const human = room.humans[index];
        if (!human) continue;
        const row = rows[index]!;
        row.classList.toggle('is-ready', human.ready);
        const state = row.querySelector<HTMLElement>('.ready-state');
        if (state) {
          state.className = `ready-state ${human.ready ? 'ready' : 'wait'}`;
          state.textContent = human.ready ? '준비' : '대기';
        }
      }
    }
    if (refs.readinessCount) {
      refs.readinessCount.textContent = `${readyHumans} / ${room.humans.length}`;
    }
    if (refs.readinessBar) {
      refs.readinessBar.style.transform = `scaleX(${readyHumans / Math.max(1, room.humans.length)})`;
    }
    if (refs.readinessNote) {
      refs.readinessNote.textContent = allReady
        ? '모든 사람 지휘관 준비 완료'
        : '사람 지휘관의 준비를 기다리는 중';
    }
    if (refs.readyBtn) {
      const ready = !!me?.ready;
      refs.readyBtn.classList.toggle('accent', ready);
      refs.readyBtn.setAttribute('aria-pressed', String(ready));
      refs.readyBtn.innerHTML = `${ready ? '준비 ✓' : '준비 완료'} <span>${ready ? '배치 준비됨' : '지휘 표시'}</span>`;
    }
    if (refs.startBtn) {
      const wasFocused = document.activeElement === refs.startBtn;
      const disabled = !isHost || !allReady;
      refs.startBtn.disabled = disabled;
      refs.startBtn.innerHTML = `${
        isHost ? (allReady ? '전장 시작' : '준비 대기') : '방장 대기'
      } <span>${isHost ? '시작 →' : '방장 제어'}</span>`;
      if (disabled && wasFocused) refs.readyBtn?.focus({ preventScroll: true });
    }
  }

  private renderLobbyChat(lines: readonly ChatLine[]): void {
    const log = this.panel.querySelector<HTMLElement>('[data-lobby-chat-log]');
    const input = this.panel.querySelector<HTMLInputElement>('#lobby-chat-input');
    if (!log) return;
    if (input && document.activeElement !== input) input.value = this.lobbyChatDraft;
    const chat = lines.slice(-24);
    // Content alone is not unique: a player may send the same line twice, and
    // once the log is full identical rolling content must still re-render.
    const signature = `${this.netChatRevision}\u0000${chat
      .map((line) => `${line.name}\u0000${line.text}`)
      .join('\u0001')}`;
    if (signature === this.lobbyChatSignature) return;
    this.lobbyChatSignature = signature;
    const same = (a: ChatLine, b: ChatLine): boolean =>
      a.name === b.name && a.text === b.text;
    let overlap = 0;
    for (let length = Math.min(chat.length, this.lobbyChatRendered.length); length > 0; length--) {
      const start = this.lobbyChatRendered.length - length;
      let matches = true;
      for (let j = 0; j < length; j++) {
        if (!same(this.lobbyChatRendered[start + j]!, chat[j]!)) {
          matches = false;
          break;
        }
      }
      if (matches) {
        overlap = length;
        break;
      }
    }
    const additions = chat.slice(overlap);
    const atBottom =
      this.lobbyChatRendered.length === 0
        ? this.lobbyChatAtBottom
        : log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    if (!this.lobbyChatRendered.length || overlap === 0) {
      log.innerHTML = chat.length
        ? chat
            .map(
              (line) =>
                `<div class="lobby-chat-row"><b>${escapeText(line.name)}</b><span>${escapeText(line.text)}</span></div>`,
            )
            .join('')
        : '<span class="lobby-chat-empty">릴레이 수신 없음</span>';
    } else if (additions.length) {
      log.querySelector('.lobby-chat-empty')?.remove();
      log.insertAdjacentHTML(
        'beforeend',
        additions
          .map(
            (line) =>
              `<div class="lobby-chat-row"><b>${escapeText(line.name)}</b><span>${escapeText(line.text)}</span></div>`,
          )
          .join(''),
      );
      while (log.querySelectorAll('.lobby-chat-row').length > 24) {
        log.querySelector('.lobby-chat-row')?.remove();
      }
    }
    this.lobbyChatRendered = chat.map((line) => ({ ...line }));
    if (atBottom) log.scrollTop = log.scrollHeight;
    this.lobbyChatAtBottom = atBottom;
  }

  private refreshLobbyPreview(room: RoomView): void {
    const canvas = document.getElementById('lobby-map-canvas');
    const frame = document.getElementById('lobby-map-preview');
    if (!(canvas instanceof HTMLCanvasElement) || !frame) return;
    const meta = document.getElementById('lobby-preview-meta');
    const players = MATCH_MODES[room.mode].totalPlayers;
    const signature = `${room.seed}|${players}`;
    if (signature === this.lobbyPreviewSignature) return;
    this.lobbyPreviewSignature = signature;
    const version = ++this.lobbyPreviewVersion;
    void import('./mapPreview')
      .then(({ drawMapPreview }) => {
        if (
          version !== this.lobbyPreviewVersion ||
          this.view !== 'multiplayer' ||
          !canvas.isConnected
        ) {
          return null;
        }
        return drawMapPreview(canvas, room.seed, players);
      })
      .then((result) => {
        if (!result) return;
        if (version !== this.lobbyPreviewVersion || this.view !== 'multiplayer' || !canvas.isConnected) return;
        frame.dataset['state'] = 'ready';
        canvas.setAttribute(
          'aria-label',
          `로비 전장 미리보기, 시드 ${result.seed}, ${result.width} × ${result.height}, 육지 ${result.landPercent}퍼센트, 질량 광맥 ${result.deposits}개`,
        );
        if (meta) meta.textContent = `${result.width}×${result.height} · ${result.landPercent}% 육지 · 광맥 ${result.deposits}`;
      })
      .catch((error) => {
        if (version !== this.lobbyPreviewVersion || this.view !== 'multiplayer') return;
        this.lobbyPreviewSignature = '';
        frame.dataset['state'] = 'error';
        const loading = frame.querySelector<HTMLElement>('[data-preview-status]');
        if (loading) loading.textContent = '스캔 불가';
        if (meta) meta.textContent = '전장 데이터 없음';
        console.error('lobby preview failed', error);
      });
  }

  private connectRelay(): void {
    this.syncFormValues();
    const mpName = document.getElementById('mp-callsign') as HTMLInputElement | null;
    if (mpName) this.callsign = mpName.value || this.callsign;
    const endpointInput = document.getElementById('server-input') as HTMLInputElement | null;
    this.serverUrl = endpointInput?.value ?? this.serverUrl;
    // An empty field uses the current origin; a malformed one fails inline
    // instead of opening a socket that can only reject.
    const endpoint = normalizeRelayUrl(this.serverUrl.trim() || defaultRelayUrl());
    if (!isRelayEndpoint(endpoint)) {
      document.getElementById('relay-endpoint-error')?.classList.remove('hidden');
      endpointInput?.setAttribute('aria-invalid', 'true');
      endpointInput?.focus({ preventScroll: true });
      return;
    }
    document.getElementById('relay-endpoint-error')?.classList.add('hidden');
    endpointInput?.removeAttribute('aria-invalid');
    this.serverUrl = endpoint;
    if (endpointInput) endpointInput.value = endpoint;
    try {
      localStorage.setItem('hexrts.callsign', this.callsign);
    } catch {
      // optional
    }
    this.renderRelayHold('릴레이에 연결 중', '지휘 채널 여는 중…');
    const settle = (): void => {
      if (this.view !== 'multiplayer') return;
      this.netRevision = -1;
      this.refreshMultiplayer(true);
    };
    void this.app.connectRelay(endpoint, this.callsign).then(
      () => {
        try {
          localStorage.setItem('hexrts.relayUrl', endpoint);
        } catch {
          // Storage is optional.
        }
        this.app.requestOnlineRooms();
        settle();
      },
      settle,
    );
  }

  private createRoom(): void {
    this.syncFormValues();
    if (this.mpSeedText.trim() && parseSeedInput(this.mpSeedText) === undefined) {
      this.refreshMpSeedValidity();
      document.getElementById('mp-seed')?.focus({ preventScroll: true });
      return;
    }
    this.app.createOnlineRoom(
      this.roomName || `${this.callsign}의 전장`,
      this.mpMode,
      this.mpDifficulty,
      parseSeedInput(this.mpSeedText),
    );
  }

  private joinRoom(roomId: string): void {
    if (!roomId) return;
    this.app.joinOnlineRoom(roomId);
  }

  private toggleReady(): void {
    const snapshot = this.app.netSnapshot();
    const room = snapshot?.room;
    if (!room || !snapshot) return;
    const me = room.humans.find((h) => h.clientId === snapshot.clientId);
    this.app.setOnlineReady(!(me?.ready ?? false));
  }

  private savePreferences(): void {
    try {
      localStorage.setItem(
        'hexrts.prefs',
        JSON.stringify({ teamMode: this.teamMode, difficulty: this.difficulty }),
      );
    } catch {
      // Storage is optional.
    }
  }

  private resetLobbyChatState(): void {
    this.lobbyChatDraft = '';
    this.lobbyChatSignature = null;
    this.lobbyChatRendered = [];
  }

  private onSubmit(event: SubmitEvent): void {
    const form = (event.target as HTMLElement).closest<HTMLFormElement>('[data-lobby-chat]');
    if (!form) return;
    event.preventDefault();
    // Enter that commits an IME composition must not send the partial text.
    if (this.composing) return;
    const input = form.querySelector<HTMLInputElement>('input');
    const text = input?.value.trim() ?? '';
    if (!text || !this.app.sendChat(text)) return;
    if (input) input.value = '';
    this.lobbyChatDraft = '';
  }

  private async copyText(text: string, button: HTMLElement): Promise<void> {
    if (!text) return;
    const previous = button.textContent;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = '복사됨';
    } catch {
      button.textContent = '권한 없음';
    }
    window.setTimeout(() => {
      if (button.isConnected) button.textContent = previous;
    }, 1400);
  }

  private modeButtons(active: MatchMode, action: 'team' | 'mp-mode'): string {
    return (Object.keys(MATCH_MODES) as MatchMode[])
      .map(
        (mode) =>
          `<button data-menu="${action}" data-value="${mode}" aria-pressed="${active === mode}" class="${active === mode ? 'active' : ''}">${MATCH_MODES[mode].label}</button>`,
      )
      .join('');
  }

}
