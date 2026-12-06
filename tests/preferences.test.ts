// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPreferences,
  loadPreferences,
  onPreferenceClick,
  settingsMarkup,
  syncPreferenceControls,
} from '../src/ui/preferences';

function useSystemMotion(reduced: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: reduced,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-ui-scale');
  document.documentElement.removeAttribute('data-motion');
  document.documentElement.removeAttribute('data-contrast');
  document.body.innerHTML = '';
  useSystemMotion(false);
  loadPreferences();
});

describe('local preferences', () => {
  it('loads valid values and rejects malformed persisted fields', () => {
    localStorage.setItem(
      'hexrts.preferences',
      JSON.stringify({
        uiScale: 'large',
        reducedMotion: true,
        highContrast: 1,
        cameraSpeed: 'fast',
        zoomSpeed: 'warp',
        alwaysHealthBars: true,
      }),
    );
    loadPreferences();
    expect(getPreferences()).toEqual({
      uiScale: 'large',
      reducedMotion: true,
      highContrast: false,
      cameraSpeed: 'fast',
      zoomSpeed: 'normal',
      alwaysHealthBars: true,
    });
    expect(document.documentElement.dataset['uiScale']).toBe('large');
    expect(document.documentElement.dataset['motion']).toBe('reduced');
    expect(document.documentElement.dataset['contrast']).toBe('normal');
  });

  it('falls back to defaults for invalid JSON and follows OS reduced motion', () => {
    localStorage.setItem('hexrts.preferences', '{bad json');
    useSystemMotion(true);
    loadPreferences();
    expect(getPreferences()).toEqual({
      uiScale: 'auto',
      reducedMotion: false,
      highContrast: false,
      cameraSpeed: 'normal',
      zoomSpeed: 'normal',
      alwaysHealthBars: false,
    });
    expect(document.documentElement.dataset['uiScale']).toBeUndefined();
    expect(document.documentElement.dataset['motion']).toBe('reduced');
  });

  it('persists, syncs and resets controls through delegated clicks', () => {
    document.body.innerHTML = settingsMarkup();
    expect(
      document.querySelector('[data-pref-value="compact"] span')?.textContent,
    ).toBe('조밀 · 1.08×');
    expect(
      document.querySelector('[data-pref-value="large"] span')?.textContent,
    ).toBe('읽기 쉬움 · 1.3×');
    const listener = (event: Event): void => {
      onPreferenceClick(event);
    };
    document.addEventListener('click', listener);

    const large = document.querySelector<HTMLElement>(
      '[data-pref-key="uiScale"][data-pref-value="large"]',
    )!;
    large.click();
    expect(getPreferences().uiScale).toBe('large');
    expect(large.classList.contains('active')).toBe(true);
    expect(large.getAttribute('aria-pressed')).toBe('true');

    const motion = document.querySelector<HTMLElement>('[data-pref-key="reducedMotion"]')!;
    motion.click();
    expect(getPreferences().reducedMotion).toBe(true);
    expect(motion.querySelector('span')?.textContent).toBe('ON');

    const speed = document.querySelector<HTMLElement>(
      '[data-pref-key="cameraSpeed"][data-pref-value="slow"]',
    )!;
    speed.click();
    expect(getPreferences().cameraSpeed).toBe('slow');
    expect(JSON.parse(localStorage.getItem('hexrts.preferences')!)).toMatchObject({
      uiScale: 'large',
      reducedMotion: true,
      cameraSpeed: 'slow',
    });

    document.querySelector<HTMLElement>('[data-pref-reset]')!.click();
    expect(getPreferences()).toEqual({
      uiScale: 'auto',
      reducedMotion: false,
      highContrast: false,
      cameraSpeed: 'normal',
      zoomSpeed: 'normal',
      alwaysHealthBars: false,
    });
    syncPreferenceControls();
    expect(document.documentElement.dataset['uiScale']).toBeUndefined();
    document.removeEventListener('click', listener);
  });
});
