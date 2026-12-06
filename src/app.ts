import type { Entity } from './sim/ecs';
import type { Game } from './sim/game';
import { BOT_CALLSIGNS } from './sim/matchMeta';
import type { Command, Difficulty, MatchConfig, PlayerSetup } from './sim/types';
import { randomSeed } from './core/rng';
import type { SceneRenderer } from './render/renderer';
import type { Overlay2D, DragRect } from './render/overlay';
import type { HUD, HUDHost, InteractionMode } from './ui/hud';
import { Menu } from './ui/menu';
import type { InputController } from './input';
import type { LockstepSession } from './net/lockstep';
import type { NetSnapshot } from './net/client';
import type { ChatLine } from './net/protocol';
import { NetworkSession } from './net/session';
import { SelectionModel, type SelectionRoles } from './selection';
import { OrderController } from './orders';
import { FrameLoop } from './frameLoop';
import { LoadingView } from './ui/loading';
import {
  MATCH_MODES,
  type MatchMode,
  type NetworkStart,
} from './net/protocol';

export interface SkirmishOptions {
  callsign: string;
  teamMode: MatchMode;
  difficulty: Difficulty;
  seed?: number;
}


export class App implements HUDHost {
  readonly appRoot: HTMLElement;
  readonly viewport: HTMLElement;
  private modalRoot: HTMLElement;
  game: Game | null = null;
  renderer: SceneRenderer | null = null;
  hud: HUD | null = null;
  input: InputController | null = null;
  overlay: Overlay2D | null = null;
  menu: Menu;

  mode: InteractionMode = 'none';
  placementDefId: string | null = null;
  backendLabel = 'RENDERER';
  isPaused = false;
  active = false;

  hovered: Entity = 0;
  dragRect: DragRect | null = null;

  private readonly selectionModel: SelectionModel;
  private readonly orders: OrderController;
  private readonly frameLoop: FrameLoop;
  private readonly loading: LoadingView;
  private lastSkirmish: SkirmishOptions | null = null;
  private network: NetworkSession;
  lockstep: LockstepSession | null = null;
  /** Content tables are lazy so the main menu does not parse them. */
  private defs: typeof import('./sim/defs') | null = null;

  get netLabel(): string {
    return this.network.status;
  }

  netRevision(): number {
    return this.network.netRevision;
  }

  netChatRevision(): number {
    return this.network.chatRevision;
  }

  netChatLines(): readonly ChatLine[] {
    return this.network.chatLines;
  }

  chatAvailable(): boolean {
    return this.network.canChat;
  }

  sendChat(text: string): boolean {
    return this.network.sendChat(text);
  }

