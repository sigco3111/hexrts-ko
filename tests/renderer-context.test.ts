// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { RendererBackend } from '../src/render/rendererBackend';
import type { CameraRig } from '../src/render/camera';
import type { Scene } from 'three';

function setup(backendLabel: 'WEBGPU' | 'WEBGL2') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const camera = {
    coordinateSystem: 0,
    updateProjectionMatrix: vi.fn(),
  };
  const cameraRig = {
    camera,
    setViewport: vi.fn(),
  } as unknown as CameraRig;
  const fatal = vi.fn();
  const backend = new RendererBackend(
    container,
    {} as Scene,
    cameraRig,
    10,
    10,
    fatal,
  );
  const canvas = document.createElement('canvas');
  const renderer = {
    domElement: canvas,
    isWebGPURenderer: backendLabel === 'WEBGPU',
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    compileAsync: vi.fn(async () => {}),
    dispose: vi.fn(),
    forceContextLoss: vi.fn(),
    onDeviceLost: undefined as (() => void) | undefined,
    onError: undefined as ((error: unknown) => void) | undefined,
  };
  backend.renderer = renderer as never;
  backend.backendLabel = backendLabel;
  (backend as unknown as { attachRendererCanvas(): void }).attachRendererCanvas();
  return { backend, renderer, canvas, fatal, container, camera };
}

describe('renderer context lifecycle', () => {
  it('does not resurrect a renderer when shader compile rejects after dispose', async () => {
    const { backend, renderer } = setup('WEBGPU');
    let rejectCompile!: (error: Error) => void;
    renderer.compileAsync = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectCompile = reject;
        }),
    );
    const switchToWebGL = vi.fn();
    (backend as unknown as { switchToWebGL(): void }).switchToWebGL = switchToWebGL;
    const warmup = backend.prepareShaders(1_000, false);
    backend.dispose();
    rejectCompile(new Error('late compile rejection'));
    await expect(warmup).resolves.toBeUndefined();
    expect(switchToWebGL).not.toHaveBeenCalled();
  });

  it('keeps the previous renderer when WebGL fallback construction fails', () => {
    const { backend, renderer } = setup('WEBGPU');
    const seam = backend as unknown as {
      switchToWebGL(): void;
      createFallbackRenderer(): never;
    };
    seam.createFallbackRenderer = () => {
      throw new Error('no GL context');
    };
    expect(() => seam.switchToWebGL()).toThrow('no GL context');
    expect(backend.renderer).toBe(renderer);
    expect(renderer.dispose).not.toHaveBeenCalled();
    backend.dispose();
  });

  it('handles loss/restore events and removes the canvas on dispose', () => {
    const { backend, renderer, canvas, fatal, container } = setup('WEBGL2');
    expect(canvas.id).toBe('game-canvas');
    expect(container.contains(canvas)).toBe(true);

    const lost = new Event('webglcontextlost', { cancelable: true });
    expect(canvas.dispatchEvent(lost)).toBe(false);
    expect(lost.defaultPrevented).toBe(true);
    expect(backend.isRenderable).toBe(false);
    expect(fatal).toHaveBeenCalledWith(
      '그래픽 컨텍스트 손실 — 복구 대기 중',
    );

    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(backend.isRenderable).toBe(true);
    expect(fatal).toHaveBeenCalledWith('그래픽 컨텍스트 복구');

    backend.dispose();
    expect(renderer.forceContextLoss).toHaveBeenCalledTimes(1);
    expect(renderer.dispose).toHaveBeenCalledTimes(1);
    expect(container.contains(canvas)).toBe(false);
  });

  it('switches to WebGL2 when a WebGPU device is lost', () => {
    const { backend, renderer, fatal, camera } = setup('WEBGPU');
    const fallback = {
      domElement: document.createElement('canvas'),
      isWebGPURenderer: false,
      setPixelRatio: vi.fn(),
      setSize: vi.fn(),
      compileAsync: vi.fn(async () => {}),
      dispose: vi.fn(),
    };
    (backend as unknown as { switchToWebGL(): void }).switchToWebGL = () => {
      backend.renderer = fallback as never;
      backend.backendLabel = 'WEBGL2';
      camera.coordinateSystem = 1;
      camera.updateProjectionMatrix();
    };
    expect(renderer.onDeviceLost).toBeTypeOf('function');
    renderer.onDeviceLost!();
    expect(backend.backendLabel).toBe('WEBGL2');
    expect(fatal).toHaveBeenCalledWith('WebGPU 장치 손실 — WebGL2 대체 사용 중');
    expect(camera.updateProjectionMatrix).toHaveBeenCalled();
    backend.dispose();
  });
});
