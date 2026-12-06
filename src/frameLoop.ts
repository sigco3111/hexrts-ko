import type { Entity } from './sim/ecs';
import type { Game } from './sim/game';
import type { PlayerCommand } from './sim/types';
import { TICK_DT } from './sim/types';
import type { InputController } from './input';
import type { SceneRenderer } from './render/renderer';
import type { DragRect, Overlay2D } from './render/overlay';
import type { LockstepSession } from './net/lockstep';
import type { HUD } from './ui/hud';

export interface FrameLoopHost {
  active: () => boolean;
  game: () => Game | null;
  renderer: () => SceneRenderer | null;
  input: () => InputController | null;
  lockstep: () => LockstepSession | null;
  paused: () => boolean;
  hud: () => HUD | null;
  overlay: () => Overlay2D | null;
  selection: () => ReadonlySet<Entity>;
  hovered: () => Entity;
  dragRect: () => DragRect | null;
  takeCommands: () => PlayerCommand[];
  networkTerminal: () => boolean;
  setNetworkStatus: (label: string) => void;
  pruneSelection: () => void;
  refreshHover: () => void;
}

/** Display RAF loop: fixed-tick stepping, interpolation, render and HUD cadence. */
export class FrameLoop {
  private accumulator = 0;
  private lastTime = 0;
  private hudAccumulator = 0;
  private selectionTimer = 0;
  private fpsFrames = 0;
  private fpsSince = 0;
  private fpsValue = 0;
  private raf = 0;
  /** Paused/results frames refresh at 1 Hz so resizes and network UI recover. */
  private idleFrameRendered = false;
  private idleFrameAt = 0;
  /** Keep the paused endpoint until a live tick has actually advanced. */
  private holdFrozenAlpha = false;

  constructor(private readonly host: FrameLoopHost) {}

  get fps(): number {
    return this.fpsValue;
  }

  start(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(this.frame);
  }

  stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  resetClock(): void {
    this.accumulator = 0;
    this.hudAccumulator = 0;
    this.lastTime = performance.now();
    this.fpsFrames = 0;
    this.fpsSince = performance.now();
    this.fpsValue = 0;
    this.holdFrozenAlpha = true;
    this.idleFrameRendered = false;
    this.idleFrameAt = 0;
  }

  private readonly frame = (now: number): void => {
    this.raf = requestAnimationFrame(this.frame);
    if (!this.host.active()) return;
    const game = this.host.game();
    const renderer = this.host.renderer();
    if (!game || !renderer) return;
    // A RAF callback queued before match initialisation can carry an older
    // timestamp than lastTime; never let it run time backwards.
    const dt = Math.max(0, Math.min(0.1, (now - this.lastTime) / 1000));
    this.lastTime = now;
    this.host.input()?.update(dt);
    this.fpsFrames++;
    if (now - this.fpsSince > 500) {
      this.fpsValue = (this.fpsFrames * 1000) / Math.max(1, now - this.fpsSince);
      this.fpsFrames = 0;
      this.fpsSince = now;
    }
    // The pause and results modals freeze the camera and simulation. Render the
    // transition frame once, then leave the compositor showing that frame
    // instead of re-rendering the 3D scene and Canvas2D overlay at display rate.
    const idle = this.host.paused() || game.gameOver;
    if (idle) {
      if (this.idleFrameRendered && now - this.idleFrameAt < 1000) return;
      this.idleFrameRendered = true;
      this.idleFrameAt = now;
      // Idle frames are the only ones running while paused/results; make the
      // throttled HUD update on this frame instead of waiting for two 1 Hz
      // frames to accumulate the 0.1 s HUD threshold.
      this.hudAccumulator = 0.1;
    } else {
      this.idleFrameRendered = false;
    }
    let alpha = 0;
    const lockstep = this.host.lockstep();
    const frozen =
      this.host.paused() ||
      !!game.gameOver ||
      (lockstep?.isWaiting ?? false) ||
      (lockstep?.isStopped ?? false);
    if (lockstep && !game.gameOver) {
      lockstep.update(dt);
      alpha = lockstep.alpha;
      if (!this.host.networkTerminal()) {
        const label = lockstep.isStopped
          ? '온라인 · 중단'
          : lockstep.isWaiting
            ? '온라인 · 대기'
            : '온라인 · 동기화';
        this.host.setNetworkStatus(label);
      }
      this.pruneAfterDelay(dt);
    } else if (!this.host.paused() && !game.gameOver) {
      this.accumulator += dt;
      let steps = 0;
      while (this.accumulator >= TICK_DT && steps < 5) {
        game.step(this.host.takeCommands());
        this.accumulator -= TICK_DT;
        steps++;
        if (game.gameOver) break;
      }
      if (steps > 0) this.holdFrozenAlpha = false;
      alpha = this.holdFrozenAlpha
        ? 1
        : Math.min(1, Math.max(0, this.accumulator / TICK_DT));
      this.pruneAfterDelay(dt);
    } else {
      this.accumulator = 0;
      // Frozen frames must show the current authoritative transform. Alpha 0
      // would render the previous interpolation endpoint and visibly snap
      // units backwards when pausing or opening the results screen.
      alpha = 1;
    }
    // A local step can resolve the match mid-frame; show its authoritative
    // endpoint immediately instead of the previous interpolation state behind
    // the delayed results modal.
    if (game.gameOver) {
      alpha = 1;
      this.holdFrozenAlpha = true;
    }
    renderer.update(dt, alpha, now / 1000, this.host.refreshHover, !frozen && !game.gameOver);
    // Projected bars must follow the smoothly moving camera and interpolated
    // models every display frame; a lower redraw rate visibly steps while
    // panning.
    this.host.overlay()?.render(
      game,
      renderer,
      this.host.hovered(),
      this.host.selection(),
      this.host.dragRect(),
    );
    this.hudAccumulator += dt;
    if (this.hudAccumulator > 0.1) {
      this.host.hud()?.update(this.hudAccumulator);
      this.hudAccumulator = 0;
    }
  };

  private pruneAfterDelay(dt: number): void {
    this.selectionTimer += dt;
    if (this.selectionTimer <= 0.3) return;
    this.selectionTimer = 0;
    this.host.pruneSelection();
  }
}
