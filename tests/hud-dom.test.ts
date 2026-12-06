// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HUDHost } from '../src/ui/hud';
import { HUD } from '../src/ui/hud';
import { commander, findAnchor, freeGroundCells, passiveGame, spawn } from './helpers';
import type { Game } from '../src/sim/game';
import { BUILDING_DEFS, UNIT_DEFS } from '../src/sim/defs';
import type { SceneRenderer } from '../src/render/renderer';

beforeAll(() => {
  const base: Record<string, unknown> = {
    createImageData: (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    strokeRect: vi.fn(),
    putImageData: vi.fn(),
    fillText: vi.fn(),
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    lineWidth: 1,
    fillStyle: '',
    strokeStyle: '',
    font: '',
    textAlign: 'center',
  };
  const context = new Proxy(base, {
    get(target, key: string) {
      if (key in target) return target[key];
      const fn = vi.fn();
      target[key] = fn;
      return fn;
    },
    set(target, key: string, value) {
      target[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  HTMLCanvasElement.prototype.getContext = vi.fn(() => context) as never;
});

function host(canRematch = false): HUDHost {
  return {
    game: null,
    renderer: null,
    selection: new Set(),
    mode: 'none',
    placementDefId: null,
    backendLabel: 'WEBGL2',
    netLabel: '로컬 시뮬',
    isPaused: false,
    canPauseSimulation: () => true,
    selectGroup: vi.fn(),
    recallControlGroup: vi.fn(),
    controlGroupCounts: () => Array.from({ length: 9 }, () => 0),
    chatAvailable: () => false,
    sendChat: () => false,
    selectIdleWork: () => 0,
    alert: vi.fn(),
    focusEntity: vi.fn(),
    focusWorld: vi.fn(),
    focusHomeBase: vi.fn(),
    fitTheater: vi.fn(),
    minimapOrder: vi.fn(),
    issue: vi.fn(),
    startPlacement: vi.fn(),
    startMode: vi.fn(),
    cancelMode: vi.fn(),
    togglePause: vi.fn(),
    quitToMenu: vi.fn(),
    restartMatch: vi.fn(),
    canRematch: () => canRematch,
  };
}

beforeEach(() => {
  document.body.innerHTML = '<div id="ui-root"></div><div id="modal-root"></div>';
});

describe('HUD DOM surface', () => {
  it('mounts hidden, creates toasts and clears them on hide', () => {
    const hud = new HUD(host());
    const root = document.getElementById('hud-root')!;
    expect(root.classList.contains('hidden')).toBe(true);
    root.classList.remove('hidden');
    hud.showToast('TEST TOAST', '#fff');
    expect(document.getElementById('toasts')!.textContent).toContain('TEST TOAST');
    hud.hide();
    expect(root.classList.contains('hidden')).toBe(true);
    expect(document.getElementById('toasts')!.childElementCount).toBe(0);
  });

  it('mounts a live game and updates its panels without throwing', () => {
    const game = passiveGame(9101, 96, 96);
    const renderer = {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer;
    const hud = new HUD(host());
    hud.setGame(game, renderer);
    expect(document.getElementById('hud-root')!.classList.contains('hidden')).toBe(false);
    expect(() => hud.update(0.2)).not.toThrow();
    expect(document.getElementById('map-meta')?.textContent).toBe('96 × 96');
    hud.hide();
  });

  it('requires confirmation before self-destructing a structure', () => {
    const game = passiveGame(9102, 128, 128);
    const cell = findAnchor(game, 'wall', game.getCell(commander(game)), 12);
    expect(cell).toBeGreaterThanOrEqual(0);
    const wall = spawn(game).createBuilding(0, 'wall', cell, true);
    expect(wall).toBeGreaterThan(0);
    const hudHost = host();
    Object.assign(hudHost, { selection: new Set([wall]) });
    const hud = new HUD(hudHost);
    const renderer = {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer;
    hud.setGame(game, renderer);

    document.querySelector<HTMLElement>('[data-action="self-destruct"]')!.click();
    expect(hudHost.issue).not.toHaveBeenCalled();
    const confirm = document.querySelector<HTMLElement>(
      '[data-modal-action="confirm-scuttle"]',
    );
    expect(confirm).not.toBeNull();
    confirm!.click();
    expect(hudHost.issue).toHaveBeenCalledWith({
      t: 'selfDestruct',
      buildings: [wall],
    });
    hud.hide();
  });

  it('scopes production actions to the displayed active factory definition', () => {
    const game = passiveGame(9103, 128, 128);
    const center = game.getCell(commander(game));
    const first = findAnchor(game, 'factory', center, 30);
    expect(first).toBeGreaterThanOrEqual(0);
    const active = spawn(game).createBuilding(0, 'factory', first, true);
    expect(active).toBeGreaterThan(0);
    const second = findAnchor(game, 'factory', center, 40);
    expect(second).toBeGreaterThanOrEqual(0);
    const site = spawn(game).createBuilding(0, 'factory', second, false);
    expect(site).toBeGreaterThan(0);

    const hud = new HUD(host());
    const seam = hud as unknown as {
      contextMode: string;
      contextFactories: number[];
      actionBuildings(game: Game, buildings: number[]): number[];
    };
    seam.contextMode = 'production';
    seam.contextFactories.push(active);
    expect(seam.actionBuildings(game, [active, site])).toEqual([active]);
  });

  it('derives repeat state from the displayed production definition', () => {
    const game = passiveGame(9104, 128, 128);
    const center = game.getCell(commander(game));
    const factoryAnchor = findAnchor(game, 'factory', center, 30);
    expect(factoryAnchor).toBeGreaterThanOrEqual(0);
    const factory = spawn(game).createBuilding(0, 'factory', factoryAnchor, true);
    expect(factory).toBeGreaterThan(0);
    const airpadAnchor = findAnchor(game, 'airpad', center, 30);
    expect(airpadAnchor).toBeGreaterThanOrEqual(0);
    const airpad = spawn(game).createBuilding(0, 'airpad', airpadAnchor, true);
    expect(airpad).toBeGreaterThan(0);
    game.getBuilding(factory)!.repeat = true;
    game.getBuilding(airpad)!.repeat = false;

    const hudHost = host();
    hudHost.selection.add(factory);
    hudHost.selection.add(airpad);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    hud.update(0.2);

    const contextRepeat = document.querySelector<HTMLElement>('[data-action="repeat"]')!;
    const orderRepeat = document.querySelector<HTMLElement>('[data-order="repeat"]')!;
    expect(contextRepeat.textContent).toContain('반복 켜짐');
    expect(orderRepeat.textContent).toContain('반복 켜짐');
    orderRepeat.click();
    expect(hudHost.issue).toHaveBeenCalledWith({
      t: 'setRepeat',
      buildings: [factory],
      enabled: false,
    });
    hud.hide();
  });

  it('holds a local simulation while reference modals are open', () => {
    const game = passiveGame(9108, 96, 96);
    const hudHost = host();
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);

    hud.showManual();
    expect(hudHost.togglePause).toHaveBeenCalledTimes(1);
    hud.hide();

    Object.assign(hudHost, { canPauseSimulation: () => false });
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    hud.showScoreboard();
    expect(hudHost.togglePause).toHaveBeenCalledTimes(1);
    hud.hide();
  });

  it('shows radar, shield, repair and storage ability stats in the dossier', () => {
    const game = passiveGame(9109, 128, 128);
    const center = game.getCell(commander(game));
    const ids = ['radar', 'shield', 'repairBuoy', 'storage'] as const;
    const built: Record<(typeof ids)[number], number> = {
      radar: 0,
      shield: 0,
      repairBuoy: 0,
      storage: 0,
    };
    for (const defId of ids) {
      const cell = findAnchor(game, defId, center, 60);
      expect(cell, defId).toBeGreaterThanOrEqual(0);
      built[defId] = spawn(game).createBuilding(0, defId, cell, true);
      expect(built[defId]).toBeGreaterThan(0);
    }
    const hudHost = host();
    hudHost.selection.add(built.radar);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    const content = (): string => document.getElementById('context-content')?.textContent ?? '';
    expect(content()).toContain('레이더');
    expect(content()).toContain(String(Math.round(BUILDING_DEFS['radar']!.radar!.range)));

    for (const [defId, label] of [
      ['shield', '실드'],
      ['repairBuoy', '수리'],
      ['storage', '저장'],
    ] as const) {
      hudHost.selection.clear();
      hudHost.selection.add(built[defId]);
      hud.refresh();
      expect(content(), defId).toContain(label);
    }
    hud.hide();
  });

  it('refreshes a selected production queue when it drains', () => {
    const game = passiveGame(9110, 96, 96);
    const center = game.getCell(commander(game));
    const cell = findAnchor(game, 'factory', center, 30);
    expect(cell).toBeGreaterThanOrEqual(0);
    const factory = spawn(game).createBuilding(0, 'factory', cell, true);
    expect(factory).toBeGreaterThan(0);
    const queue = game.getBuilding(factory)!.queue;
    queue.push({ defId: 'infantry', progress: 1 });
    const hudHost = host();
    hudHost.selection.add(factory);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    document.querySelector<HTMLElement>('[data-prod-tab="queue"]')!.click();
    expect(document.querySelectorAll('.queue-row')).toHaveLength(1);
    queue.length = 0;
    hud.update(0.3);
    expect(document.querySelectorAll('.queue-row')).toHaveLength(0);
    expect(document.getElementById('context-content')?.textContent).toContain('대기열 비어 있음');
    hud.hide();
  });

  it('isolates the HUD and traps focus while a modal is open', () => {
    const game = passiveGame(9112, 96, 96);
    const hud = new HUD(host());
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    hud.showScoreboard();
    const root = document.getElementById('hud-root')!;
    expect(root.getAttribute('aria-hidden')).toBe('true');
    expect(root.inert).toBe(true);

    (document.activeElement as HTMLElement | null)?.blur();
    const modalRoot = document.getElementById('modal-root')!;
    const modal = modalRoot.querySelector<HTMLElement>('.modal')!;
    const tab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(tab);
    expect(modal.contains(document.activeElement)).toBe(true);

    modalRoot.querySelector<HTMLElement>('[data-modal-action="close"]')!.click();
    expect(root.getAttribute('aria-hidden')).toBeNull();
    expect(root.inert).toBe(false);
    hud.hide();
  });

  it('shows effective production time for the selected facility', () => {
    const game = passiveGame(9113, 96, 96);
    const center = game.getCell(commander(game));
    const cell = findAnchor(game, 'factory2', center, 40);
    expect(cell).toBeGreaterThanOrEqual(0);
    const factory = spawn(game).createBuilding(0, 'factory2', cell, true);
    expect(factory).toBeGreaterThan(0);
    const hudHost = host();
    hudHost.selection.add(factory);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    const card = document.querySelector<HTMLElement>('[data-produce="tank"]');
    const def = BUILDING_DEFS['factory2']!.production!;
    const seconds = UNIT_DEFS['tank']!.buildTime / def.buildPower;
    expect(card?.textContent).toContain(`~${Math.ceil(seconds)}S`);
    expect(card?.dataset['tipUnitTime']).toBe(seconds.toFixed(2));
    hud.hide();
  });

  it('pauses every selected construction site from the dossier action', () => {
    const game = passiveGame(9114, 128, 128);
    const center = game.getCell(commander(game));
    const cells = freeGroundCells(game, center, 3, 30).filter(
      (cell) => game.checkPlacement('wall', cell, 0).ok,
    );
    expect(cells.length).toBeGreaterThanOrEqual(2);
    const first = spawn(game).createBuilding(0, 'wall', cells[0]!, false);
    const second = spawn(game).createBuilding(0, 'wall', cells[1]!, false);
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(0);
    const hudHost = host();
    hudHost.selection.add(first);
    hudHost.selection.add(second);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    document.querySelector<HTMLElement>('[data-action="toggle-work"]')!.click();
    expect(hudHost.issue).toHaveBeenCalledWith({
      t: 'toggleWork',
      buildings: [first, second],
    });
    hud.hide();
  });

  it('pauses only builders from the construction context', () => {
    const game = passiveGame(9116, 128, 128);
    const center = game.getCell(commander(game));
    const siteCell = findAnchor(game, 'wall', center, 36);
    expect(siteCell).toBeGreaterThanOrEqual(0);
    const site = spawn(game).createBuilding(0, 'wall', siteCell, false);
    const builder = spawn(game).createUnit(
      0,
      'engineer',
      freeGroundCells(game, center, 2, 28)[0]!,
    );
    expect(site).toBeGreaterThan(0);
    expect(builder).toBeGreaterThan(0);
    const hudHost = host();
    hudHost.selection.add(site);
    hudHost.selection.add(builder);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    document.querySelector<HTMLElement>('[data-action="toggle-work"]')!.click();
    expect(hudHost.issue).toHaveBeenCalledWith({
      t: 'toggleWork',
      units: [builder],
    });
    hud.hide();
  });

  it('preserves focus on queue cancel buttons across refreshes', () => {
    const game = passiveGame(9119, 96, 96);
    const center = game.getCell(commander(game));
    const factory = spawn(
      game,
    ).createBuilding(0, 'factory2', findAnchor(game, 'factory2', center, 40), true);
    expect(factory).toBeGreaterThan(0);
    const building = game.getBuilding(factory)!;
    building.queue.push({ defId: 'tank', progress: 0.1 });
    const hudHost = host();
    hudHost.selection.add(factory);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    document.querySelector<HTMLElement>('[data-prod-tab="queue"]')!.click();
    const cancel = document.querySelector<HTMLElement>('[data-cancel-prod]');
    expect(cancel).not.toBeNull();
    const expectedFocus = `[data-cancel-prod="${cancel!.dataset['cancelProd']}"][data-building="${cancel!.dataset['building']}"]`;
    cancel!.focus();
    building.queue.push({ defId: 'infantry', progress: 0 });
    hud.update(0.1);
    const focused = document.activeElement as HTMLElement | null;
    expect(focused?.matches(expectedFocus)).toBe(true);
    hud.hide();
  });

  it('does not toggle repeat on an inactive production site', () => {
    const game = passiveGame(9120, 96, 96);
    const center = game.getCell(commander(game));
    const site = spawn(
      game,
    ).createBuilding(0, 'factory2', findAnchor(game, 'factory2', center, 40), false);
    expect(site).toBeGreaterThan(0);
    const hudHost = host();
    hudHost.selection.add(site);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    hud.toggleRepeatSelected();
    expect(hudHost.issue).not.toHaveBeenCalledWith(
      expect.objectContaining({ t: 'setRepeat' }),
    );
    hud.hide();
  });

  it('reflects paused state on the command-bar pause control', () => {
    const game = passiveGame(9121, 96, 96);
    const hudHost = host();
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    const button = document.getElementById('pause-btn')!;
    expect(button.getAttribute('aria-label')).toBe('시뮬레이션 일시정지');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    hudHost.isPaused = true;
    hud.setPausedView(true);
    expect(button.getAttribute('aria-label')).toBe('시뮬레이션 재개');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    hud.hide();
  });

  it('unifies mixed production pause state instead of inverting every facility', () => {
    const game = passiveGame(9115, 128, 128);
    const center = game.getCell(commander(game));
    const firstCell = freeGroundCells(game, center, 3, 44).find(
      (cell) => game.checkPlacement('factory2', cell, 0).ok,
    );
    expect(firstCell).toBeGreaterThanOrEqual(0);
    const first = spawn(game).createBuilding(0, 'factory2', firstCell!, true);
    expect(first).toBeGreaterThan(0);
    const secondCell = freeGroundCells(game, center, 3, 64).find(
      (cell) => game.checkPlacement('factory2', cell, 0).ok,
    );
    expect(secondCell).toBeGreaterThanOrEqual(0);
    const second = spawn(game).createBuilding(0, 'factory2', secondCell!, true);
    expect(second).toBeGreaterThan(0);
    game.getBuilding(first)!.paused = true;
    const hudHost = host();
    hudHost.selection.add(first);
    hudHost.selection.add(second);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    document.querySelector<HTMLElement>('[data-action="toggle-work"]')!.click();
    expect(hudHost.issue).toHaveBeenCalledWith({
      t: 'toggleWork',
      buildings: [second],
    });
    hud.hide();
  });

  it('pauses single-player time while scuttle is being confirmed', () => {
    const game = passiveGame(9117, 96, 96);
    const center = game.getCell(commander(game));
    const site = spawn(game).createBuilding(0, 'wall', findAnchor(game, 'wall', center, 30), false);
    expect(site).toBeGreaterThan(0);
    const hudHost = host();
    hudHost.selection.add(site);
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    hud.confirmSelfDestruct();
    expect(hudHost.togglePause).toHaveBeenCalledTimes(1);
    hud.hide();
  });

  it('unpauses before delivering a scuttle confirmed after a blur', () => {
    const game = passiveGame(9118, 96, 96);
    const site = spawn(
      game,
    ).createBuilding(0, 'wall', findAnchor(game, 'wall', game.getCell(commander(game)), 30), false);
    expect(site).toBeGreaterThan(0);
    const hudHost = host();
    hudHost.selection.add(site);
    hudHost.isPaused = true;
    const hud = new HUD(hudHost);
    hud.setGame(game, {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer);
    hud.confirmSelfDestruct();
    document.querySelector<HTMLElement>('[data-modal-action="confirm-scuttle"]')!.click();
    expect(hudHost.togglePause).toHaveBeenCalledTimes(1);
    expect(hudHost.issue).toHaveBeenCalledWith({ t: 'selfDestruct', buildings: [site] });
    hud.hide();
  });

  it('defers the results modal for 900 ms and ignores stale games', () => {
    vi.useFakeTimers();
    const game = passiveGame(9105, 96, 96);
    const renderer = {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer;
    const hud = new HUD(host(true));
    hud.setGame(game, renderer);
    const seam = hud as unknown as {
      handleEvent(event: { type: 'gameOver'; winnerTeam: number }): void;
    };
    seam.handleEvent({ type: 'gameOver', winnerTeam: 0 });
    vi.advanceTimersByTime(899);
    expect(document.querySelector('.result-table')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.querySelector('.result-table')).not.toBeNull();
    const nextGame = passiveGame(9106, 96, 96);
    hud.setGame(nextGame, renderer);
    seam.handleEvent({ type: 'gameOver', winnerTeam: 0 });
    hud.setGame(passiveGame(9107, 96, 96), renderer);
    vi.advanceTimersByTime(900);
    expect(document.getElementById('modal-root')!.classList.contains('open')).toBe(false);
    hud.hide();
    vi.useRealTimers();
  });

  it('routes terminal modal actions and result rematches', () => {
    const game = passiveGame(9102, 96, 96);
    const renderer = {
      cameraRig: { centerX: 0, centerZ: 0, yawAngle: 0, zoom: 100 },
    } as unknown as SceneRenderer;
    const modalHost = host(true);
    const hud = new HUD(modalHost);
    hud.setGame(game, renderer);
    hud.showMatchStopped('test');
    expect(document.getElementById('modal-root')!.classList.contains('open')).toBe(true);
    expect(hud.escapePressed()).toBe(true);
    document
      .querySelector<HTMLElement>('[data-modal-action="confirm-quit"]')!
      .click();
    expect(modalHost.quitToMenu).toHaveBeenCalledTimes(1);

    hud.setGame(game, renderer);
    hud.showResults(0);
    expect(document.querySelector('.result-table')?.textContent).toContain('ALPHA');
    document.querySelector<HTMLElement>('[data-modal-action="rematch"]')!.click();
    expect(modalHost.restartMatch).toHaveBeenCalledTimes(1);
    hud.hide();
  });
});