import type { App } from './app';
import type { Entity } from './sim/ecs';
import {
  BUILDABLE_BUILDINGS,
  BUILDING_DEFS,
  UNIT_DEFS,
  type BuildingDef,
  type UnitDef,
} from './sim/defs';
import type { Command } from './sim/types';
import { getPreferences, type CameraSpeed, type Preferences } from './ui/preferences';

const CAMERA_SPEED: Record<CameraSpeed, number> = {
  slow: 0.68,
  normal: 1,
  fast: 1.45,
};

// Alt+card hotkeys are static definition data; resolve them once instead of
// scanning every def per keypress.
const UNIT_HOTKEYS = new Map<string, UnitDef[]>();
for (const def of Object.values(UNIT_DEFS)) {
  const hotkey = def.hotkey?.toLowerCase();
  if (!hotkey) continue;
  const list = UNIT_HOTKEYS.get(hotkey);
  if (list) list.push(def);
  else UNIT_HOTKEYS.set(hotkey, [def]);
}
const BUILDING_HOTKEYS = new Map<string, BuildingDef>();
for (const id of BUILDABLE_BUILDINGS) {
  const def = BUILDING_DEFS[id];
  const hotkey = def?.hotkey?.toLowerCase();
  if (def && hotkey) BUILDING_HOTKEYS.set(hotkey, def);
}

export function groupMoveCommand(
  mode: 'attackMove' | 'patrol',
  units: Entity[],
  cell: number,
  queue: boolean,
): Command {
  if (mode === 'patrol') return { t: 'patrol', units, cell, queue };
  return { t: 'move', units, cell, attackMove: true, queue };
}

/**
 * RTS pointer + keyboard controller.
 *
 * Pointer picking is screen-space against projected entity centers (not
 * raycasting instanced meshes); ground picking is terrain-aware math. Modes
 * (attack-move, repair, assist, rally, build) are owned by App so the HUD can
 * display them consistently.
 */
export class InputController {
  private app: App;
  private viewport: HTMLElement;
  private keys = new Set<string>();
  private pointerX = 0;
  private pointerY = 0;
  private pointerClientX = 0;
  private pointerClientY = 0;
  private pointerInside = false;
  private hoverDirty = true;
  private hoverLastMs = 0;
  private lastHoverCell = -2;
  private lastPlacementKey = '';
  private ghostVisible = false;
  private placementVisible = false;
  private prefs: Preferences = getPreferences();
  private debugTimer = 0;
  private lastCameraX = Infinity;
  private lastCameraZ = Infinity;
  private lastCameraDistance = Infinity;
  private lastCameraYaw = Infinity;
  private leftDown = false;
  private dragged = false;
  private buildDragging = false;
  private gesturePointerId = -1;
  private dragStartX = 0;
  private dragStartY = 0;
  private panning = false;
  private panLastX = 0;
  private panLastY = 0;
  private lastHovered = 0;
  private listeners: Array<() => void> = [];
  private debugVisible = false;
  private viewportLeft = 0;
  private viewportTop = 0;
  private viewportRight = 0;
  private viewportBottom = 0;
  private readonly modalRoot: HTMLElement | null;

  constructor(app: App, viewport: HTMLElement) {
    this.app = app;
    this.viewport = viewport;
    this.modalRoot = document.getElementById('modal-root');
  }

  attach(): void {
    this.updateViewportOrigin();
    this.bind(window, 'resize', () => this.updateViewportOrigin());
    this.bind(window, 'keydown', (e) => this.onKeyDown(e as KeyboardEvent));
    this.bind(window, 'keyup', (e) => {
      this.keys.delete((e as KeyboardEvent).key.toLowerCase());
    });
    this.bind(window, 'blur', () => {
      this.keys.clear();
      this.cancelPointerGesture();
    });
    this.bind(this.viewport, 'pointerdown', (e) => this.onPointerDown(e as PointerEvent));
    this.bind(window, 'pointerup', (e) => this.onPointerUp(e as PointerEvent));
    this.bind(window, 'pointermove', (e) => this.onPointerMove(e as PointerEvent));
    this.bind(window, 'pointercancel', (e) => this.onPointerLoss(e as PointerEvent));
    this.bind(window, 'lostpointercapture', (e) => this.onPointerLoss(e as PointerEvent));
    this.bind(this.viewport, 'pointerleave', (e) => {
      const pe = e as PointerEvent;
      if (
        (this.leftDown || this.panning || this.buildDragging) &&
        this.gesturePointerId >= 0 &&
        pe.pointerId !== this.gesturePointerId
      ) {
        return;
      }
      this.pointerInside = false;
      if (this.panning) {
        this.panLastX = pe.clientX;
        this.panLastY = pe.clientY;
      }
      this.app.setHovered(0);
      this.app.hud?.hideTooltip();
      this.clearHoverArtifacts();
      this.lastHovered = 0;
    });
    this.bind(window, 'hexrts:preferences', (e) => {
      const detail = (e as CustomEvent<Preferences>).detail;
      this.prefs = detail ? { ...detail } : getPreferences();
    });
    this.bind(this.viewport, 'contextmenu', (e) => (e as MouseEvent).preventDefault());
    this.bind(this.viewport, 'wheel', (e) => {
      const we = e as WheelEvent;
      we.preventDefault();
      const zoom = CAMERA_SPEED[this.prefs.zoomSpeed] ?? 1;
      // deltaMode is lines (1) or pages (2) on some devices/browsers; treating
      // all three modes as pixels made line-mode wheels barely zoom.
      const modeScale =
        we.deltaMode === 1 ? 16 : we.deltaMode === 2 ? (this.app.renderer?.height ?? 800) : 1;
      this.app.renderer?.cameraRig.zoomBy(we.deltaY * modeScale * zoom);
      this.hoverDirty = true;
    }, { passive: false });
    this.bind(this.viewport, 'dblclick', (e) => this.onDoubleClick(e as MouseEvent));
  }

