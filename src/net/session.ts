import type { NetClient, NetSnapshot } from './client';
import type { ChatLine, Difficulty, MatchMode, NetworkStart } from './protocol';

interface NetworkLifecycle {
  onStart: (start: NetworkStart) => void;
  onPeerLeft: (player: number, name: string) => void;
  onDesync: (tick: number) => void;
  onChat: (name: string, text: string) => void;
  onClose: (reason: string) => void;
}

/** Owns the relay client and the status label shown by the HUD/menu. */
export class NetworkSession {
  private net: NetClient | null = null;
  private label = '로컬 시뮬';
  private terminal = false;
  private generation = 0;

  constructor(private readonly onChange: () => void) {}

  get client(): NetClient | null {
    return this.net;
  }

  get status(): string {
    return this.label;
  }

  get statusTerminal(): boolean {
    return this.terminal;
  }

  get isPlaying(): boolean {
    return this.net?.isPlaying ?? false;
  }

  get netRevision(): number {
    return this.net?.netRevision ?? -1;
  }

  get chatRevision(): number {
    return this.net?.chatRevision ?? -1;
  }

  get chatLines(): readonly ChatLine[] {
    return this.net?.chatLines ?? [];
  }

  get canChat(): boolean {
    return !!this.net && !this.terminal && this.net.hasRoom;
  }

  sendChat(text: string): boolean {
    if (!this.canChat || !this.net) return false;
    return this.net.sendChat(text);
  }

  snapshot(): NetSnapshot | null {
    return this.net?.snapshot() ?? null;
  }

  setStatus(label: string, terminal = false): boolean {
    if (label === this.label && terminal === this.terminal) return false;
    this.label = label;
    this.terminal = terminal;
    this.onChange();
    return true;
  }

  async connect(url: string, callsign: string, lifecycle: NetworkLifecycle): Promise<void> {
    this.disconnect();
    const generation = ++this.generation;
    const { NetClient: Client } = await import('./client');
    if (generation !== this.generation) return;
    const client = new Client(callsign);
    client.onStart = (start) => lifecycle.onStart(start);
    client.onPeerLeft = (player, name) => {
      this.setStatus('온라인 · 플레이어 이탈', true);
      lifecycle.onPeerLeft(player, name);
    };
    client.onDesync = (tick) => {
      this.setStatus('온라인 · 동기 불일치', true);
      lifecycle.onDesync(tick);
    };
    client.onChat = (name, text) => lifecycle.onChat(name, text);
    client.onClose = (reason) => {
      this.setStatus('릴레이 끊김', true);
      lifecycle.onClose(reason);
    };
    this.net = client;
    this.setStatus('릴레이 연결 중');
    try {
      await client.connect(url);
    } catch (error) {
      // A newer connection may have replaced this attempt while its handshake
      // was in flight; its failure must not poison the active session.
      if (generation !== this.generation || this.net !== client) return;
      this.setStatus('릴레이 오프라인', true);
      throw error;
    }
    if (generation !== this.generation) {
      client.disconnect();
      return;
    }
    if (this.terminal || client.snapshot().status === 'offline') {
      this.setStatus('릴레이 끊김', true);
      return;
    }
    this.setStatus('릴레이 준비');
  }

  disconnect(): void {
    this.generation++;
    if (this.net) {
      const net = this.net;
      net.onStart = null;
      net.onPeerLeft = null;
      net.onDesync = null;
      net.onChat = null;
      net.onClose = null;
      net.disconnect();
      this.net = null;
    }
    this.setStatus('로컬 시뮬');
  }

  createRoom(name: string, mode: MatchMode, difficulty: Difficulty, seed?: number): void {
    this.net?.createRoom(name, mode, difficulty, seed);
  }

  joinRoom(roomId: string): void {
    this.net?.joinRoom(roomId);
  }

  leaveRoom(): void {
    this.net?.leaveRoom();
    if (!this.net) {
      this.setStatus('로컬 시뮬');
      return;
    }
    if (this.net.snapshot().status === 'online') this.setStatus('릴레이 준비');
    else this.setStatus('릴레이 오프라인', true);
  }

  leaveMatch(): void {
    this.net?.detachLockstep();
    this.net?.leaveRoom();
    if (!this.net) {
      this.setStatus('로컬 시뮬');
      return;
    }
    if (this.net.snapshot().status === 'online') this.setStatus('릴레이 준비');
    else this.setStatus('릴레이 오프라인', true);
  }

  setReady(ready: boolean): void {
    this.net?.setReady(ready);
  }

  startRoom(): void {
    this.net?.startRoom();
  }

  requestList(): void {
    this.net?.requestList();
  }
}
