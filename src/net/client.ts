import type { Command } from '../sim/types';
import { LockstepSession } from './lockstep';
import {
  MAX_CHAT_LENGTH,
  MAX_INPUT_FRAME_BYTES,
  MAX_LOCKSTEP_COMMANDS_PER_TICK,
  PROTOCOL_VERSION,
  sanitizeCommands,
  type ChatLine,
  type ClientMsg,
  type Difficulty,
  type MatchMode,
  type NetworkStart,
  type RoomSummary,
  type RoomView,
  type ServerMsg,
} from './protocol';
import { connectTransport, type Transport } from './transport';
import { decodeServerInputs } from './inputCodec';

type NetStatus = 'offline' | 'connecting' | 'online';

export interface NetSnapshot {
  status: NetStatus;
  error: string;
  clientId: string;
  name: string;
  rooms: RoomSummary[];
  room: RoomView | null;
  chat: ChatLine[];
  playing: boolean;
  revision: number;
}

interface BufferedInput {
  span: number;
  cmds: Command[];
}

/**
 * Inputs are buffered only while the match's lockstep session is still being
 * constructed. The cap is far above a realistic startup gap; if it is ever
 * hit, the earliest ticks are kept (they are needed first) and later frames
 * are dropped. The lockstep session then reports an input timeout instead of
 * waiting forever.
 */
const MAX_BUFFERED_INPUTS = 4096;
/** Bytes retained before the match's lockstep session is ready. */
const MAX_BUFFERED_INPUT_BYTES = MAX_INPUT_FRAME_BYTES * 4;

/**
 * Browser-side relay client. Owns lobby state but hands command batches to a
 * LockstepSession once the match starts. The relay is a WebSocket transport.
 */
export class NetClient {
  private transport: Transport | null = null;
  private status: NetStatus = 'offline';
  private error = '';
  private clientId = '';
  private readonly name: string;
  private rooms: RoomSummary[] = [];
  private room: RoomView | null = null;
  private chat: ChatLine[] = [];
  private chatRev = 0;
  private playing = false;
  private buffered = new Map<number, Map<number, BufferedInput>>();
  private bufferedCount = 0;
  private bufferedBytes = 0;
  private lockstep: LockstepSession | null = null;
  /** A terminal relay event that arrived while the match was still loading. */
  private pendingStop: string | null = null;
  /** Ignore room/start messages queued before a local leave is processed. */
  private departing = false;
  private handshakeTimer = 0;
  private connectGeneration = 0;
  private revision = 0;
  onStart: ((start: NetworkStart) => void) | null = null;
  onPeerLeft: ((player: number, name: string) => void) | null = null;
  onDesync: ((tick: number) => void) | null = null;
  onChat: ((name: string, text: string) => void) | null = null;
  onClose: ((reason: string) => void) | null = null;

