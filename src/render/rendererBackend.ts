import {
  ACESFilmicToneMapping,
  SRGBColorSpace,
  WebGLCoordinateSystem,
  WebGLRenderer,
  type Object3D,
  type Scene,
} from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import type { CameraRig } from './camera';

interface BackendProbe {
  isWebGPUBackend?: boolean;
}

/** Distinguishes a stalled driver from a rejected shader pipeline. */
class CompileTimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new CompileTimeoutError(message)), ms);
  return Promise.race([promise, timeout.promise]).finally(() => {
    clearTimeout(timer);
  });
}

type DisposableRenderer = { dispose(): void | Promise<void> };

/** Dispose synchronous and async renderer backends without unhandled rejections. */
function disposeRenderer(renderer: DisposableRenderer, message: string): void {
  try {
    void Promise.resolve(renderer.dispose()).catch((error) => {
      console.warn(message, error);
    });
  } catch (error) {
    console.warn(message, error);
  }
}

interface RevealedObject {
  object: Object3D;
  visible: boolean;
  frustumCulled: boolean;
}

/** Owns the GPU backend, canvas attachment, and adaptive render resolution. */
export class RendererBackend {
  renderer!: WebGPURenderer | WebGLRenderer;
  backendLabel = 'WEBGPU';
  width: number;
  height: number;
  /** Fraction of the capped device pixel ratio used for the 3D pass. */
  resolutionScale = 1;
  private basePixelRatio = 1;
  private dprOverride: number | null = null;
  private qualityElapsed = 0;
  private qualityFrames = 0;
  private qualityBad = 0;
  private qualityGood = 0;
  private qualityWarmup = 3;
  private readonly minResolutionScale = 0.5;
  private adaptiveResolution = true;
  private antialias = false;
  private resizeObserver: ResizeObserver | null = null;
  private resizeFrame = 0;
  private contextLost = false;
  private disposed = false;
  private canvasCleanup: (() => void) | null = null;
  /** One in-flight compile; a second warmup waits instead of re-revealing. */
  private compilePromise: Promise<void> | null = null;
  /** Renderer the latched compile belongs to. */
  private compileRenderer: WebGPURenderer | WebGLRenderer | null = null;
  /** Raw restore closure for the current reveal pass. */
  private compileRestore: (() => void) | null = null;
  /** Invalidates a late compile settle after a timeout or backend swap. */
  private compileGeneration = 0;
  /**
   * ResizeObserver and window resize can fire several times per dragged frame.
   * Reallocating the swapchain/MSAA attachments each time is a visible hitch;
   * coalesce all notifications into one resize per animation frame.
   */
  private readonly scheduleResize = (): void => {
    if (this.resizeFrame !== 0) return;
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = 0;
      this.resize();
    });
  };

  constructor(
    private readonly container: HTMLElement,
    private readonly scene: Scene,
    private readonly cameraRig: CameraRig,
    width: number,
    height: number,
    private readonly onFatalError: (message: string) => void = () => {},
  ) {
    this.width = width;
    this.height = height;
  }

  get isRenderable(): boolean {
    return !this.contextLost;
  }

  /** Total device-pixel ratio before adaptive resolution scaling. */
  get baseDpr(): number {
    return this.basePixelRatio;
  }

  async init(): Promise<void> {
    const params = new URLSearchParams(location.search);
    // MSAA is the single most expensive default on Intel/iGPU fill-limited
    // scenes. Keep it opt-in for users who want the sharper edge treatment.
    const antialias = params.has('aa');
    this.antialias = antialias;
    this.adaptiveResolution = !params.has('fixedres');
    const dprParam = Number(params.get('dpr'));
    this.dprOverride = Number.isFinite(dprParam) && dprParam > 0
      ? Math.min(2, Math.max(0.5, dprParam))
      : null;
    let attemptedWebGPU: WebGPURenderer | null = null;
    let webgpuError: unknown = null;
    // Do not construct a WebGPU device on browsers that do not expose the API.
    // The fallback is immediate, instead of relying on init() to reject.
    if ('gpu' in navigator) {
      try {
        // Load the WebGPU renderer chunk only on clients that can use it; the
        // WebGL2 path must not pay for three's WebGPU runtime download.
        const { WebGPURenderer: GpuRenderer } = await import('three/webgpu');
        const renderer = new GpuRenderer({
          antialias,
          powerPreference: 'high-performance',
        });
        attemptedWebGPU = renderer;
        await withTimeout(renderer.init(), 10_000, 'WebGPU initialization timed out');
        this.renderer = renderer;
        this.backendLabel = 'WEBGPU';
        // The backend probe is not part of three's public types.
        const probe = renderer as unknown as { backend?: BackendProbe };
        if (probe.backend && probe.backend.isWebGPUBackend !== true) {
          this.backendLabel = 'WEBGL2';
        }
      } catch (error) {
        webgpuError = error;
        if (attemptedWebGPU) {
          disposeRenderer(attemptedWebGPU, 'WebGPU rollback disposal failed');
        }
        attemptedWebGPU = null;
        console.warn('WebGPU backend failed, retrying direct WebGL2', error);
      }
    }
    if (!this.renderer) {
      try {
        const renderer = new WebGLRenderer({ antialias, powerPreference: 'high-performance' });
        this.renderer = renderer;
        this.backendLabel = 'WEBGL2';
      } catch (fallbackError) {
        console.error('WebGL2 fallback failed', fallbackError);
        throw webgpuError ?? fallbackError;
      }
    }
    this.basePixelRatio = this.computeBasePixelRatio();
    this.attachRendererCanvas();
    this.configureRenderer();
    this.resizeObserver = new ResizeObserver(this.scheduleResize);
    this.resizeObserver.observe(this.container);
    window.addEventListener('resize', this.scheduleResize);
  }

  resetQuality(): void {
    this.resolutionScale = 1;
    this.qualityWarmup = 3;
    this.qualityElapsed = 0;
    this.qualityFrames = 0;
    this.qualityBad = 0;
    this.qualityGood = 0;
    this.applyResolution();
  }

  /**
   * Compile scene shaders before the match reveals the renderer.
   *
   * three's `compileAsync` only projects visible, frustum-passing objects, so
   * pipelines for hidden InstancedMesh/BatchedMesh/Line pools would otherwise be
   * created on their first use (a visible stall during the first battle or the
   * first strategic zoom). The scene graph is temporarily revealed and
   * unculled for the compile, then restored.
   *
   * A driver that stalls pipeline creation without rejecting is treated as a
   * timeout, not a failure: the WebGPU backend keeps running instead of being
   * demoted permanently.
   */
  async prepareShaders(timeoutMs = 6_000, reveal = true): Promise<void> {
    if (this.disposed) return;
    const activeRenderer = this.renderer;
    try {
      await this.compileScene(timeoutMs, reveal);
      return;
    } catch (error) {
      if (this.disposed) return;
      if (error instanceof CompileTimeoutError) {
        console.warn(
          'Shader warmup exceeded its budget; continuing with the current backend',
          this.backendLabel,
        );
        return;
      }
      // A device-loss handler may have swapped in a healthy WebGL2 renderer
      // while the old compile was still rejecting; the fallback already ran.
      if (this.renderer !== activeRenderer) return;
      if (this.backendLabel !== 'WEBGPU') throw error;
      console.warn('WebGPU shader compilation failed, retrying direct WebGL2', error);
    }
    if (this.disposed) return;
    this.switchToWebGL();
    await this.compileScene(Math.max(timeoutMs, 6_000), reveal);
  }

  /**
   * Dynamic-resolution controller. The scene is fill-bound at strategic zoom
   * (pixel ratio 2 is roughly 3-4x slower than ratio 1 on an Iris Xe), so a
   * proportional controller drops the 3D pass first and only raises it again
   * once there is sustained headroom. HUD and overlays remain CSS/native-sized.
   */
  adaptResolution(dt: number): void {
    if (!this.adaptiveResolution || dt <= 0) return;
    // Background tabs and occluded windows are throttled by the compositor;
    // reducing 3D resolution there does not represent GPU headroom.
    if (document.hidden || !document.hasFocus()) {
      this.qualityElapsed = 0;
      this.qualityFrames = 0;
      this.qualityBad = 0;
      this.qualityGood = 0;
      return;
    }
    if (this.qualityWarmup > 0) {
      this.qualityWarmup -= dt;
      return;
    }
    this.qualityElapsed += dt;
    this.qualityFrames++;
    if (this.qualityElapsed < 0.75) return;
    const fps = this.qualityFrames / this.qualityElapsed;
    this.qualityElapsed = 0;
    this.qualityFrames = 0;
    if (fps < 32) this.qualityBad++;
    else if (fps < 48) this.qualityBad += 0.6;
    else this.qualityBad = 0;
    if (fps > 57) this.qualityGood++;
    else this.qualityGood = 0;

    let next = this.resolutionScale;
    if (this.qualityBad >= 1.6) {
      next = Math.max(this.minResolutionScale, this.resolutionScale - (fps < 32 ? 0.15 : 0.08));
    } else if (this.qualityGood >= 4 && this.resolutionScale < 1) {
      next = Math.min(1, this.resolutionScale + 0.05);
    }
    if (Math.abs(next - this.resolutionScale) < 0.001) return;
    this.resolutionScale = next;
    this.qualityBad = 0;
    this.qualityGood = 0;
    this.applyResolution();
  }

  resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    // Browsers report a new devicePixelRatio when the window moves to another
    // display or the page zoom changes; without resizing the canvas the 3D pass
    // keeps the old density.
    const dpr = this.computeBasePixelRatio();
    if (w === this.width && h === this.height && dpr === this.basePixelRatio) return;
    this.width = w;
    this.height = h;
    this.basePixelRatio = dpr;
    this.applyResolution();
    this.cameraRig.setViewport(w, h);
  }

  dispose(): void {
    this.disposed = true;
    this.restoreRevealedScene();
    this.compilePromise = null;
    this.compileRenderer = null;
    this.canvasCleanup?.();
    this.canvasCleanup = null;
    this.resizeObserver?.disconnect();
    if (this.resizeFrame !== 0) {
      cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = 0;
    }
    window.removeEventListener('resize', this.scheduleResize);
    const renderer = this.renderer as WebGPURenderer | WebGLRenderer | undefined;
    if (!renderer) return;
    const previous = renderer as unknown as { forceContextLoss?: () => void };
    try {
      previous.forceContextLoss?.();
    } catch (error) {
      console.warn('Graphics context loss failed during teardown', error);
    } finally {
      disposeRenderer(renderer, 'Graphics renderer disposal failed');
      const canvas = renderer.domElement;
      if (canvas.parentElement) canvas.parentElement.removeChild(canvas);
    }
  }

  private computeBasePixelRatio(): number {
    if (this.dprOverride !== null) return this.dprOverride;
    return Math.min(window.devicePixelRatio || 1, 1.25);
  }

  /**
   * Reveal every hidden object and disable frustum culling for one compile
   * pass. `compileAsync` walks the scene asynchronously, so the restore closure
   * MUST run once the race settles (including on timeout).
   */
  private revealSceneForCompile(): () => void {
    const revealed: RevealedObject[] = [];
    this.scene.traverse((object) => {
      if (object.visible && !object.frustumCulled) return;
      revealed.push({
        object,
        visible: object.visible,
        frustumCulled: object.frustumCulled,
      });
      object.visible = true;
      object.frustumCulled = false;
    });
    return () => {
      for (const entry of revealed) {
        entry.object.visible = entry.visible;
        entry.object.frustumCulled = entry.frustumCulled;
      }
    };
  }

  private restoreRevealedScene(): void {
    const restore = this.compileRestore;
    if (!restore) return;
    this.compileRestore = null;
    // Any compile that settles after this point must not overwrite visibility
    // that gameplay has changed while the warmup was running.
    this.compileGeneration++;
    restore();
  }

  private async compileScene(timeoutMs: number, reveal: boolean): Promise<void> {
    if (this.compileRenderer !== this.renderer) {
      // A fallback backend owns a fresh pipeline cache; never await the old
      // renderer's compile promise for the new one.
      this.compilePromise = null;
      this.compileRenderer = this.renderer;
    }
    if (!this.compilePromise) {
      const restore = reveal ? this.revealSceneForCompile() : () => {};
      const generation = ++this.compileGeneration;
      this.compileRestore = restore;
      const compile = this.renderer
        .compileAsync(this.scene, this.cameraRig.camera)
        .then(() => undefined);
      const tracked = compile.then(
        () => {
          if (generation !== this.compileGeneration) return;
          this.compileRestore = null;
          this.compileGeneration++;
          restore();
        },
        (error) => {
          if (generation === this.compileGeneration) {
            this.compileRestore = null;
            this.compileGeneration++;
            restore();
          }
          throw error;
        },
      );
      this.compilePromise = tracked;
      // Clear the latch once settled without creating an unhandled branch.
      void tracked.then(
        () => {
          if (this.compilePromise === tracked) {
            this.compilePromise = null;
            this.compileRenderer = null;
          }
        },
        () => {
          if (this.compilePromise === tracked) {
            this.compilePromise = null;
            this.compileRenderer = null;
          }
        },
      );
    }
    try {
      await withTimeout(
        this.compilePromise,
        timeoutMs,
        'shader compilation timed out',
      );
    } catch (error) {
      if (error instanceof CompileTimeoutError) {
        // The compile may still be walking the scene, but leaving warmup-only
        // objects visible (or restoring stale fog/LOD state later) is worse
        // than an incomplete compile. Restore now and drop the latch so a
        // later match can attempt its own warmup; the generation guard makes
        // any late settle from this abandoned compile a no-op.
        this.restoreRevealedScene();
        this.compilePromise = null;
        this.compileRenderer = null;
      }
      throw error;
    }
  }

  private attachRendererCanvas(): void {
    this.canvasCleanup?.();
    this.container.querySelector('#game-canvas')?.remove();
    const canvas = this.renderer.domElement;
    canvas.id = 'game-canvas';
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    this.container.appendChild(canvas);
    const lost = (event: Event): void => {
      if (this.disposed) return;
      event.preventDefault();
      this.contextLost = true;
      this.onFatalError('그래픽 컨텍스트 손실 — 복구 대기 중');
    };
    const restored = (): void => {
      if (this.disposed) return;
      const wrapped = this.renderer as unknown as { isWebGPURenderer?: boolean };
      if (wrapped.isWebGPURenderer === true) {
        // The WebGPURenderer's internal WebGL2 backend never clears its
        // private device-lost flag, so declaring this canvas restored would
        // leave a frozen scene. Replace it with a real WebGL renderer.
        try {
          this.switchToWebGL();
          this.contextLost = false;
          this.onFatalError('그래픽 컨텍스트 복구 — WebGL2 대체 사용 중');
          void this.prepareShaders(6_000, false).catch((error) => {
            console.error('WebGL2 restore shader warmup failed', error);
          });
          return;
        } catch (error) {
          console.error('WebGL2 restore failed', error);
          this.onFatalError('그래픽 장치를 사용할 수 없음 — 페이지를 새로고침하세요');
          return;
        }
      }
      this.contextLost = false;
      this.onFatalError('그래픽 컨텍스트 복구');
    };
    canvas.addEventListener('webglcontextlost', lost, false);
    canvas.addEventListener('webglcontextrestored', restored, false);
    this.canvasCleanup = () => {
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
    };
    if (this.backendLabel === 'WEBGPU') {
      const renderer = this.renderer as unknown as {
        onDeviceLost?: () => void;
        onError?: (error: unknown) => void;
      };
      renderer.onDeviceLost = () => {
        if (this.disposed || this.backendLabel !== 'WEBGPU') return;
        console.warn('WebGPU device lost; switching to WebGL2');
        this.contextLost = true;
        try {
          this.switchToWebGL();
          this.contextLost = false;
          this.onFatalError('WebGPU 장치 손실 — WebGL2 대체 사용 중');
          void this.prepareShaders(6_000, false).catch((error) => {
            console.error('WebGL2 fallback shader warmup failed', error);
          });
        } catch (error) {
          console.error('WebGL2 fallback after device loss failed', error);
          this.onFatalError('그래픽 장치를 사용할 수 없음 — 페이지를 새로고침하세요');
        }
      };
      renderer.onError = (error) => {
        console.error('WebGPU device error', error);
      };
    }
    this.applyResolution();
  }

  private configureRenderer(): void {
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.cameraRig.setViewport(this.width, this.height);
  }

  private createFallbackRenderer(): WebGLRenderer {
    return new WebGLRenderer({
      antialias: this.antialias,
      powerPreference: 'high-performance',
    });
  }

  private switchToWebGL(): void {
    if (this.disposed) return;
    // The old warmup belongs to the old renderer. Restore before swapping so
    // warmup-only proxies never leak into a fallback frame, and clear the
    // compile latch so the new renderer gets its own warmup.
    this.restoreRevealedScene();
    this.compilePromise = null;
    this.compileRenderer = null;
    const previous = this.renderer;
    const renderer = this.createFallbackRenderer();
    // Publish the replacement before disposing the old backend so a late
    // device-loss callback cannot recurse into another fallback.
    this.renderer = renderer;
    this.backendLabel = 'WEBGL2';
    // three's WebGPU renderer changes the camera's clip convention; restore
    // the WebGL one before the first fallback frame.
    this.cameraRig.camera.coordinateSystem = WebGLCoordinateSystem;
    this.cameraRig.camera.updateProjectionMatrix();
    disposeRenderer(previous, 'Previous renderer disposal failed');
    this.attachRendererCanvas();
    this.configureRenderer();
    console.warn('Switched to direct WebGL2 renderer');
  }

  private applyResolution(): void {
    this.renderer.setPixelRatio(this.basePixelRatio * this.resolutionScale);
    this.renderer.setSize(this.width, this.height, false);
  }
}
