import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  interface MockClient {
    onStart: ((start: never) => void) | null;
    onPeerLeft: ((player: number, name: string) => void) | null;
    onDesync: ((tick: number) => void) | null;
    onChat: ((name: string, text: string) => void) | null;
    onClose: ((reason: string) => void) | null;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    detachLockstep: ReturnType<typeof vi.fn>;
    leaveRoom: ReturnType<typeof vi.fn>;
    snapshot: ReturnType<typeof vi.fn>;
    online: boolean;
  }
  return {
    last: null as MockClient | null,
    connectImpl: async (): Promise<void> => {},
  };
});

vi.mock('../src/net/client', () => ({
  NetClient: class {
    onStart: ((start: never) => void) | null = null;
    onPeerLeft: ((player: number, name: string) => void) | null = null;
    onDesync: ((tick: number) => void) | null = null;
    onChat: ((name: string, text: string) => void) | null = null;
    onClose: ((reason: string) => void) | null = null;
    isPlaying = false;
    online = true;
    connect = vi.fn((_url: string) => mocks.connectImpl());
    disconnect = vi.fn();
    detachLockstep = vi.fn();
    leaveRoom = vi.fn();
    snapshot = vi.fn(() => ({ status: this.online ? 'online' : 'offline' }));

    constructor() {
      mocks.last = this;
    }
  },
}));

import { NetworkSession } from '../src/net/session';

describe('network session facade', () => {
  beforeEach(() => {
    mocks.last = null;
    mocks.connectImpl = async () => {};
  });

  it('cancels an in-flight connect when the session is disconnected', async () => {
    const session = new NetworkSession(() => {});
    const connecting = session.connect('ws://relay.invalid', 'TEST', {
      onStart: vi.fn(),
      onPeerLeft: vi.fn(),
      onDesync: vi.fn(),
      onChat: vi.fn(),
      onClose: vi.fn(),
    });
    session.disconnect();
    await connecting;
    expect(session.client).toBeNull();
    expect(session.status).toBe('로컬 시뮬');
  });

  it('disconnects a handshake that finishes after a newer connection replaced it', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    mocks.connectImpl = async () => {
      call++;
      if (call === 1) await firstGate;
    };
    const session = new NetworkSession(() => {});
    const lifecycle = {
      onStart: vi.fn(),
      onPeerLeft: vi.fn(),
      onDesync: vi.fn(),
      onChat: vi.fn(),
      onClose: vi.fn(),
    };
    const first = session.connect('ws://relay.invalid/one', 'ONE', lifecycle);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const firstClient = mocks.last!;
    const second = session.connect('ws://relay.invalid/two', 'TWO', lifecycle);
    await second;
    expect(session.client).not.toBe(firstClient);
    releaseFirst();
    await first;
    expect(firstClient.disconnect).toHaveBeenCalledTimes(2);
    expect(session.client).not.toBe(firstClient);
    expect(session.status).toBe('릴레이 준비');
  });

  it('marks a failed handshake offline and rethrows the original error', async () => {
    const failure = new Error('handshake refused');
    mocks.connectImpl = async () => {
      throw failure;
    };
    const session = new NetworkSession(() => {});

    await expect(
      session.connect('ws://relay.invalid', 'TEST', {
        onStart: vi.fn(),
        onPeerLeft: vi.fn(),
        onDesync: vi.fn(),
        onChat: vi.fn(),
        onClose: vi.fn(),
      }),
    ).rejects.toBe(failure);
    expect(session.status).toBe('릴레이 오프라인');
    expect(session.statusTerminal).toBe(true);
  });

  it('does not let a superseded handshake rejection poison the newer session', async () => {
    let rejectFirst!: (error: Error) => void;
    const firstGate = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    let call = 0;
    mocks.connectImpl = async () => {
      call++;
      if (call === 1) await firstGate;
    };
    const session = new NetworkSession(() => {});
    const lifecycle = {
      onStart: vi.fn(),
      onPeerLeft: vi.fn(),
      onDesync: vi.fn(),
      onChat: vi.fn(),
      onClose: vi.fn(),
    };
    const first = session.connect('ws://relay.invalid/one', 'ONE', lifecycle);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const staleClient = mocks.last!;
    await session.connect('ws://relay.invalid/two', 'TWO', lifecycle);
    expect(session.status).toBe('릴레이 준비');
    rejectFirst(new Error('stale handshake'));
    await first;
    expect(session.client).not.toBe(staleClient);
    expect(session.status).toBe('릴레이 준비');
    expect(session.statusTerminal).toBe(false);
  });

  it('keeps a healthy relay ready after leaving a room', async () => {
    const session = new NetworkSession(() => {});
    await session.connect('ws://relay.invalid', 'TEST', {
      onStart: vi.fn(),
      onPeerLeft: vi.fn(),
      onDesync: vi.fn(),
      onChat: vi.fn(),
      onClose: vi.fn(),
    });
    expect(session.status).toBe('릴레이 준비');
    const client = mocks.last!;
    session.leaveRoom();
    expect(client.leaveRoom).toHaveBeenCalledTimes(1);
    expect(session.status).toBe('릴레이 준비');
    expect(session.statusTerminal).toBe(false);
    session.leaveMatch();
    expect(client.detachLockstep).toHaveBeenCalledTimes(1);
    expect(client.leaveRoom).toHaveBeenCalledTimes(2);
    expect(session.status).toBe('릴레이 준비');
    expect(session.statusTerminal).toBe(false);
  });

  it('owns relay status transitions and forwards lifecycle hooks', async () => {
    const onChange = vi.fn();
    const session = new NetworkSession(onChange);
    const peerLeft = vi.fn();
    const desync = vi.fn();
    const chat = vi.fn();
    const closed = vi.fn();
    await session.connect('ws://relay.invalid', 'TEST', {
      onStart: vi.fn(),
      onPeerLeft: peerLeft,
      onDesync: desync,
      onChat: chat,
      onClose: closed,
    });
    expect(session.status).toBe('릴레이 준비');
    expect(onChange).toHaveBeenCalled();

    mocks.last!.onPeerLeft!(2, 'PEER');
    expect(session.status).toBe('온라인 · 플레이어 이탈');
    expect(session.statusTerminal).toBe(true);
    expect(peerLeft).toHaveBeenCalledWith(2, 'PEER');

    mocks.last!.onDesync!(42);
    expect(session.status).toBe('온라인 · 동기 불일치');
    expect(desync).toHaveBeenCalledWith(42);

    mocks.last!.onChat!('PEER', 'hello');
    expect(chat).toHaveBeenCalledWith('PEER', 'hello');

    mocks.last!.onClose!('socket closed');
    expect(session.status).toBe('릴레이 끊김');
    expect(closed).toHaveBeenCalledWith('socket closed');

    mocks.last!.online = false;
    session.leaveMatch();
    expect(session.status).toBe('릴레이 오프라인');
    expect(session.statusTerminal).toBe(true);

    session.disconnect();
    expect(session.status).toBe('로컬 시뮬');
    expect(session.client).toBeNull();
  });
});