  detach(): void {
    for (const off of this.listeners) off();
    this.listeners.length = 0;
    this.keys.clear();
    this.cancelPointerGesture();
    this.clearHoverArtifacts();
    this.lastHovered = 0;
    this.lastHoverCell = -2;
  }

  private bind(
    target: EventTarget,
    type: string,
    fn: (e: Event) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, fn, options);
    this.listeners.push(() => target.removeEventListener(type, fn, options));
  }

  /** Abort any held pointer gesture after blur/cancel/lost capture. */
  private cancelPointerGesture(): void {
    if (this.gesturePointerId >= 0) {
      try {
        if (this.viewport.hasPointerCapture(this.gesturePointerId)) {
          this.viewport.releasePointerCapture(this.gesturePointerId);
        }
      } catch {
        // Synthetic pointers may not have an active capture.
      }
    }
    this.leftDown = false;
    this.dragged = false;
    this.buildDragging = false;
    this.panning = false;
    this.pointerInside = false;
    this.gesturePointerId = -1;
    this.app.setDragRect(null);
  }

  private capturePointer(e: PointerEvent): void {
    try {
      this.viewport.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic/unsupported pointers still work without capture.
    }
  }

  private onPointerLoss(e: PointerEvent): void {
    if (!this.leftDown && !this.panning && !this.buildDragging) return;
    if (this.gesturePointerId >= 0 && e.pointerId !== this.gesturePointerId) return;
    const target = e.target;
    if (target !== this.viewport && !(target instanceof Node && this.viewport.contains(target))) {
      return;
    }
    this.cancelPointerGesture();
  }

  update(dt: number): void {
    const app = this.app;
    const renderer = app.renderer;
    if (!renderer) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    if (this.modalRoot?.classList.contains('open')) {
      this.keys.clear();
      return;
    }
    const k = this.keys;
    const dx = (k.has('d') || k.has('arrowright') ? 1 : 0) - (k.has('a') || k.has('arrowleft') ? 1 : 0);
    const dy = (k.has('w') || k.has('arrowup') ? 1 : 0) - (k.has('s') || k.has('arrowdown') ? 1 : 0);
    const pan = CAMERA_SPEED[this.prefs.cameraSpeed] ?? 1;
    renderer.cameraRig.panKeys(dx, dy, dt * pan);
    renderer.cameraRig.rotate(
      ((k.has('e') ? 1 : 0) - (k.has('q') ? 1 : 0)) * dt * 1.15,
    );
    if (this.debugVisible) {
      this.debugTimer += dt;
      if (this.debugTimer >= 0.2) {
        this.debugTimer = 0;
        app.hud?.showFps(app.debugStats());
      }
    }
  }

  /** Re-project the pointer after the renderer has advanced the camera. */
  refreshHover(): void {
    const renderer = this.app.renderer;
    if (!renderer) return;
    const now = performance.now();
    if (now - this.hoverLastMs < 1000 / 30) return;
    const viewX = renderer.cameraRig.centerX;
    const viewZ = renderer.cameraRig.centerZ;
    if (
      viewX !== this.lastCameraX ||
      viewZ !== this.lastCameraZ ||
      renderer.cameraRig.zoom !== this.lastCameraDistance ||
      renderer.cameraRig.yawAngle !== this.lastCameraYaw
    ) {
      this.lastCameraX = viewX;
      this.lastCameraZ = viewZ;
      this.lastCameraDistance = renderer.cameraRig.zoom;
      this.lastCameraYaw = renderer.cameraRig.yawAngle;
      this.hoverDirty = true;
    }
    if (this.pointerInside && this.hoverDirty) {
      this.hoverDirty = false;
      this.hoverLastMs = now;
      this.updateHover(this.pointerClientX, this.pointerClientY);
    }
  }

  private updateViewportOrigin(): void {
    const rect = this.viewport.getBoundingClientRect();
    this.viewportLeft = rect.left;
    this.viewportTop = rect.top;
    this.viewportRight = rect.right;
    this.viewportBottom = rect.bottom;
  }

  private readonly localPointScratch = { x: 0, y: 0 };

  private localPoint(e: PointerEvent | MouseEvent | WheelEvent): { x: number; y: number } {
    this.localPointScratch.x = e.clientX - this.viewportLeft;
    this.localPointScratch.y = e.clientY - this.viewportTop;
    return this.localPointScratch;
  }

  private onKeyDown(e: KeyboardEvent): void {
    const app = this.app;
    if (!app.active) return;
    const key = e.key.toLowerCase();
    const altGraph = e.getModifierState('AltGraph');
    const modified = e.altKey || altGraph;
    // Text entry owns keys while typing, but Escape and the manual's own F1
    // toggle must still reach the modal. Chat inputs stop Escape themselves.
    const target = e.target as HTMLElement | null;
    const active = document.activeElement as HTMLElement | null;
    const editing = (el: HTMLElement | null): boolean =>
      !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
    const nativeActivation = (el: HTMLElement | null): boolean =>
      !!el &&
      el.matches(
        'button, a[href], select, summary, [role="button"], [role="tab"], [role="menuitem"], [role="option"]',
      );
    const nativeTabTarget = (el: HTMLElement | null): boolean =>
      nativeActivation(el) || el?.getAttribute('role') === 'application';
    const panKey =
      key === 'w' ||
      key === 'a' ||
      key === 's' ||
      key === 'd' ||
      key === 'q' ||
      key === 'e' ||
      key === 'arrowup' ||
      key === 'arrowdown' ||
      key === 'arrowleft' ||
      key === 'arrowright';
    if (e.repeat) {
      // Browsers only emit repeats for a still-held key. Re-arm camera keys
      // after a modal, manual, or focus transition cleared the held-key set.
      const modalOpen = this.modalRoot?.classList.contains('open') ?? false;
      if (
        panKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !modified &&
        !editing(target) &&
        !editing(active) &&
        !modalOpen
      ) {
        this.keys.add(key);
      }
      return;
    }
    if (key === 'escape') {
      if (e.isComposing) return;
      e.preventDefault();
      if (app.hud?.escapePressed()) return;
      if (app.mode !== 'none') {
        app.cancelMode();
        return;
      }
      if (app.active && !app.game?.gameOver) app.togglePause();
      return;
    }
    if (editing(target) || editing(active)) {
      const manualSearch =
        (target instanceof HTMLElement && target.hasAttribute('data-manual-search')) ||
        (active instanceof HTMLElement && active.hasAttribute('data-manual-search'));
      if (key === 'f1' && manualSearch) {
        e.preventDefault();
        app.hud?.toggleManual();
      }
      return;
    }
    if (key === 'f1' || key === '?') {
      e.preventDefault();
      app.hud?.toggleManual();
      return;
    }
    const modalOpen = this.modalRoot?.classList.contains('open') ?? false;
    if (modalOpen) return;
    // Native Tab/Space/Enter must keep working when focus is on a HUD control.
    // Intercepting them made the interface unusable for keyboard navigation.
    if (key === 'tab' && nativeTabTarget(active)) return;
    if ((key === ' ' || key === 'enter') && nativeActivation(active)) return;
    if (key === 'f3') {
      e.preventDefault();
      this.debugVisible = !this.debugVisible;
      if (!this.debugVisible) app.hud?.showFps(null);
      return;
    }
    // Card hotkeys must win over plain navigation keys: Alt+F is the printed
    // factory card binding, not the plain F focus-selection command. AltGr is
    // a text-composition modifier even on platforms that also report altKey.
    if (e.altKey && !altGraph) {
      e.preventDefault();
      this.handleCardHotkey(key);
      return;
    }
    // AltGr is text composition; it must not fall through into Ctrl/Meta or
    // plain gameplay hotkeys on layouts that also set ctrlKey.
    if (altGraph) return;
    if (key === 'enter' && app.hud?.focusChat()) {
      e.preventDefault();
      return;
    }
    // Modified chords (Ctrl+A army select, Alt card hotkeys, browser shortcuts)
    // must not leak into the held-key camera set.
    if (!e.ctrlKey && !e.metaKey && !modified) this.keys.add(key);
    if (app.isPaused || !app.game || app.game.gameOver) return;

    if (key === 'home') {
      e.preventDefault();
      app.focusHomeBase();
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !modified && (key === '.' || key === '/')) {
      e.preventDefault();
      app.selectIdleWork(key === '.' ? 'builders' : 'factories');
      return;
    }
    const digitMatch = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
    const digitKey = modified
      ? undefined
      : /^[1-9]$/.test(key)
        ? key
        : e.code.startsWith('Numpad')
          ? undefined
          : digitMatch?.[1];
    if (digitKey) {
      e.preventDefault();
      const index = Number(digitKey) - 1;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey) {
        app.appendControlGroup(index);
      } else if (e.ctrlKey || e.metaKey) {
        app.assignControlGroup(index);
      } else if (e.shiftKey) {
        app.recallControlGroup(index, true);
      } else {
        app.recallControlGroup(index, false);
      }
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (key === 'a') {
        e.preventDefault();
        if (e.shiftKey) app.selectAllMilitary();
        else app.selectAllArmy();
        return;
      }
      if (key === 'b' && e.shiftKey) {
        e.preventDefault();
        app.selectAllBuildersOnScreen();
        return;
      }
      return;
    }
    if (key === ' ') {
      e.preventDefault();
      app.focusBase();
      return;
    }
    if (key === 'f') {
      const first = app.selection.values().next().value as Entity | undefined;
      if (first !== undefined) app.focusEntity(first);
      return;
    }
    if (key === 'b') {
      e.preventDefault();
      app.openBuildMenu();
      return;
    }
    if (key === 't') {
      app.startMode('attackMove');
      return;
    }
    if (key === 'p') {
      app.startMode('patrol');
      return;
    }
    if (key === 'x') {
      app.stopSelected();
      return;
    }
    if (key === 'r') {
      app.startMode('repair');
      return;
    }
    if (key === 'g') {
      app.startMode('assist');
      return;
    }
    if (key === 'y') {
      app.startMode('rally');
      return;
    }
    if (key === 'l') {
      app.startMode('load');
      return;
    }
    if (key === 'u') {
      app.startMode('unload');
      return;
    }
    if (key === 'h') {
      app.toggleWorkSelected();
      return;
    }
    if (key === 'delete' || key === 'backspace') {
      app.hud?.confirmSelfDestruct();
      return;
    }
    if (key === 'z') {
      app.hud?.toggleRepeatSelected();
      return;
    }
    if (key === 'tab') {
      e.preventDefault();
      app.hud?.cycleBuildCategory(e.shiftKey ? -1 : 1);
    }
  }

  private handleCardHotkey(key: string): void {
    const app = this.app;
    const game = app.game;
    if (!game) return;
    const selected = [...app.selection];
    const factories = selected.filter((e) => {
      const b = game.getBuilding(e);
      return b && b.active && !!b.def?.production;
    });
    // A selected constructor makes the build palette the explicit context;
    // do not let an overlapping factory card hotkey steal the binding.
    const builders = selected.filter((e) => game.getUnit(e)?.canBuild);
    if (builders.length) {
      const def = BUILDING_HOTKEYS.get(key);
      if (def) app.startPlacement(def.id);
      return;
    }
    if (!factories.length) return;
    const primary = game.getBuilding(factories[0]!);
    const production = primary?.def?.production;
    if (!primary || !production) return;
    const matchingUnits = UNIT_HOTKEYS.get(key) ?? [];
    const chosen = matchingUnits.filter((def) => production.units.includes(def.id));
    // Only the primary facility group is displayed. Refuse ambiguous or
    // hidden-roster bindings instead of guessing which card the player saw.
    if (chosen.length !== 1) return;
    const def = chosen[0]!;
    app.issue({
      t: 'produce',
      buildings: factories.filter(
        (e) => game.getBuilding(e)?.defId === primary.defId,
      ),
      defId: def.id,
      count: 1,
    });
  }

  private onPointerDown(e: PointerEvent): void {
    const app = this.app;
    if (!app.game || !app.renderer) return;
    if ((this.leftDown || this.panning || this.buildDragging) && this.gesturePointerId >= 0) {
      if (e.pointerId !== this.gesturePointerId) return;
      const activeButton = this.leftDown ? 0 : this.panning ? 1 : 2;
      if (e.button !== activeButton) return;
      // A lost pointerup must not leave a stale marquee origin or swallow the
      // next press from the same pointer.
      this.cancelPointerGesture();
    }
    const p = this.localPoint(e);
    this.pointerX = p.x;
    this.pointerY = p.y;
    this.pointerClientX = e.clientX;
    this.pointerClientY = e.clientY;
    this.pointerInside = true;
    if (e.button === 1) {
      this.panning = true;
      this.gesturePointerId = e.pointerId;
      this.capturePointer(e);
      this.panLastX = e.clientX;
      this.panLastY = e.clientY;
      e.preventDefault();
      return;
    }
    if (e.button === 2) {
      e.preventDefault();
      if (
        app.mode === 'build' &&
        e.shiftKey &&
        app.placementDefId &&
        !app.isPaused &&
        !app.game.gameOver
      ) {
        this.buildDragging = true;
        this.gesturePointerId = e.pointerId;
        this.capturePointer(e);
        this.dragged = false;
        this.dragStartX = p.x;
        this.dragStartY = p.y;
        app.setDragRect({ x: p.x, y: p.y, w: 0, h: 0 });
        return;
      }
      if (app.mode !== 'none') {
        app.cancelMode();
      } else if (!app.isPaused && !app.game.gameOver) {
        const target = app.renderer.entityAtScreen(p.x, p.y, true);
        const cell = app.renderer.cellAtScreen(p.x, p.y);
        app.contextOrder(cell, target, e.shiftKey);
      }
      return;
    }
    if (e.button !== 0) return;
    if (app.isPaused || app.game.gameOver) return;
    if (app.mode === 'build') {
      this.tryPlace(p.x, p.y, e.shiftKey);
      return;
    }
    if (app.mode !== 'none') {
      this.executeMode(p.x, p.y, e.shiftKey);
      return;
    }
    this.leftDown = true;
    this.gesturePointerId = e.pointerId;
    this.capturePointer(e);
    this.dragged = false;
    this.dragStartX = p.x;
    this.dragStartY = p.y;
    app.setDragRect(null);
  }

  private onPointerMove(e: PointerEvent): void {
    if (
      (this.leftDown || this.panning || this.buildDragging) &&
      this.gesturePointerId >= 0 &&
      e.pointerId !== this.gesturePointerId
    ) {
      return;
    }
    const p = this.localPoint(e);
    this.pointerX = p.x;
    this.pointerY = p.y;
    this.pointerClientX = e.clientX;
    this.pointerClientY = e.clientY;
    this.pointerInside = this.pointerOverViewport(e);
    if (!this.pointerInside) {
      // Do not accumulate the pointer travel across HUD chrome into the next
      // pan delta when the pointer returns to the viewport.
      if (this.panning) {
        this.panLastX = e.clientX;
        this.panLastY = e.clientY;
      }
      return;
    }
    const app = this.app;
    if (!app.game || !app.renderer) return;
    if (this.panning) {
      const dx = e.clientX - this.panLastX;
      const dy = e.clientY - this.panLastY;
      this.panLastX = e.clientX;
      this.panLastY = e.clientY;
      app.renderer.cameraRig.panScreen(dx, dy, app.renderer.height);
      this.hoverDirty = true;
      return;
    }
    if (this.leftDown || this.buildDragging) {
      const dx = p.x - this.dragStartX;
      const dy = p.y - this.dragStartY;
      if (!this.dragged && Math.sqrt(dx * dx + dy * dy) > 6) this.dragged = true;
      if (this.dragged) {
        app.setDragRect({
          x: Math.min(p.x, this.dragStartX),
          y: Math.min(p.y, this.dragStartY),
          w: Math.abs(dx),
          h: Math.abs(dy),
        });
      }
      return;
    }
    this.hoverDirty = true;
  }

  /**
   * Pointer capture retargets move/up events to the viewport, so `e.target`
   * cannot tell whether the pointer is over HUD chrome. Hit-test the topmost
   * element instead, then apply the viewport bounds.
   */
  private pointerOverViewport(e: PointerEvent): boolean {
    if (
      e.clientX < this.viewportLeft ||
      e.clientX > this.viewportRight ||
      e.clientY < this.viewportTop ||
      e.clientY > this.viewportBottom
    ) {
      return false;
    }
    const topmost = document.elementFromPoint(e.clientX, e.clientY) ?? e.target;
    return (
      topmost === this.viewport ||
      (topmost instanceof Node && this.viewport.contains(topmost))
    );
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.gesturePointerId >= 0 && e.pointerId !== this.gesturePointerId) return;
    this.pointerInside = this.pointerOverViewport(e);
    if (e.button === 2 && this.buildDragging) {
      this.gesturePointerId = -1;
      if (this.pointerInside) this.finishBuildDrag(e);
      else {
        this.buildDragging = false;
        this.app.setDragRect(null);
      }
      return;
    }
    if (e.button === 1 && this.panning) {
      this.panning = false;
      this.gesturePointerId = -1;
      return;
    }
    if (e.button !== 0) return;
    const app = this.app;
    if (!this.leftDown) return;
    this.leftDown = false;
    this.gesturePointerId = -1;
    app.setDragRect(null);
    if (!app.game || !app.renderer || app.isPaused || app.game.gameOver) {
      this.dragged = false;
      return;
    }
    if (!this.pointerInside) {
      this.dragged = false;
      return;
    }
    const p = this.localPoint(e);
    if (this.dragged) {
      this.boxSelect(p.x, p.y, e.shiftKey, e.ctrlKey || e.metaKey);
    } else {
      const eUnder = app.renderer.entityAtScreen(p.x, p.y, false);
      if (eUnder) {
        const already = app.selection.has(eUnder);
        if (e.shiftKey) {
          if (already) app.removeFromSelection([eUnder]);
          else app.selectGroup([eUnder], true);
        } else if (!already || app.selection.size > 1) {
          app.selectGroup([eUnder], false);
        }
      } else if (!e.shiftKey) {
        app.selectGroup([], false);
      }
    }
    this.dragged = false;
  }

  private finishBuildDrag(e: PointerEvent): void {
    const app = this.app;
    const game = app.game;
    const renderer = app.renderer;
    this.buildDragging = false;
    this.dragged = false;
    app.setDragRect(null);
    if (!game || !renderer || !app.placementDefId) return;
    const p = this.localPoint(e);
    const dx = p.x - this.dragStartX;
    const dy = p.y - this.dragStartY;
    const builders = [...app.selection].filter((entity) => game.getUnit(entity)?.canBuild);
    if (!builders.length) {
      app.cancelMode();
      return;
    }
    const cells = new Set<number>();
    if (Math.sqrt(dx * dx + dy * dy) < 6) {
      const cell = renderer.cellAtScreen(p.x, p.y);
      if (cell >= 0) cells.add(cell);
    } else {
      const x0 = Math.max(0, Math.min(this.dragStartX, p.x));
      const y0 = Math.max(0, Math.min(this.dragStartY, p.y));
      const x1 = Math.min(renderer.width - 1, Math.max(this.dragStartX, p.x));
      const y1 = Math.min(renderer.height - 1, Math.max(this.dragStartY, p.y));
      const area = Math.max(1, (x1 - x0) * (y1 - y0));
      const step = Math.max(6, Math.sqrt(area / 4096));
      for (let y = y0; y <= y1 && cells.size < 64; y += step) {
        for (let x = x0; x <= x1 && cells.size < 64; x += step) {
          const cell = renderer.cellAtScreen(x, y);
          if (cell >= 0) cells.add(cell);
        }
      }
    }
    const claimed = new Set<number>();
    const anchors: number[] = [];
    for (const cell of [...cells].sort((a, b) => a - b)) {
      if (anchors.length >= 64) break;
      const placement = game.checkPlacement(
        app.placementDefId,
        cell,
        game.localPlayer,
        true,
      );
      if (!placement.ok) continue;
      if (placement.cells.some((other) => claimed.has(other))) continue;
      for (const other of placement.cells) claimed.add(other);
      anchors.push(cell);
    }
    if (!anchors.length) {
      app.hud?.showToast('영역 안에 유효한 부지 없음', 'var(--flag)');
      return;
    }
    for (const cell of anchors) {
      app.issue({
        t: 'build',
        builders,
        defId: app.placementDefId,
        cell,
        queue: true,
        ignoreUnits: true,
      });
    }
    const last = anchors[anchors.length - 1];
    renderer.ping(game.map.centerX(last!), game.map.centerZ(last!), 0x6fb6cf);
    app.hud?.showToast(`부지 ${anchors.length}곳 예약`);
  }

  private onDoubleClick(e: MouseEvent): void {
    const app = this.app;
    if (!app.game || !app.renderer || app.mode !== 'none' || app.isPaused || app.game.gameOver) {
      return;
    }
    const p = this.localPoint(e);
    const target = app.renderer.entityAtScreen(p.x, p.y, false);
    if (!target) return;
    const u = app.game.getUnit(target);
    const b = app.game.getBuilding(target);
    if (!u && !b) return;
    const defId = u ? u.def.id : b!.defId;
    // A Set keeps insertion order while making the "already collected" check
    // O(1) instead of O(n) per on-screen entity.
    const ids = new Set<Entity>();
    for (const entity of app.selection) {
      const ou = app.game.getUnit(entity);
      const ob = app.game.getBuilding(entity);
      const otherDef = ou ? ou.def.id : ob?.defId;
      if (otherDef === defId) ids.add(entity);
    }
    // Add all matching entities currently on screen.
    for (const entity of app.game.units) {
      if (app.game.getOwner(entity) !== app.game.localPlayer) continue;
      const ou = app.game.getUnit(entity);
      if (!ou || ou.def.id !== defId) continue;
      const pos = app.renderer.entityScreenPosition(entity);
      if (pos && pos.x >= 0 && pos.x <= app.renderer.width && pos.y >= 0 && pos.y <= app.renderer.height) {
        ids.add(entity);
      }
    }
    for (const entity of app.game.buildings) {
      if (app.game.getOwner(entity) !== app.game.localPlayer) continue;
      const ob = app.game.getBuilding(entity);
      if (!ob || ob.defId !== defId) continue;
      const pos = app.renderer.entityScreenPosition(entity);
      if (pos && pos.x >= 0 && pos.x <= app.renderer.width && pos.y >= 0 && pos.y <= app.renderer.height) {
        ids.add(entity);
      }
    }
    app.selectGroup([...ids], e.shiftKey);
  }

  private boxSelect(x: number, y: number, additive: boolean, includeBuildings: boolean): void {
    const app = this.app;
    const game = app.game;
    const renderer = app.renderer;
    if (!game || !renderer) return;
    const rect = {
      x: Math.min(x, this.dragStartX),
      y: Math.min(y, this.dragStartY),
      w: Math.abs(x - this.dragStartX),
      h: Math.abs(y - this.dragStartY),
    };
    if (rect.w < 4 && rect.h < 4) return;
    const ids: Entity[] = [];
    const local = game.localPlayer;
    for (const entity of game.units) {
      if (game.getOwner(entity) !== local) continue;
      const pos = renderer.entityScreenPosition(entity);
      if (!pos) continue;
      if (pos.x >= rect.x && pos.x <= rect.x + rect.w && pos.y >= rect.y && pos.y <= rect.y + rect.h) {
        ids.push(entity);
      }
    }
    if (includeBuildings) {
      for (const entity of game.buildings) {
        if (game.getOwner(entity) !== local) continue;
        const pos = renderer.entityScreenPosition(entity);
        if (!pos) continue;
        if (pos.x >= rect.x && pos.x <= rect.x + rect.w && pos.y >= rect.y && pos.y <= rect.y + rect.h) {
          ids.push(entity);
        }
      }
    }
    // WARNO-style selection priority: if the marquee catches combat units,
    // discard constructors and structures so a control group is immediately
    // usable in a fight. A box with only builders/buildings keeps them.
    const military = ids.filter((id) => {
      const u = game.getUnit(id);
      return !!u && !u.canBuild && u.def.weapons.length > 0;
    });
    app.selectGroup(military.length ? military : ids, additive);
  }

  private executeMode(x: number, y: number, shift: boolean): void {
    const app = this.app;
    const game = app.game;
    const renderer = app.renderer;
    if (!game || !renderer) return;
    const cell = renderer.cellAtScreen(x, y);
    const mode = app.mode;
    if (mode === 'rally') {
      const buildings = [...app.selection].filter((e) => {
        const b = game.getBuilding(e);
        return b && game.getOwner(e) === game.localPlayer && b.def?.production;
      });
      if (buildings.length && cell >= 0) {
        app.issue({ t: 'rally', buildings, cell });
        const pos = { x: game.map.centerX(cell), z: game.map.centerZ(cell) };
        renderer.ping(pos.x, pos.z, 0x6fb6cf);
        if (!shift) app.cancelMode();
      }
      return;
    }
    if (mode === 'attackMove' || mode === 'patrol') {
      const units = [...app.selection].filter((e) => {
        const u = game.getUnit(e);
        return u && game.getOwner(e) === game.localPlayer;
      });
      if (!units.length || cell < 0) return;
      app.issue(groupMoveCommand(mode, units, cell, shift));
      const pos = { x: game.map.centerX(cell), z: game.map.centerZ(cell) };
      renderer.ping(pos.x, pos.z, mode === 'attackMove' ? 0xe37383 : 0x6fb6cf);
      if (!shift) app.cancelMode();
      return;
    }
    if (mode === 'load') {
      const target = renderer.entityAtScreen(x, y, true);
      if (!target) return;
      const targetUnit = game.getUnit(target);
      const owner = game.getOwner(target);
      if (
        !targetUnit ||
        owner !== game.localPlayer ||
        targetUnit.transport ||
        targetUnit.def.transportable === false ||
        targetUnit.def.domain !== 'ground'
      ) {
        return;
      }
      const transports = [...app.selection].filter(
        (e) => (game.getUnit(e)?.def.transportCapacity ?? 0) > 0,
      );
      if (!transports.length) {
        app.cancelMode();
        return;
      }
      app.issue({ t: 'load', transports, units: [target], queue: shift });
      const tr = game.getTransform(target);
      if (tr) renderer.ping(tr.x, tr.z, 0x3f8aa3);
      if (!shift) app.cancelMode();
      return;
    }
    if (mode === 'unload') {
      if (cell < 0 || !game.map.isGroundPassable(cell)) {
        app.hud?.showToast('착륙에는 땅이 필요합니다', 'var(--flag)');
        return;
      }
      const transports = [...app.selection].filter(
        (e) => (game.getUnit(e)?.cargo.length ?? 0) > 0,
      );
      if (!transports.length) {
        app.cancelMode();
        return;
      }
      app.issue({ t: 'unload', transports, cell, queue: shift });
      const pos = { x: game.map.centerX(cell), z: game.map.centerZ(cell) };
      renderer.ping(pos.x, pos.z, 0x3f8aa3);
      if (!shift) app.cancelMode();
      return;
    }
    if (mode === 'repair' || mode === 'assist') {
      const target = renderer.entityAtScreen(x, y, true);
      if (!target) return;
      const owner = game.getOwner(target);
      if (owner !== game.localPlayer) return;
      const builders = [...app.selection].filter((e) => game.getUnit(e)?.canBuild);
      if (!builders.length) {
        app.cancelMode();
        return;
      }
      if (mode === 'repair') {
        const h = game.getHealth(target);
        if (!h || h.hp >= h.maxHp) return;
        app.issue({ t: 'repair', builders, target, queue: shift });
      } else {
        if (!game.getBuilding(target) && !game.getUnit(target)?.canBuild) return;
        app.issue({ t: 'assist', builders, target, queue: shift });
      }
      const tr = game.getTransform(target);
      if (tr) renderer.ping(tr.x, tr.z, 0x6fb6cf);
      if (!shift) app.cancelMode();
    }
  }

  private tryPlace(x: number, y: number, shift: boolean): void {
    const app = this.app;
    const game = app.game;
    const renderer = app.renderer;
    if (!game || !renderer || !app.placementDefId) return;
    const cell = renderer.cellAtScreen(x, y);
    if (cell < 0) return;
    const placement = game.checkPlacement(app.placementDefId, cell, game.localPlayer);
    if (!placement.ok) {
      app.hud?.showToast(placement.reason, 'var(--flag)');
      return;
    }
    const builders = [...app.selection].filter((e) => game.getUnit(e)?.canBuild);
    if (!builders.length) {
      app.cancelMode();
      return;
    }
    app.issue({
      t: 'build',
      builders,
      defId: app.placementDefId,
      cell,
      queue: shift,
    });
    const pos = { x: game.map.centerX(cell), z: game.map.centerZ(cell) };
    renderer.ping(pos.x, pos.z, 0x6fb6cf);
    if (!shift) app.cancelMode();
  }

  resetPlacementHover(): void {
    this.clearHoverArtifacts();
    this.hoverDirty = true;
  }

  private clearHoverArtifacts(): void {
    const renderer = this.app.renderer;
    if (this.ghostVisible) {
      renderer?.hideBuildGhost();
      this.ghostVisible = false;
    }
    if (this.placementVisible) {
      this.app.hud?.setPlacementInfo(null);
      this.placementVisible = false;
    }
    if (this.lastHoverCell !== -1) {
      renderer?.setHoverCell(-1);
      this.lastHoverCell = -1;
    }
    this.lastPlacementKey = '';
  }

  private setHovered(entity: Entity): void {
    if (entity === this.lastHovered) return;
    this.lastHovered = entity;
    this.app.setHovered(entity);
  }

  private updateHover(clientX?: number, clientY?: number): void {
    const app = this.app;
    const game = app.game;
    const renderer = app.renderer;
    if (!game || !renderer || !this.pointerInside) return;
    const x = this.pointerX;
    const y = this.pointerY;
    const cell = renderer.cellAtScreen(x, y);
    if (app.mode === 'build' && app.placementDefId) {
      if (cell < 0) {
        if (this.ghostVisible) {
          renderer.hideBuildGhost();
          this.ghostVisible = false;
        }
        if (this.lastHoverCell !== -1) {
          renderer.setHoverCell(-1);
          this.lastHoverCell = -1;
        }
        if (this.placementVisible) {
          app.hud?.setPlacementInfo(null);
          this.placementVisible = false;
        }
        this.lastPlacementKey = '';
        this.setHovered(0);
        return;
      }
      const placement = game.checkPlacement(app.placementDefId, cell, game.localPlayer);
      const key = `${app.placementDefId}|${cell}|${placement.ok ? 1 : 0}|${placement.reason}`;
      if (key !== this.lastPlacementKey) {
        this.lastPlacementKey = key;
        renderer.showBuildGhost(
          app.placementDefId,
          placement.cells.length ? placement.cells : [cell],
          placement.ok,
        );
        this.ghostVisible = true;
        app.hud?.setPlacementInfo(app.placementDefId, placement.ok, placement.reason);
        this.placementVisible = true;
      }
      if (this.lastHoverCell !== -1) {
        renderer.setHoverCell(-1);
        this.lastHoverCell = -1;
      }
      this.setHovered(0);
      app.hud?.hideTooltip();
      return;
    }
    if (this.ghostVisible) {
      renderer.hideBuildGhost();
      this.ghostVisible = false;
    }
    if (this.placementVisible) {
      app.hud?.setPlacementInfo(null);
      this.placementVisible = false;
    }
    this.lastPlacementKey = '';
    const hoverCell = cell >= 0 ? cell : -1;
    if (hoverCell !== this.lastHoverCell) {
      renderer.setHoverCell(hoverCell);
      this.lastHoverCell = hoverCell;
    }
    const target = renderer.entityAtScreen(x, y, true);
    if (target !== this.lastHovered) {
      this.setHovered(target);
      if (target && clientX !== undefined && clientY !== undefined) {
        app.hud?.showEntityTooltip(target, clientX, clientY);
      } else {
        app.hud?.hideTooltip();
      }
    } else if (target && clientX !== undefined && clientY !== undefined) {
      app.hud?.showEntityTooltip(target, clientX, clientY);
    }
  }
}