  constructor(name: string) {
    this.name = name.trim().slice(0, 18) || '지휘관';
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get hasRoom(): boolean {
    return this.room !== null;
  }

  get netRevision(): number {
    return this.revision;
  }

  get chatRevision(): number {
    return this.chatRev;
  }

  get chatLines(): readonly ChatLine[] {
    return this.chat;
  }

  snapshot(): NetSnapshot {
    return {
      status: this.status,
      error: this.error,
      clientId: this.clientId,
      name: this.name,
      rooms: this.rooms.map((room) => ({ ...room })),
      room: this.room
        ? { ...this.room, humans: this.room.humans.map((human) => ({ ...human })) }
        : null,
      chat: this.chat.map((line) => ({ ...line })),
      playing: this.playing,
      revision: this.revision,
    };
  }

  async connect(url: string): Promise<void> {
    if (this.transport) this.disconnect();
    const generation = ++this.connectGeneration;
    this.chat = [];
    this.chatRev++;
    this.status = 'connecting';
    this.error = '';
    this.pendingStop = null;
    this.departing = false;
    this.revision++;
    try {
      const transport = await connectTransport(url);
      if (generation !== this.connectGeneration) {
        transport.close();
        return;
      }
      this.transport = transport;
      transport.onMessage((message) => {
        if (this.transport === transport) this.handle(message);
      });
      transport.onBinary((frame) => {
        if (this.transport === transport) this.handleInputFrame(frame);
      });
      transport.onClose((reason) => {
        if (this.transport === transport) this.handleClose(reason);
      });
      this.sendState({ t: 'hello', name: this.name, version: PROTOCOL_VERSION });
      if (this.status === 'connecting') {
        this.handshakeTimer = window.setTimeout(() => {
          this.handshakeTimer = 0;
          if (this.transport === transport && this.status === 'connecting') {
            this.transport = null;
            transport.close();
            this.error = 'relay handshake timed out';
            this.status = 'offline';
            this.revision++;
            this.onClose?.(this.error);
          }
        }, 6000);
      }
    } catch (error) {
      if (generation !== this.connectGeneration) return;
      this.status = 'offline';
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  disconnect(): void {
    this.connectGeneration++;
    if (this.handshakeTimer) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = 0;
    }
    this.transport?.close();
    this.transport = null;
    this.pendingStop = null;
    this.departing = false;
    this.clientId = '';
    this.status = 'offline';
    this.error = '';
    this.room = null;
    this.rooms = [];
    this.chat = [];
    this.chatRev++;
    this.playing = false;
    this.clearBufferedInputs();
    this.lockstep?.stop('relay closed');
    this.lockstep = null;
    this.revision++;
  }

  requestList(): void {
    this.sendToTransport({ t: 'list' });
  }

  createRoom(
    name: string,
    mode: MatchMode,
    difficulty: Difficulty,
    seed?: number,
  ): void {
    this.error = '';
    this.departing = false;
    this.chat = [];
    this.chatRev++;
    this.revision++;
    this.sendState({
      t: 'create',
      name,
      mode,
      difficulty,
      ...(seed !== undefined ? { seed } : {}),
    });
    this.clearBufferedInputs();
  }

  joinRoom(roomId: string): void {
    this.clearBufferedInputs();
    this.error = '';
    this.departing = false;
    this.chat = [];
    this.chatRev++;
    this.revision++;
    this.sendState({ t: 'join', roomId });
  }

  leaveRoom(): void {
    this.sendState({ t: 'leave' });
    this.departing = true;
    this.pendingStop = null;
    this.lockstep?.stop('left room');
    this.lockstep = null;
    this.room = null;
    this.chat = [];
    this.chatRev++;
    this.playing = false;
    this.clearBufferedInputs();
    this.revision++;
  }

  setReady(ready: boolean): void {
    this.error = '';
    this.revision++;
    this.sendState({ t: 'ready', ready });
  }

  startRoom(): void {
    this.error = '';
    this.revision++;
    this.sendState({ t: 'start' });
  }

  sendInputFrame(frame: Uint8Array): void {
    const transport = this.transport;
    if (!transport || !transport.sendBinary(frame)) {
      this.lockstep?.stop('relay send failed');
      this.handleClose('relay send failed');
    }
  }

  sendChat(text: string): boolean {
    const clean = text.trim().slice(0, MAX_CHAT_LENGTH);
    if (!clean) return false;
    return this.sendToTransport({ t: 'chat', text: clean });
  }

  attachLockstep(lockstep: LockstepSession): void {
    this.lockstep = lockstep;
    const pendingStop = this.pendingStop;
    this.pendingStop = null;
    if (pendingStop) {
      this.clearBufferedInputs();
      lockstep.stop(pendingStop);
      return;
    }
    const buffered = this.buffered;
    this.buffered = new Map();
    this.bufferedCount = 0;
    this.bufferedBytes = 0;
    const pending: Array<{ player: number; tick: number; input: BufferedInput }> = [];
    for (const [player, byTick] of buffered) {
      for (const [tick, input] of byTick) pending.push({ player, tick, input });
    }
    // Oldest ticks first; the lockstep session needs them before the future.
    pending.sort((a, b) => a.tick - b.tick || a.player - b.player);
    for (const entry of pending) {
      lockstep.receiveInputs(entry.player, entry.tick, entry.input.cmds, entry.input.span);
    }
  }

  detachLockstep(): void {
    this.lockstep = null;
    this.pendingStop = null;
    this.clearBufferedInputs();
  }

  private sendToTransport(message: ClientMsg): boolean {
    const transport = this.transport;
    if (!transport) {
      this.lockstep?.stop('relay offline');
      return false;
    }
    if (transport.send(message)) return true;
    // A false return can mean temporary socket backpressure, not a dead link.
    // Terminal failures arrive through the transport's close event; dropping
    // a control message must not tear down a live match.
    return false;
  }

  private sendState(message: ClientMsg): boolean {
    const transport = this.transport;
    if (!transport) {
      this.sendToTransport(message);
      return false;
    }
    const sent = this.sendToTransport(message);
    if (!sent) {
      // Lobby/leave/start frames change authoritative relay state. A silent
      // backpressure drop would leave the server and UI disagreeing, so close
      // the socket and let the relay's close path remove the membership.
      this.handleClose('relay send failed');
      return false;
    }
    return true;
  }

  private bufferInput(player: number, tick: number, span: number, cmds: Command[]): void {
    if (!Number.isInteger(player) || !Number.isInteger(tick)) return;
    const byTick = this.buffered.get(player);
    if (byTick?.has(tick)) return;
    if (this.bufferedCount >= MAX_BUFFERED_INPUTS) return;
    if (byTick) byTick.set(tick, { span, cmds });
    else this.buffered.set(player, new Map([[tick, { span, cmds }]]));
    this.bufferedCount++;
  }

  private clearBufferedInputs(): void {
    this.buffered = new Map();
    this.bufferedCount = 0;
    this.bufferedBytes = 0;
  }

  private handle(message: ServerMsg): void {
    if (message.t !== 'chat') this.revision++;
    switch (message.t) {
      case 'welcome':
        if (this.handshakeTimer) {
          window.clearTimeout(this.handshakeTimer);
          this.handshakeTimer = 0;
        }
        this.clientId = message.clientId;
        this.rooms = message.rooms;
        this.status = 'online';
        this.error = '';
        break;
      case 'rooms':
        this.rooms = message.rooms;
        break;
      case 'room':
        if (!this.departing) this.room = message.room;
        break;
      case 'left':
        if (!this.lockstep && this.playing) this.pendingStop = 'left room';
        this.lockstep?.stop('left room');
        this.lockstep = null;
        this.clearBufferedInputs();
        this.room = null;
        this.playing = false;
        break;
      case 'error':
        this.error = message.message;
        break;
      case 'start':
        // A start can already be queued on the socket before a leave/join
        // sequence. Require the start to belong to the currently joined room.
        if (this.departing || this.room?.id !== message.start.roomId) break;
        this.clearBufferedInputs();
        this.playing = true;
        this.error = '';
        this.onStart?.(message.start);
        break;
      case 'peerLeft':
        if (this.lockstep) this.lockstep.stop('peer left');
        else if (this.playing) this.pendingStop = 'peer left';
        this.onPeerLeft?.(message.player, message.name);
        break;
      case 'desync':
        if (!this.lockstep && this.playing) this.pendingStop = 'desync';
        this.onDesync?.(message.tick);
        break;
      case 'chat':
        this.chat.push({ name: message.name, text: message.text });
        if (this.chat.length > 40) this.chat.shift();
        this.chatRev++;
        this.onChat?.(message.name, message.text);
        break;
      default:
        break;
    }
  }

  private handleInputFrame(frame: Uint8Array): void {
    // The lockstep never consumes more than this many commands per batch;
    // decoding to that cap also bounds relay-supplied allocation.
    const decoded = decodeServerInputs(frame, MAX_LOCKSTEP_COMMANDS_PER_TICK);
    if (!decoded) return;
    const lockstep = this.lockstep;
    if (!lockstep) {
      // Binary inputs are match-local. Ignore them in the lobby and cap what
      // can be replayed if a start arrives while decoding is in flight.
      if (!this.playing) return;
      if (this.bufferedBytes + frame.byteLength > MAX_BUFFERED_INPUT_BYTES) return;
      this.bufferedBytes += frame.byteLength;
    }
    for (const batch of decoded.batches) {
      // The relay sanitizes, but the client accepts arbitrary relay URLs; keep
      // the same canonical boundary as every other untrusted input source.
      const cmds = sanitizeCommands(batch.cmds, MAX_LOCKSTEP_COMMANDS_PER_TICK);
      if (lockstep) {
        lockstep.receiveInputs(batch.player, decoded.tick, cmds, batch.span);
      } else {
        this.bufferInput(batch.player, decoded.tick, batch.span, cmds);
      }
    }
  }

  private handleClose(reason: string): void {
    if (this.handshakeTimer) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = 0;
    }
    const wasPlaying = this.playing;
    this.status = 'offline';
    if (!this.error) this.error = reason.slice(0, 512);
    this.playing = false;
    this.room = null;
    this.rooms = [];
    this.clientId = '';
    if (wasPlaying && !this.lockstep) this.pendingStop = reason;
    const transport = this.transport;
    this.transport = null;
    // A failed send can return false while the socket is still OPEN (outbound
    // backlog), so explicitly close it. Otherwise the relay keeps the room
    // membership and the orphan socket answers heartbeats forever.
    transport?.close();
    this.clearBufferedInputs();
    this.lockstep?.stop(reason);
    this.revision++;
    this.onClose?.(reason);
  }
}