  get selection(): Set<Entity> {
    return this.selectionModel.selection;
  }
  private readonly refreshHover = (): void => {
    this.input?.refreshHover();
  };
  private windowFocused = document.hasFocus();
  private readonly onWindowBlur = (): void => {
    this.windowFocused = false;
    this.pauseOnBlur();
  };
  private readonly onWindowFocus = (): void => {
    this.windowFocused = true;
  };
  private readonly pauseOnBlur = (): void => {
    if (
      !this.active ||
      this.isPaused ||
      this.lockstep ||
      this.network.isPlaying ||
      this.game?.gameOver
    ) {
      return;
    }
    // Do not replace an open reference/confirmation dialog with the pause view
    // on blur, but still stop local simulation time behind it.
    if (this.hud?.hasOpenModal()) {
      this.isPaused = true;
      this.cancelMode(false);
      this.frameLoop.resetClock();
      this.hud?.refreshNet();
      return;
    }
    this.togglePause();
  };
  private readonly disposeRenderer = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    // pagehide normally precedes unload, but a cancelled navigation can keep
    // the page alive. Tear down through the normal menu path so the app is
    // usable (and not bound to a disposed renderer) if that happens.
    this.quitToMenu();
    this.renderer?.dispose();
    this.renderer = null;
  };
  private starting = false;
  private startToken = 0;
  private rendererInit: Promise<void> | null = null;

  constructor() {
    const root = document.getElementById('app');
    if (!root) throw new Error('#app missing');
    this.appRoot = root;
    root.innerHTML = `<div id="viewport"></div><div id="ui-root"></div><div id="modal-root"></div><div id="menu-root"></div>`;
    this.viewport = document.getElementById('viewport')!;

    this.modalRoot = document.getElementById('modal-root')!;
    this.network = new NetworkSession(() => this.hud?.refreshNet());
    this.selectionModel = new SelectionModel(
      () => this.game,
      () => this.afterSelectionChange(),
    );
    this.orders = new OrderController(this.selectionModel, {
      game: () => this.game,
      renderer: () => this.renderer,
      lockstep: () => this.lockstep,
      active: () => this.active,
      paused: () => this.isPaused,
    });
    this.loading = new LoadingView(this.appRoot, () => this.abortLoading());
    this.frameLoop = new FrameLoop({
      active: () => this.active,
      game: () => this.game,
      renderer: () => this.renderer,
      input: () => this.input,
      lockstep: () => this.lockstep,
      paused: () => this.isPaused,
      hud: () => this.hud,
      overlay: () => this.overlay,
      selection: () => this.selection,
      hovered: () => this.hovered,
      dragRect: () => this.dragRect,
      takeCommands: () => this.orders.takePending(),
      networkTerminal: () => this.network.statusTerminal,
      setNetworkStatus: (label) => this.network.setStatus(label),
      pruneSelection: () => this.pruneSelection(),
      refreshHover: this.refreshHover,
    });

    window.addEventListener('resize', () =>
      this.overlay?.resize(this.viewport, this.renderer?.baseDpr),
    );
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('focus', this.onWindowFocus);
    window.addEventListener('pagehide', this.disposeRenderer);
    this.menu = new Menu(this);
    this.menu.showMain();
    this.armPreload();
    const connection = (
      navigator as Navigator & { connection?: { saveData?: boolean } }
    ).connection;
    if (!connection?.saveData) {
      const idle = (
        window as Window & {
          requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
        }
      ).requestIdleCallback;
      if (idle) idle.call(window, () => void this.preloadCore(), { timeout: 2500 });
      else window.setTimeout(() => void this.preloadCore(), 500);
    }
  }

  private corePreload: Promise<unknown> | null = null;
  private rendererPreload: Promise<unknown> | null = null;
  private preloadArmed = false;

  private preloadCore(): Promise<unknown> {
    this.corePreload ??= Promise.all([
      import('./sim/game'),
      import('./ui/hud'),
      import('./render/overlay'),
      import('./input'),
    ]).catch((error) => {
      // Preload is an optimization, never a required path.
      console.warn('core preload failed', error);
      this.corePreload = null;
    });
    return this.corePreload;
  }

  private preloadRenderer(): void {
    this.rendererPreload ??= import('./render/renderer').catch((error) => {
      console.warn('renderer preload failed', error);
      this.rendererPreload = null;
    });
  }

  private armPreload(): void {
    if (this.preloadArmed) return;
    this.preloadArmed = true;
    const root = document.getElementById('menu-root');
    if (!root) return;
    const onIntent = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('[data-menu]')) return;
      this.preloadRenderer();
      root.removeEventListener('pointerover', onIntent, true);
      root.removeEventListener('pointerdown', onIntent, true);
      root.removeEventListener('focusin', onIntent, true);
    };
    root.addEventListener('pointerover', onIntent, true);
    root.addEventListener('pointerdown', onIntent, true);
    root.addEventListener('focusin', onIntent, true);
  }

  // ── Match lifecycle ─────────────────────────────────────────────────────

  private disconnectNetForOffline(): void {
    this.lockstep?.stop('offline match started');
    this.lockstep = null;
    this.network.disconnect();
  }

  /** Clear the previous match and enter the loading flow. */
  private beginMatchStart(status: string): boolean {
    if (this.starting) return false;
    this.starting = true;
    this.startToken++;
    this.active = false;
    this.frameLoop.stop();
    this.input?.detach();
    this.input = null;
    this.hud?.hide();
    this.setHovered(0);
    this.setDragRect(null);
    this.orders.reset();
    this.selectionModel.reset();
    this.isPaused = false;
    this.cancelMode(false);
    this.showLoading(status);
    this.menu.hide();
    return true;
  }

  /** Shared scene/bootstrap pass for local and online matches. */
  private async prepareMatch(
    config: MatchConfig,
    localPlayer: number,
    gameModule: typeof import('./sim/game'),
    hudModule: typeof import('./ui/hud'),
    overlayModule: typeof import('./render/overlay'),
    inputModule: typeof import('./input'),
    token: number,
  ): Promise<void> {
    this.defs ??= await import('./sim/defs');
    if (this.startToken !== token) return;
    const rendererPromise = this.ensureRenderer();
    const game = new gameModule.Game(config);
    this.game = game;
    await rendererPromise;
    if (this.startToken !== token) {
      if (this.game === game) this.game = null;
      return;
    }
    if (!this.renderer) throw new Error('renderer unavailable');
    this.backendLabel = this.renderer.backendLabel;
    if (!this.hud) this.hud = new hudModule.HUD(this);
    else this.hud.hide();
    if (this.hud) {
      this.hud.setGame(game, this.renderer);
      this.hud.refreshNet();
    }
    if (!this.overlay) this.overlay = new overlayModule.Overlay2D(this.viewport);
    this.overlay.canvas.style.display = 'block';
    this.renderer.setGame(game);
    this.showLoading('COMPILING RENDER PIPELINE');
    await this.renderer.prepareShaders();
    if (this.startToken !== token) {
      if (this.game === game) this.game = null;
      return;
    }
    this.backendLabel = this.renderer.backendLabel;
    this.hud?.refreshNet();
    const commander = game.units.find(
      (e) =>
        game.getOwner(e) === localPlayer &&
        game.getUnit(e)?.def.id === 'commander',
    );
    if (commander) {
      this.renderer.cameraRig.focusCell(game.getCell(commander), true);
      this.renderer.cameraRig.setDistance(88);
    }
    this.renderer.setSelection(this.selection);
    this.input = new inputModule.InputController(this, this.viewport);
    this.input.attach();
  }

  private finishMatchStart(): void {
    this.applyBodyMode();
    this.active = true;
    this.frameLoop.resetClock();
    this.frameLoop.start();
    this.loading.hide();
    if (
      !this.lockstep &&
      !this.isPaused &&
      this.game &&
      !this.game.gameOver &&
      !this.windowFocused
    ) {
      this.togglePause();
    }
  }

  /** Abort an in-flight startup and return to the menu without racing it. */
  private abortLoading(): void {
    this.startToken++;
    this.starting = false;
    this.lockstep?.stop('startup aborted');
    this.lockstep = null;
    this.network.leaveMatch();
    this.abortMatchStart();
    this.loading.hide();
    this.menu.showMain();
  }

  /** Drop partially created match presentation after a failed start. */
  private abortMatchStart(): void {
    this.active = false;
    this.frameLoop.stop();
    this.input?.detach();
    this.input = null;
    this.hud?.hide();
    this.setHovered(0);
    this.setDragRect(null);
    this.orders.reset();
    this.selectionModel.reset();
    this.cancelMode(false);
    if (this.overlay) this.overlay.canvas.style.display = 'none';
    this.modalRoot.classList.remove('open');
    this.modalRoot.innerHTML = '';
    this.renderer?.releaseGame();
    this.game = null;
  }

  async startSkirmish(options: SkirmishOptions): Promise<void> {
    if (this.starting) return;
    this.disconnectNetForOffline();
    if (!this.beginMatchStart('INITIALIZING THEATER')) return;
    const token = this.startToken;

    try {
      const seed = options.seed !== undefined ? options.seed >>> 0 : randomSeed();
      this.lastSkirmish = { ...options, seed };
      const config = this.buildConfig(options, seed);
      const modules = Promise.all([
        import('./sim/game'),
        import('./ui/hud'),
        import('./render/overlay'),
        import('./input'),
      ] as const);
      const [gameModule, hudModule, overlayModule, inputModule] = await modules;
      if (this.startToken !== token) return;
      await this.prepareMatch(
        config,
        config.localPlayer,
        gameModule,
        hudModule,
        overlayModule,
        inputModule,
        token,
      );
      if (this.startToken !== token) return;
      this.finishMatchStart();
      this.hud?.showToast(
        `THEATER ONLINE · ${MATCH_MODES[options.teamMode].label} · SEED ${seed}`,
        'var(--ice)',
      );
    } catch (error) {
      if (this.startToken !== token) return;
      console.error(error);
      this.abortMatchStart();
      this.showLoadingError(error instanceof Error ? error.message : String(error));
    } finally {
      if (this.startToken === token) this.starting = false;
    }
  }

  // ── Online lobby / match ────────────────────────────────────────────────

  async connectRelay(url: string, callsign: string): Promise<void> {
    await this.network.connect(url, callsign, {
      onStart: (start) => {
        void this.startOnlineMatch(start);
      },
      onPeerLeft: (player, name) => {
        this.lockstep?.stop('peer left');
        if (this.active) {
          this.hud?.showToast(
            `OPERATOR ${name || `#${player}`} LEFT THE THEATER`,
            'var(--flag)',
          );
          if (!this.game?.gameOver) this.hud?.showMatchStopped('peer left');
        }
      },
      onDesync: (tick) => {
        this.lockstep?.stop('desync');
        if (this.active) this.hud?.showDesync(tick);
      },
      onChat: (name, text) => {
        if (this.active) this.hud?.pushChat(name, text);
      },
      onClose: (reason) => {
        if (this.active) this.hud?.showConnectionLost(reason);
      },
    });
  }

  netSnapshot(): NetSnapshot | null {
    return this.network.snapshot();
  }

  createOnlineRoom(
    name: string,
    mode: MatchMode,
    difficulty: Difficulty,
    seed?: number,
  ): void {
    this.network.createRoom(name, mode, difficulty, seed);
  }

  joinOnlineRoom(roomId: string): void {
    this.network.joinRoom(roomId);
  }

  leaveOnlineRoom(): void {
    this.network.leaveRoom();
  }

  setOnlineReady(ready: boolean): void {
    this.network.setReady(ready);
  }

  startOnlineRoom(): void {
    this.network.startRoom();
  }

  requestOnlineRooms(): void {
    this.network.requestList();
  }

  disconnectRelay(): void {
    if (this.active) return;
    this.network.disconnect();
  }

  async startOnlineMatch(start: NetworkStart): Promise<void> {
    if (this.starting) return;
    if (!this.network.client) {
      this.hud?.showToast('RELAY LINK LOST', 'var(--flag)');
      return;
    }
    if (!this.beginMatchStart('SYNCHRONIZING THEATER')) return;
    const token = this.startToken;
    this.network.setStatus('ONLINE · SYNC');

    try {
      const config: MatchConfig = {
        seed: start.seed >>> 0,
        players: start.players,
        localPlayer: start.localPlayer,
        width: start.width,
        height: start.height,
      };
      const modules = Promise.all([
        import('./sim/game'),
        import('./ui/hud'),
        import('./render/overlay'),
        import('./input'),
        import('./net/lockstep'),
      ] as const);
      const [gameModule, hudModule, overlayModule, inputModule, lockstepModule] = await modules;
      if (this.startToken !== token) return;
      await this.prepareMatch(
        config,
        start.localPlayer,
        gameModule,
        hudModule,
        overlayModule,
        inputModule,
        token,
      );
      if (this.startToken !== token) return;
      const game = this.game;
      if (!game) throw new Error('game unavailable');
      const lockstep = new lockstepModule.LockstepSession(
        game,
        start.localPlayer,
        start.humanPlayers,
        (frame) => this.network.client?.sendInputFrame(frame),
        {
          onWaitingChange: (waiting) => {
            if (this.network.statusTerminal) return;
            this.network.setStatus(waiting ? 'ONLINE · WAITING' : 'ONLINE · SYNC');
          },
          onStopped: (reason) => {
            if (this.network.statusTerminal) return;
            this.network.setStatus(
              reason === 'desync' ? 'ONLINE · DESYNC' : 'ONLINE · STOPPED',
              true,
            );
            if (this.active && (reason === 'input timeout' || reason === 'left room')) {
              this.hud?.showMatchStopped(reason);
            }
          },
        },
        start.inputDelay,
      );
      this.lockstep = lockstep;
      this.network.client!.attachLockstep(lockstep);
      if (lockstep.isStopped) {
        throw new Error('match synchronization ended before theater sync');
      }
      this.lastSkirmish = null;
      this.finishMatchStart();
      this.hud?.showToast(
        `THEATER SYNC · ${start.players.length} COMMANDERS · ${start.humanPlayers.length} HUMAN${start.humanPlayers.length === 1 ? '' : 'S'} · ${start.roomName}`,
        'var(--ice)',
      );
    } catch (error) {
      if (this.startToken !== token) return;
      console.error(error);
      this.lockstep?.stop('startup failed');
      this.lockstep = null;
      this.network.leaveMatch();
      this.abortMatchStart();
      this.showLoadingError(error instanceof Error ? error.message : String(error));
    } finally {
      if (this.startToken === token) this.starting = false;
    }
  }

  private buildConfig(options: SkirmishOptions, seed: number): MatchConfig {
    const callsign = (options.callsign || '지휘관').trim().slice(0, 18) || '지휘관';
    const spec = MATCH_MODES[options.teamMode];
    const players: PlayerSetup[] = [
      { name: callsign, team: 0, isBot: false },
    ];
    let botIndex = 0;
    const addBot = (team: number): void => {
      const call = BOT_CALLSIGNS[botIndex % BOT_CALLSIGNS.length]!;
      players.push({
        name: botIndex >= BOT_CALLSIGNS.length
          ? `${call}-${Math.floor(botIndex / BOT_CALLSIGNS.length) + 1}`
          : call,
        team,
        isBot: true,
        difficulty: options.difficulty,
      });
      botIndex++;
    };
    if (spec.coop) {
      const teamSize = spec.totalPlayers / 2;
      while (players.length < teamSize) addBot(0);
      while (players.length < spec.totalPlayers) addBot(1);
    } else {
      for (let i = 1; i < spec.totalPlayers; i++) addBot(i % 2);
    }
    return { seed, players, localPlayer: 0, checksums: false };
  }

  private ensureRenderer(): Promise<void> {
    if (this.renderer) {
      this.renderer.resize();
      return Promise.resolve();
    }
    if (!this.rendererInit) {
      this.rendererInit = (async () => {
        this.showLoading('COMPILING RENDER PIPELINE');
        const { SceneRenderer } = await import('./render/renderer');
        const renderer = new SceneRenderer(this.viewport);
        renderer.onFatalError = (message) => {
          this.backendLabel = renderer.backendLabel;
          this.hud?.refreshNet();
          this.hud?.showToast(message, 'var(--flag)');
        };
        try {
          await renderer.init();
        } catch (error) {
          try {
            renderer.dispose();
          } catch {
            // A partially initialized backend may not be disposable.
          }
          throw error;
        }
        this.renderer = renderer;
        this.backendLabel = renderer.backendLabel;
      })().finally(() => {
        this.rendererInit = null;
      });
    }
    return this.rendererInit;
  }

  quitToMenu(): void {
    this.startToken++;
    this.starting = false;
    this.lockstep?.stop('left theater');
    this.lockstep = null;
    this.network.leaveMatch();
    this.loading.hide();
    this.active = false;
    this.frameLoop.stop();
    this.input?.detach();
    this.input = null;
    this.hud?.hide();
    this.setHovered(0);
    this.setDragRect(null);
    this.orders.reset();
    this.selectionModel.reset();
    this.isPaused = false;
    this.cancelMode(false);
    if (this.overlay) this.overlay.canvas.style.display = 'none';
    this.modalRoot.classList.remove('open');
    this.modalRoot.innerHTML = '';
    this.renderer?.releaseGame();
    this.game = null;
    this.menu.showMain();
  }

  restartMatch(): void {
    if (this.lockstep || this.network.isPlaying) {
      this.quitToMenu();
      return;
    }
    if (!this.lastSkirmish) {
      this.quitToMenu();
      return;
    }
    void this.startSkirmish({
      callsign: this.lastSkirmish.callsign,
      teamMode: this.lastSkirmish.teamMode,
      difficulty: this.lastSkirmish.difficulty,
      ...(this.lastSkirmish.seed !== undefined ? { seed: this.lastSkirmish.seed } : {}),
    });
  }

  canRematch(): boolean {
    return !!this.lastSkirmish && !this.lockstep && !this.network.isPlaying;
  }

  canPauseSimulation(): boolean {
    return !this.lockstep;
  }

  togglePause(): void {
    if (!this.active || !this.game || this.game.gameOver) return;
    if (this.lockstep) {
      this.hud?.showOnlineSession();
      return;
    }
    this.isPaused = !this.isPaused;
    if (this.isPaused) {
      this.cancelMode(false);
      this.frameLoop.resetClock();
      this.hud?.setPausedView(true);
    } else {
      this.frameLoop.resetClock();
      this.hud?.setPausedView(false);
    }
  }

  // ── Selection & orders ──────────────────────────────────────────────────

  selectGroup(ids: Entity[], additive: boolean): void {
    this.selectionModel.select(ids, additive);
  }

  removeFromSelection(ids: Entity[]): void {
    this.selectionModel.remove(ids);
  }

  private afterSelectionChange(): void {
    this.renderer?.setSelection(this.selection);
    if (this.selection.size === 0) {
      if (
        this.mode === 'build' ||
        this.mode === 'attackMove' ||
        this.mode === 'patrol' ||
        this.mode === 'repair' ||
        this.mode === 'assist' ||
        this.mode === 'load' ||
        this.mode === 'unload'
      ) {
        this.cancelMode(false);
      }
    }
    this.validateMode();
    // Validate before refreshing: implicit mode cancellation must clear the
    // banner and mode hint in the same selection update.
    this.hud?.refresh();
  }

  private modeEligible(mode: InteractionMode, roles: SelectionRoles): boolean {
    switch (mode) {
      case 'none':
        return true;
      case 'build': {
        if (roles.builders.length === 0) return false;
        const def = this.placementDefId
          ? this.defs?.BUILDING_DEFS[this.placementDefId]
          : undefined;
        if (!def || !this.defs) return true;
        return roles.builders.some((e) => {
          const u = this.game?.getUnit(e);
          return (
            !!u &&
            this.defs!.builderCanConstruct(def, u.builderTier ?? 1, u.def.domain)
          );
        });
      }
      case 'repair':
      case 'assist':
        return roles.builders.length > 0;
      case 'attackMove':
      case 'patrol':
        return roles.units.length > 0;
      case 'load':
        return roles.transports.length > 0;
      case 'unload':
        return roles.loadedTransports.length > 0;
      case 'rally':
        return roles.factories.length > 0;
    }
  }

  private validateMode(): void {
    if (!this.game || this.mode === 'none') return;
    if (!this.modeEligible(this.mode, this.selectionModel.roles())) this.cancelMode(false);
  }

  selectAllArmy(): void {
    const game = this.game;
    if (!game) return;
    const ids: Entity[] = [];
    for (const e of game.units) {
      if (game.getOwner(e) === game.localPlayer && !game.getUnit(e)?.transport) ids.push(e);
    }
    this.selectGroup(ids, false);
  }

  selectAllMilitary(): void {
    const game = this.game;
    if (!game) return;
    const ids: Entity[] = [];
    for (const e of game.units) {
      if (game.getOwner(e) !== game.localPlayer) continue;
      const u = game.getUnit(e);
      if (!u || u.transport || u.canBuild || u.def.weapons.length === 0) continue;
      ids.push(e);
    }
    this.selectGroup(ids, false);
  }

  selectAllBuildersOnScreen(): void {
    const game = this.game;
    const renderer = this.renderer;
    if (!game || !renderer) return;
    const ids: Entity[] = [];
    for (const e of game.units) {
      if (game.getOwner(e) !== game.localPlayer) continue;
      const u = game.getUnit(e);
      if (!u?.canBuild || u.transport) continue;
      const pos = renderer.entityScreenPosition(e);
      if (!pos) continue;
      if (pos.x < 0 || pos.y < 0 || pos.x > renderer.width || pos.y > renderer.height) continue;
      ids.push(e);
    }
    this.selectGroup(ids, false);
  }

  assignControlGroup(index: number): void {
    const count = this.selectionModel.assignGroup(index);
    if (count) this.hud?.showToast(`GROUP ${index + 1} ASSIGNED · ${count}`, 'var(--ice)');
  }

  appendControlGroup(index: number): void {
    const count = this.selectionModel.appendGroup(index);
    if (count) this.hud?.showToast(`GROUP ${index + 1} · ${count}`, 'var(--ice)');
  }

  recallControlGroup(index: number, additive: boolean): void {
    const ids = this.selectionModel.recallGroup(index);
    if (!ids.length && !additive) return;
    this.selectGroup(ids, additive);
  }

  controlGroupCounts(): number[] {
    return this.selectionModel.controlGroupCounts();
  }

  selectIdleWork(kind: 'builders' | 'factories'): number {
    const game = this.game;
    if (!game) return 0;
    const local = game.localPlayer;
    const ids: Entity[] = [];
    if (kind === 'builders') {
      for (const e of game.unitsOf(local)) {
        const u = game.getUnit(e);
        if (u?.canBuild && !u.transport && u.orders.length === 0) ids.push(e);
      }
      if (ids.length) {
        this.selectGroup(ids, false);
        this.hud?.showToast(
          `${ids.length} IDLE CONSTRUCTOR${ids.length === 1 ? '' : 'S'} SELECTED`,
          'var(--ice)',
          'engineer',
        );
      } else {
        this.hud?.showToast('NO IDLE CONSTRUCTORS', 'var(--flag)');
      }
      return ids.length;
    }
    for (const e of game.buildingsOf(local)) {
      const b = game.getBuilding(e);
      if (b?.active && b.def?.production && !b.paused && b.queue.length === 0) ids.push(e);
    }
    if (!ids.length) {
      this.hud?.showToast('NO IDLE FACTORIES', 'var(--flag)');
      return 0;
    }
    const current = this.selectionModel.selection;
    const next = ids.find((e) => !current.has(e)) ?? ids[0]!;
    this.selectGroup([next], false);
    this.focusEntity(next);
    this.hud?.showToast('IDLE FACTORY SELECTED', 'var(--ice)', 'factory');
    return 1;
  }

  stopSelected(): void {
    this.orders.stopSelected();
  }

  toggleWorkSelected(): void {
    this.hud?.toggleWorkSelected();
  }

  openBuildMenu(): void {
    const game = this.game;
    if (!game) return;
    const builders = [...this.selection].filter((e) => game.getUnit(e)?.canBuild);
    if (!builders.length) {
      const commander = game.units.find(
        (e) => game.getOwner(e) === game.localPlayer && game.getUnit(e)?.def.id === 'commander',
      );
      if (commander) this.selectGroup([commander], false);
    }
    if (this.mode !== 'none' && this.mode !== 'build') this.cancelMode(false);
    this.hud?.focusBuildMenu();
  }

  startMode(mode: Exclude<InteractionMode, 'none' | 'build'>): void {
    const game = this.game;
    if (!game || !this.active || this.isPaused || game.gameOver) return;
    if (!this.modeEligible(mode, this.selectionModel.roles())) return;
    this.cancelMode(false);
    this.mode = mode;
    this.placementDefId = null;
    this.renderer?.hideBuildGhost();
    this.applyBodyMode();
    this.hud?.setPlacementInfo(null);
    this.hud?.refresh();
  }

  startPlacement(defId: string): void {
    const game = this.game;
    if (!game || !this.active || this.isPaused || game.gameOver) return;
    const defs = this.defs;
    if (!defs) return;
    const { BUILDING_DEFS, builderCanConstruct, requiredBuilderTier } = defs;
    if (!BUILDING_DEFS[defId]) return;
    const def = BUILDING_DEFS[defId];
    const requiredTier = requiredBuilderTier(def);
    let builders = [...this.selection].filter((e) => {
      const u = game.getUnit(e);
      return (
        !!u?.canBuild &&
        builderCanConstruct(def, u.builderTier ?? 1, u.def.domain)
      );
    });
    if (!builders.length) {
      const commander = game.units.find((e) => {
        const u = game.getUnit(e);
        return (
          game.getOwner(e) === game.localPlayer &&
          !!u?.canBuild &&
          builderCanConstruct(def, u.builderTier ?? 1, u.def.domain)
        );
      });
      if (commander) {
        this.selectGroup([commander], false);
        builders = [commander];
      }
    }
    if (!builders.length) {
      this.hud?.showToast(
        def.requiredBuilderDomain === 'water'
          ? requiredTier > 1
            ? 'REQUIRES A TIER 2 NAVAL CONSTRUCTOR'
            : 'REQUIRES A NAVAL CONSTRUCTOR'
          : requiredTier > 1
            ? 'REQUIRES A TIER 2 FIELD ENGINEER'
            : 'NO CONSTRUCTOR AVAILABLE',
        'var(--flag)',
      );
      return;
    }
    this.cancelMode(false);
    this.mode = 'build';
    this.placementDefId = defId;
    this.applyBodyMode();
    this.renderer?.hideBuildGhost();
    this.input?.resetPlacementHover();
    this.hud?.setPlacementInfo(null);
    this.hud?.refresh();
  }

  cancelMode(refresh = true): void {
    this.mode = 'none';
    this.placementDefId = null;
    this.renderer?.hideBuildGhost();
    this.renderer?.setHoverCell(-1);
    this.input?.resetPlacementHover();
    this.hud?.setPlacementInfo(null);
    this.applyBodyMode();
    if (refresh) this.hud?.refresh();
  }

  private applyBodyMode(): void {
    const body = document.body;
    for (const cls of [
      'mode-attack',
      'mode-repair',
      'mode-assist',
      'mode-transport',
      'mode-rally',
      'mode-build',
    ]) {
      body.classList.remove(cls);
    }
    if (this.mode === 'attackMove' || this.mode === 'patrol') body.classList.add('mode-attack');
    else if (this.mode === 'repair') body.classList.add('mode-repair');
    else if (this.mode === 'assist') body.classList.add('mode-assist');
    else if (this.mode === 'load' || this.mode === 'unload') body.classList.add('mode-transport');
    else if (this.mode === 'rally') body.classList.add('mode-rally');
    else if (this.mode === 'build') body.classList.add('mode-build');
  }

  alert(x: number, z: number, color?: string): void {
    this.overlay?.alert(x, z, color);
  }

  issue(cmd: Command): void {
    this.orders.issue(cmd);
  }

  contextOrder(cell: number, target: Entity, queue: boolean): void {
    this.orders.contextOrder(cell, target, queue);
  }

  minimapOrder(x: number, z: number): void {
    this.orders.minimapOrder(x, z);
  }

  // ── Focus helpers ───────────────────────────────────────────────────────

  focusBase(): void {
    const game = this.game;
    const renderer = this.renderer;
    if (!game || !renderer) return;
    let target = game.units.find(
      (e) => game.getOwner(e) === game.localPlayer && game.getUnit(e)?.def.id === 'commander',
    );
    if (target) {
      renderer.applyCameraFocus(target);
    } else {
      const start = game.startCellForPlayer[game.localPlayer];
      if (start !== undefined) renderer.cameraRig.focusCell(start);
    }
  }

  focusEntity(e: Entity): void {
    if (!this.game || !this.renderer || !this.game.isAlive(e)) return;
    this.renderer.applyCameraFocus(e);
    this.renderer.cameraRig.setDistance(80);
    this.hud?.hideTooltip();
  }

  focusWorld(x: number, z: number): void {
    this.renderer?.cameraRig.focusWorld(x, z);
  }

  focusHomeBase(): void {
    const game = this.game;
    const renderer = this.renderer;
    if (!game || !renderer) return;
    const cell = game.startCellForPlayer[game.localPlayer];
    if (cell === undefined || cell < 0) return;
    renderer.cameraRig.focusCell(cell);
    this.refreshHover();
  }

  fitTheater(): void {
    const game = this.game;
    const renderer = this.renderer;
    if (!game || !renderer) return;
    const bounds = game.map.bounds;
    renderer.cameraRig.focusWorld(
      (bounds.minX + bounds.maxX) / 2,
      (bounds.minZ + bounds.maxZ) / 2,
    );
    renderer.cameraRig.setDistance(260);
    this.refreshHover();
  }

  setHovered(e: Entity): void {
    this.hovered = e;
  }

  setDragRect(rect: DragRect | null): void {
    this.dragRect = rect;
  }

  private pruneSelection(): void {
    this.selectionModel.prune();
  }

  debugStats(): string {
    const game = this.game;
    if (!game) return '';
    return (
      `${this.backendLabel} · ${this.frameLoop.fps.toFixed(0)} FPS · T${game.tick} · ` +
      `U${game.units.length} B${game.buildings.length} P${game.projectiles.length} · ` +
      `CHK ${game.checksumsEnabled ? game.lastChecksum.toString(16).toUpperCase() : 'OFF'} · ` +
      `R${Math.round((this.renderer?.resolutionScale ?? 1) * 100)}% · [F3 HIDE]`
    );
  }

  // ── Loading UI ──────────────────────────────────────────────────────────

  private showLoading(status: string): void {
    this.loading.show(status);
  }

  private showLoadingError(message: string): void {
    this.loading.showError(message);
    this.menu.hide();
  }
}
