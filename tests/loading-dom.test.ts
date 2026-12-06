// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadingView } from '../src/ui/loading';

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="loading-root"></div>';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('loading overlay', () => {
  it('rotates tips, updates status and cleans up on hide', async () => {
    const root = document.getElementById('loading-root')!;
    const view = new LoadingView(root, () => {});
    view.show('BOOTING');
    expect(root.querySelector('.loading-status')?.textContent).toBe('BOOTING');
    const firstTip = root.querySelector('[data-loading-tip]')?.textContent;
    await vi.advanceTimersByTimeAsync(3200);
    expect(root.querySelector('[data-loading-tip]')?.textContent).not.toBe(firstTip);

    view.show('LOADING MAP');
    expect(root.querySelector('.loading-status')?.textContent).toBe('LOADING MAP');
    view.hide();
    expect(root.querySelector('.loading-screen')).toBeNull();
  });

  it('shows a startup failure and returns to the menu', () => {
    const root = document.getElementById('loading-root')!;
    const back = vi.fn();
    const view = new LoadingView(root, back);
    view.showError('renderer unavailable');
    expect(root.querySelector('.loading-status')?.textContent).toContain(
      'renderer unavailable',
    );
    expect(root.querySelector('.loading-status')?.getAttribute('role')).toBe('alert');
    const button = root.querySelector<HTMLButtonElement>('.wide-btn')!;
    expect(button.textContent).toBe('메뉴로 돌아가기');
    expect(document.activeElement).toBe(button);
    button.click();
    expect(back).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.loading-screen')).toBeNull();
  });

  it('offers a return action when startup stalls', async () => {
    const root = document.getElementById('loading-root')!;
    const back = vi.fn();
    const view = new LoadingView(root, back);
    view.show('INITIALIZING THEATER');
    await vi.advanceTimersByTimeAsync(15_000);
    const button = root.querySelector<HTMLButtonElement>('.loading-recovery-action');
    expect(button?.textContent).toBe('메뉴로 돌아가기');
    button!.click();
    expect(back).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.loading-screen')).toBeNull();
  });

  it('rebuilds a clean overlay when retrying after a startup failure', () => {
    const root = document.getElementById('loading-root')!;
    const view = new LoadingView(root, () => {});
    view.showError('renderer unavailable');
    expect(root.querySelector('.loading-error-action')).not.toBeNull();
    view.show('INITIALIZING THEATER');
    expect(root.querySelector('.loading-status')?.textContent).toBe('INITIALIZING THEATER');
    expect(root.querySelector('.loading-status')?.getAttribute('role')).toBe('status');
    expect(root.querySelector('.loading-error-action')).toBeNull();
    expect(root.querySelector('.loading-bar')).not.toBeNull();
    view.hide();
  });
});
