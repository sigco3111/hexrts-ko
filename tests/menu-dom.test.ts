// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const previewMocks = vi.hoisted(() => ({ cancel: vi.fn() }));

vi.mock('../src/ui/mapPreview', () => ({
  drawMapPreview: vi.fn(async (canvas: HTMLCanvasElement) => {
    canvas.width = 64;
    canvas.height = 64;
    return { seed: 123, width: 64, height: 64, landPercent: 50, deposits: 1 };
  }),
}));
vi.mock('../src/ui/mapPreviewLifecycle', () => ({
  cancelMapPreview: previewMocks.cancel,
}));

import type { App } from '../src/app';
import { defaultRelayUrl } from '../src/net/transport';
import { Menu } from '../src/ui/menu';

function appStub(): { app: App; startSkirmish: ReturnType<typeof vi.fn> } {
  const startSkirmish = vi.fn(async () => {});
  const app = {
    startSkirmish,
    netSnapshot: () => null,
  } as unknown as App;
  return { app, startSkirmish };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  localStorage.clear();
  document.body.innerHTML = '<div id="menu-root"></div><div id="modal-root"></div>';
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('menu interaction state', () => {
  it('clears active IME composition when the view changes, then resumes Escape navigation', async () => {
    const { app } = appStub();
    const menu = new Menu(app);
    menu.showMain();
    const skirmish = document.querySelector<HTMLElement>('[data-menu="skirmish"]')!;
    skirmish.click();
    await vi.runAllTimersAsync();
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('skirmish');
    expect(document.activeElement?.textContent?.trim()).toBe('소규모 교전');

    const panel = document.getElementById('menu-panel')!;
    panel.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('skirmish');

    menu.hide();
    await vi.runAllTimersAsync();
    expect(previewMocks.cancel).toHaveBeenCalled();
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="skirmish"]')!.click();
    await vi.runAllTimersAsync();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('main');
    expect(document.activeElement?.textContent?.trim()).toBe('목차');
  });

  it('returns from settings to the skirmish deployment that opened it', async () => {
    const { app } = appStub();
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="skirmish"]')!.click();
    await vi.runAllTimersAsync();
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('skirmish');

    document.querySelector<HTMLElement>('[data-menu="settings"]')!.click();
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('settings');
    document
      .querySelector<HTMLElement>('[data-menu="settings-close"]')!
      .click();
    await vi.runAllTimersAsync();
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('skirmish');
    menu.hide();
    await vi.runAllTimersAsync();
  });

  it('cancels a focused menu field with Escape without leaving the view', async () => {
    const { app } = appStub();
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="skirmish"]')!.click();
    await vi.runAllTimersAsync();
    const seed = document.getElementById('seed-input') as HTMLInputElement;
    seed.focus();
    seed.value = '12345';
    seed.dispatchEvent(new Event('input', { bubbles: true }));
    seed.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('skirmish');
    expect(document.activeElement).not.toBe(seed);
    menu.hide();
    await vi.runAllTimersAsync();
  });

  it('restores and saves the last relay endpoint', async () => {
    localStorage.setItem('hexrts.relayUrl', 'relay.example:8787');
    const connectRelay = vi.fn(async () => {});
    const requestOnlineRooms = vi.fn();
    const snapshot = {
      status: 'offline',
      error: '',
      clientId: '',
      name: 'TESTER',
      rooms: [],
      room: null,
      playing: false,
      revision: 0,
    };
    const app = {
      startSkirmish: vi.fn(async () => {}),
      netSnapshot: () => snapshot,
      netRevision: () => 0,
      netChatRevision: () => 0,
      netChatLines: () => [],
      connectRelay,
      requestOnlineRooms,
      disconnectRelay: vi.fn(),
      leaveOnlineRoom: vi.fn(),
    } as unknown as App;
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="multiplayer"]')!.click();

    const endpoint = document.getElementById('server-input') as HTMLInputElement;
    expect(endpoint.value).toBe('relay.example:8787');
    endpoint.value = 'wss://relay.example/custom';
    endpoint.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[data-menu="mp-connect"]')!.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(connectRelay).toHaveBeenCalledWith(
      'wss://relay.example/custom',
      '지휘관',
    );
    expect(localStorage.getItem('hexrts.relayUrl')).toBe('wss://relay.example/custom');

    document.querySelector<HTMLElement>('[data-menu="mp-reset-url"]')!.click();
    const resetEndpoint = document.getElementById('server-input') as HTMLInputElement;
    expect(resetEndpoint.value).toBe(defaultRelayUrl());
    expect(localStorage.getItem('hexrts.relayUrl')).toBeNull();
    menu.hide();
  });

  it('rejects malformed relay endpoints inline', () => {
    const connectRelay = vi.fn();
    const snapshot = {
      status: 'offline',
      error: '',
      clientId: '',
      name: 'TESTER',
      rooms: [],
      room: null,
      playing: false,
      revision: 0,
    };
    const app = {
      startSkirmish: vi.fn(async () => {}),
      netSnapshot: () => snapshot,
      netRevision: () => 0,
      netChatRevision: () => 0,
      netChatLines: () => [],
      connectRelay,
      requestOnlineRooms: vi.fn(),
      disconnectRelay: vi.fn(),
      leaveOnlineRoom: vi.fn(),
    } as unknown as App;
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="multiplayer"]')!.click();

    const endpoint = document.getElementById('server-input') as HTMLInputElement;
    endpoint.value = 'not a url';
    endpoint.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[data-menu="mp-connect"]')!.click();

    const error = document.getElementById('relay-endpoint-error')!;
    expect(connectRelay).not.toHaveBeenCalled();
    expect(error.classList.contains('hidden')).toBe(false);
    expect(endpoint.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(endpoint);

    endpoint.value = 'ws://relay.example/ws#fragment';
    endpoint.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[data-menu="mp-connect"]')!.click();
    expect(connectRelay).not.toHaveBeenCalled();
    expect(error.classList.contains('hidden')).toBe(false);
    expect(endpoint.getAttribute('aria-invalid')).toBe('true');

    endpoint.value = 'ws://operator:secret@relay.example/ws';
    endpoint.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[data-menu="mp-connect"]')!.click();
    expect(connectRelay).not.toHaveBeenCalled();
    expect(error.classList.contains('hidden')).toBe(false);
    expect(endpoint.getAttribute('aria-invalid')).toBe('true');

    endpoint.value = 'relay.example:8787';
    endpoint.dispatchEvent(new Event('input', { bubbles: true }));
    expect(error.classList.contains('hidden')).toBe(true);
    expect(endpoint.hasAttribute('aria-invalid')).toBe(false);
    menu.hide();
  });

  it('announces relay errors', () => {
    const snapshot = {
      status: 'offline',
      error: 'link down',
      clientId: '',
      name: 'TESTER',
      rooms: [],
      room: null,
      playing: false,
      revision: 0,
    };
    const app = {
      startSkirmish: vi.fn(async () => {}),
      netSnapshot: () => snapshot,
      netRevision: () => 0,
      netChatRevision: () => 0,
      netChatLines: () => [],
      connectRelay: vi.fn(),
      requestOnlineRooms: vi.fn(),
      disconnectRelay: vi.fn(),
      leaveOnlineRoom: vi.fn(),
    } as unknown as App;
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="multiplayer"]')!.click();
    expect(
      document.querySelector('.lobby-status.error')?.getAttribute('role'),
    ).toBe('alert');
    menu.hide();
  });

  it('announces relay negotiation and focuses its heading', () => {
    const snapshot = {
      status: 'offline',
      error: '',
      clientId: '',
      name: 'TESTER',
      rooms: [],
      room: null,
      playing: false,
      revision: 0,
    };
    const connectRelay = vi.fn(() => new Promise<void>(() => {}));
    const app = {
      startSkirmish: vi.fn(async () => {}),
      netSnapshot: () => snapshot,
      netRevision: () => 0,
      netChatRevision: () => 0,
      netChatLines: () => [],
      connectRelay,
      requestOnlineRooms: vi.fn(),
      disconnectRelay: vi.fn(),
      leaveOnlineRoom: vi.fn(),
    } as unknown as App;
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="multiplayer"]')!.click();
    document.querySelector<HTMLElement>('[data-menu="mp-connect"]')!.click();

    expect(document.activeElement?.textContent).toContain('멀티플레이');
    const status = document.querySelector('.panel-status[role="status"]');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toContain('협상 중');
    menu.hide();
  });

  it('disconnects a relay session when backing out of the multiplayer view', async () => {
    const disconnectRelay = vi.fn();
    const snapshot = {
      status: 'connecting',
      error: '',
      clientId: 'self',
      name: 'TESTER',
      rooms: [],
      room: null,
      playing: false,
      revision: 1,
    };
    const app = {
      startSkirmish: vi.fn(async () => {}),
      netSnapshot: () => snapshot,
      netRevision: () => 1,
      netChatRevision: () => 0,
      netChatLines: () => [],
      disconnectRelay,
      leaveOnlineRoom: vi.fn(),
    } as unknown as App;
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="multiplayer"]')!.click();
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('multiplayer');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(disconnectRelay).toHaveBeenCalledTimes(1);
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('main');
    menu.hide();
  });

  it('returns from settings to an active theater instead of the main menu', async () => {
    const startSkirmish = vi.fn(async () => {});
    const snapshot = {
      status: 'online',
      error: '',
      clientId: 'self',
      name: 'TESTER',
      rooms: [],
      playing: false,
      revision: 1,
      chat: [],
      room: {
        id: 'room-a',
        name: 'ALPHA',
        seed: 99,
        hostClientId: 'self',
        mode: '1v1',
        difficulty: 'normal',
        status: 'lobby',
        humans: [{ clientId: 'self', name: 'TESTER', ready: true }],
      },
    };
    const app = {
      startSkirmish,
      netSnapshot: () => snapshot,
      netRevision: () => 1,
      netChatRevision: () => 0,
      netChatLines: () => [],
      chatAvailable: () => true,
      leaveOnlineRoom: vi.fn(),
      startOnlineRoom: vi.fn(),
      setOnlineReady: vi.fn(),
      requestOnlineRooms: vi.fn(),
    } as unknown as App;
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="settings"]')!.click();
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('settings');
    expect(
      document.querySelector<HTMLElement>('[data-menu="settings-close"]')?.textContent,
    ).toContain('전장으로 돌아가기');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.getElementById('menu-root')!.dataset['view']).toBe('multiplayer');
    menu.hide();
  });

  it('deploys the selected seed and callsign', async () => {
    const { app, startSkirmish } = appStub();
    const menu = new Menu(app);
    menu.showMain();
    document.querySelector<HTMLElement>('[data-menu="skirmish"]')!.click();
    await vi.runAllTimersAsync();

    const callsign = document.getElementById('callsign-input') as HTMLInputElement;
    callsign.value = 'TESTER';
    callsign.dispatchEvent(new Event('input', { bubbles: true }));
    const seed = document.getElementById('seed-input') as HTMLInputElement;
    seed.value = 'not-a-seed';
    seed.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[data-menu="deploy"]')!.click();
    expect(startSkirmish).not.toHaveBeenCalled();

    seed.value = '123';
    seed.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[data-menu="deploy"]')!.click();
    expect(startSkirmish).toHaveBeenCalledWith(
      expect.objectContaining({ callsign: 'TESTER', seed: 123 }),
    );
  });
  it('keeps focus on the same room JOIN button across lobby polls', () => {
    const snapshot = {
      status: 'online',
      error: '',
      clientId: 'self',
      name: 'TESTER',
      rooms: [
        {
          id: 'room-a',
          name: 'ALPHA',
          mode: '1v1',
          difficulty: 'normal',
          humans: 1,
          status: 'lobby',
        },
        {
          id: 'room-b',
          name: 'BETA',
          mode: '1v1',
          difficulty: 'normal',
          humans: 1,
          status: 'lobby',
        },
      ],
      room: null,
      chat: [],
      playing: false,
      revision: 1,
    };
    let revision = 1;
    const app = {
      startSkirmish: vi.fn(async () => {}),
      netSnapshot: () => ({ ...snapshot, revision }),
      netRevision: () => revision,
      netChatRevision: () => 0,
      netChatLines: () => [],
    } as unknown as App;
    const menu = new Menu(app);
    const seam = menu as unknown as { showMultiplayer(): void; refreshMultiplayer(force: boolean): void };
    seam.showMultiplayer();
    const joinB = document.querySelector<HTMLElement>(
      '[data-menu="mp-join"][data-room="room-b"]',
    )!;
    expect(joinB).not.toBeNull();
    joinB.focus();
    expect(document.activeElement).toBe(joinB);

    revision++;
    snapshot.revision = revision;
    (snapshot.rooms[0] as { humans: number }).humans = 2;
    seam.refreshMultiplayer(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-menu="mp-join"][data-room="room-b"]'),
    );
  });
});