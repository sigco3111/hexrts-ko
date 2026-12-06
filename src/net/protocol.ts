import type { Command, Difficulty, PlayerSetup } from '../sim/types';
import { mapDimensions } from '../sim/matchMeta';
export type { Difficulty } from '../sim/types';

export const PROTOCOL_VERSION = 10;
export const MAX_CHAT_LENGTH = 180;
export const MAX_COMMANDS_PER_TICK = 384;
export const MAX_ENTITY_LIST = 256;
export const MAX_BUILDING_LIST = 64;
export const MAX_TRANSPORT_LIST = 32;
export const MAX_CARGO_LIST = 64;
/**
 * Network batches are capped below the generic local-command limit so a
 * 24-player aggregate (including the worst-case 256-unit toggleWork list)
 * always fits MAX_INPUT_FRAME_BYTES. The relay applies the same cap.
 */
export const MAX_LOCKSTEP_COMMANDS_PER_TICK = 16;
/**
 * Upper bound for a legal binary input frame. A command can carry a 256-entry
 * entity list, a 64-entry building list, flags and a cell; 384 such commands
 * are just under 512 KiB. The relay's WebSocket payload cap uses this value.
 */
export const MAX_INPUT_FRAME_BYTES = 512 * 1024;
export const DEFAULT_INPUT_DELAY = 6;
/**
 * Ticks of input coverage per batch. Commands ride the first tick of the
 * batch and the remaining ticks are covered as empty. A longer interval means
 * fewer relay frames at the cost of up to `INPUT_BATCH_INTERVAL - 1` extra
 * ticks of input latency; coverage stays contiguous, so lockstep is unaffected.
 */
export const INPUT_BATCH_INTERVAL = 4;
export const MAX_INPUT_SPAN = INPUT_BATCH_INTERVAL - 1;

export type MatchMode = '1v1' | '2v2' | '4v4' | '12v12';

interface ModeSpec {
  label: string;
  totalPlayers: number;
  maxHumans: number;
  coop: boolean;
  description: string;
}

export const MATCH_MODES: Record<MatchMode, ModeSpec> = {
  '1v1': {
    label: '1V1',
    totalPlayers: 2,
    maxHumans: 2,
    coop: false,
    description: '작은 192×192 전장에서의 일대일 대결. 봇 한 명이 빈 슬롯을 채웁니다.',
  },
  '2v2': {
    label: '2V2 CO-OP',
    totalPlayers: 4,
    maxHumans: 2,
    coop: true,
    description: '지휘관 두 명이 남쪽 전선을 함께 지키며 봇 팀과 맞섭니다. 사람은 최대 두 명.',
  },
  '4v4': {
    label: '4V4',
    totalPlayers: 8,
    maxHumans: 8,
    coop: false,
    description: '지휘관 여덟 명, 팀이 번갈아 구성되며 봇이 모든 빈 슬롯을 채웁니다.',
  },
  '12v12': {
    label: '12V12',
    totalPlayers: 24,
    maxHumans: 24,
    coop: false,
    description: '352×352 절차 생성 전장에서 펼쳐지는 24인 대규모 전장.',
  },
};

export interface RoomSummary {
  id: string;
  name: string;
  mode: MatchMode;
  difficulty: Difficulty;
  humans: number;
  status: 'lobby' | 'playing';
}

export interface ChatLine {
  name: string;
  text: string;
}

interface LobbyHuman {
  clientId: string;
  name: string;
  ready: boolean;
}

export interface RoomView {
  id: string;
  name: string;
  mode: MatchMode;
  difficulty: Difficulty;
  seed: number;
  /** Host identity; clients derive `isHost` from `clientId === hostClientId`. */
  hostClientId: string;
  status: 'lobby' | 'playing';
  humans: LobbyHuman[];
}

export interface NetworkStart {
  roomId: string;
  roomName: string;
  seed: number;
  players: PlayerSetup[];
  /** Index into players for this client. */
  localPlayer: number;
  /** All human-controlled player indexes, in ascending order. */
  humanPlayers: number[];
  inputDelay: number;
  width: number;
  height: number;
}

/** One player's sanitized contribution to a relay-aggregated input frame. */
export interface PlayerBatch {
  player: number;
  span: number;
  cmds: Command[];
}

export interface ChecksumReport {
  tick: number;
  hash: number;
}

export type ClientMsg =
  | { t: 'hello'; name: string; version: number }
  | { t: 'list' }
  | { t: 'create'; name: string; mode: MatchMode; difficulty: Difficulty; seed?: number }
  | { t: 'join'; roomId: string }
  | { t: 'leave' }
  | { t: 'ready'; ready: boolean }
  | { t: 'start' }
  | { t: 'chat'; text: string };

export type ServerMsg =
  | {
      t: 'welcome';
      clientId: string;
      rooms: RoomSummary[];
    }
  | { t: 'rooms'; rooms: RoomSummary[] }
  | { t: 'room'; room: RoomView }
  | { t: 'left' }
  | { t: 'error'; message: string }
  | { t: 'start'; start: NetworkStart }
  | { t: 'peerLeft'; player: number; name: string }
  | { t: 'desync'; tick: number }
  | { t: 'chat'; name: string; text: string };

function isEntity(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value < 0x100000000
  );
}

function isCell(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < 1_000_000
  );
}

/**
 * Dedupe a small id list. Network command lists are usually a handful of
 * entities, so a linear scan avoids the per-command Set allocation; only large
 * selections (16+) pay for a Set, which keeps the worst case linear.
 */
function entityList(value: unknown, max = MAX_ENTITY_LIST): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: number[] = [];
  let seen: Set<number> | null = null;
  for (const item of value) {
    if (!isEntity(item)) continue;
    if (seen) {
      if (seen.has(item)) continue;
    } else if (out.includes(item)) {
      continue;
    }
    out.push(item);
    if (seen) seen.add(item);
    else if (out.length >= 16) seen = new Set(out);
    if (out.length >= max) break;
  }
  return out.length ? out : null;
}

function defId(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 48 ||
    value in Object.prototype ||
    !/^[a-z][a-zA-Z0-9_]*$/.test(value)
  ) {
    return null;
  }
  return value;
}

/**
 * Runtime validation at the network boundary. The simulation trusts commands,
 * so anything arriving from a peer must be canonicalized here. Invalid
 * commands are dropped rather than allowed to throw inside the tick.
 *
 * Optional flags are omitted rather than emitted as `false`; the simulation
 * treats absence as false, so this cuts wire size without changing behavior.
 */
export function sanitizeCommand(raw: unknown): Command | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const cmd = raw as RawCommandFields;
  if (typeof cmd.t !== 'string') return null;
  const queue = cmd.queue === true;
  switch (cmd.t) {
    case 'move': {
      const units = entityList(cmd.units);
      if (!units || !isCell(cmd.cell)) return null;
      return {
        t: 'move',
        units,
        cell: cmd.cell,
        ...(cmd.attackMove === true ? { attackMove: true } : {}),
        ...(queue ? { queue: true } : {}),
      };
    }
    case 'patrol': {
      const units = entityList(cmd.units);
      if (!units || !isCell(cmd.cell)) return null;
      return { t: 'patrol', units, cell: cmd.cell, ...(queue ? { queue: true } : {}) };
    }
    case 'attack': {
      const units = entityList(cmd.units);
      if (!units || !isEntity(cmd.target)) return null;
      return { t: 'attack', units, target: cmd.target, ...(queue ? { queue: true } : {}) };
    }
    case 'stop': {
      const units = entityList(cmd.units);
      if (!units) return null;
      return { t: 'stop', units };
    }
    case 'build': {
      const builders = entityList(cmd.builders);
      const id = defId(cmd.defId);
      if (!builders || !id || !isCell(cmd.cell)) return null;
      return {
        t: 'build',
        builders,
        defId: id,
        cell: cmd.cell,
        ...(queue ? { queue: true } : {}),
        ...(cmd.ignoreUnits === true ? { ignoreUnits: true } : {}),
      };
    }
    case 'assist': {
      const builders = entityList(cmd.builders);
      if (!builders || !isEntity(cmd.target)) return null;
      return { t: 'assist', builders, target: cmd.target, ...(queue ? { queue: true } : {}) };
    }
    case 'repair': {
      const builders = entityList(cmd.builders);
      if (!builders || !isEntity(cmd.target)) return null;
      return { t: 'repair', builders, target: cmd.target, ...(queue ? { queue: true } : {}) };
    }
    case 'load': {
      const transports = entityList(cmd.transports, MAX_TRANSPORT_LIST);
      const units = entityList(cmd.units, MAX_CARGO_LIST);
      if (!transports || !units) return null;
      return { t: 'load', transports, units, ...(queue ? { queue: true } : {}) };
    }
    case 'unload': {
      const transports = entityList(cmd.transports, MAX_TRANSPORT_LIST);
      if (!transports || !isCell(cmd.cell)) return null;
      return { t: 'unload', transports, cell: cmd.cell, ...(queue ? { queue: true } : {}) };
    }
    case 'selfDestruct': {
      const buildings = entityList(cmd.buildings, MAX_BUILDING_LIST);
      if (!buildings) return null;
      return { t: 'selfDestruct', buildings };
    }
    case 'toggleWork': {
      const units = cmd.units === undefined ? undefined : entityList(cmd.units) ?? undefined;
      const buildings =
        cmd.buildings === undefined
          ? undefined
          : entityList(cmd.buildings, MAX_BUILDING_LIST) ?? undefined;
      if (!units && !buildings) return null;
      return {
        t: 'toggleWork',
        ...(units ? { units } : {}),
        ...(buildings ? { buildings } : {}),
      };
    }
    case 'produce': {
      const buildings = entityList(cmd.buildings, MAX_BUILDING_LIST);
      const id = defId(cmd.defId);
      if (!buildings || !id) return null;
      const count =
        typeof cmd.count === 'number' && Number.isInteger(cmd.count)
          ? Math.max(1, Math.min(10, cmd.count))
          : 1;
      return { t: 'produce', buildings, defId: id, ...(count !== 1 ? { count } : {}) };
    }
    case 'cancelProduction': {
      if (
        !isEntity(cmd.building) ||
        !Number.isInteger(cmd.index) ||
        (cmd.index as number) < 0 ||
        (cmd.index as number) > 0xffffffff
      )
        return null;
      return {
        t: 'cancelProduction',
        building: cmd.building,
        index: cmd.index as number,
      };
    }
    case 'clearProduction': {
      const buildings = entityList(cmd.buildings, MAX_BUILDING_LIST);
      if (!buildings) return null;
      return { t: 'clearProduction', buildings };
    }
    case 'rally': {
      const buildings = entityList(cmd.buildings, MAX_BUILDING_LIST);
      if (!buildings || !isCell(cmd.cell)) return null;
      return { t: 'rally', buildings, cell: cmd.cell };
    }
    case 'setRepeat': {
      const buildings = entityList(cmd.buildings, MAX_BUILDING_LIST);
      if (!buildings) return null;
      return { t: 'setRepeat', buildings, enabled: cmd.enabled === true };
    }
    default:
      return null;
  }
}

/**
 * Sanitizes a batch, keeping at most `limit` valid commands (and never more
 * than MAX_COMMANDS_PER_TICK). The relay uses this to stop sanitizing commands
 * it would discard under its per-player frame cap.
 */
export function sanitizeCommands(
  raw: unknown,
  limit = MAX_COMMANDS_PER_TICK,
): Command[] {
  if (!Array.isArray(raw)) return [];
  const out: Command[] = [];
  const target = Math.min(Math.max(0, limit), MAX_COMMANDS_PER_TICK);
  for (let i = 0; i < raw.length && out.length < target; i++) {
    const cmd = sanitizeCommand(raw[i]);
    if (cmd) out.push(cmd);
  }
  return out;
}

export function isMode(value: unknown): value is MatchMode {
  return value === '1v1' || value === '2v2' || value === '4v4' || value === '12v12';
}

export function isDifficulty(value: unknown): value is Difficulty {
  return value === 'easy' || value === 'normal' || value === 'hard';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RawCommandFields {
  t?: unknown;
  queue?: unknown;
  units?: unknown;
  cell?: unknown;
  attackMove?: unknown;
  target?: unknown;
  builders?: unknown;
  defId?: unknown;
  ignoreUnits?: unknown;
  transports?: unknown;
  buildings?: unknown;
  count?: unknown;
  building?: unknown;
  index?: unknown;
  enabled?: unknown;
}

interface RawRoomSummary {
  id?: unknown;
  name?: unknown;
  mode?: unknown;
  difficulty?: unknown;
  humans?: unknown;
  status?: unknown;
}

interface RawRoomView extends RawRoomSummary {
  seed?: unknown;
  hostClientId?: unknown;
}

interface RawLobbyHuman {
  clientId?: unknown;
  name?: unknown;
  ready?: unknown;
}

interface RawPlayerSetup {
  name?: unknown;
  team?: unknown;
  isBot?: unknown;
  difficulty?: unknown;
}

interface RawNetworkStart {
  roomId?: unknown;
  roomName?: unknown;
  seed?: unknown;
  localPlayer?: unknown;
  inputDelay?: unknown;
  width?: unknown;
  height?: unknown;
  players?: unknown;
  humanPlayers?: unknown;
}

interface RawServerMsg {
  t?: unknown;
  clientId?: unknown;
  rooms?: unknown;
  room?: unknown;
  message?: unknown;
  start?: unknown;
  player?: unknown;
  name?: unknown;
  tick?: unknown;
  text?: unknown;
}

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  return value;
}

function intInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : null;
}

function sanitizeRoomSummary(raw: unknown): RoomSummary | null {
  if (!isRecord(raw)) return null;
  const room = raw as RawRoomSummary;
  const id = cleanString(room.id, 64);
  const name = cleanString(room.name, 80);
  const mode = room.mode;
  const difficulty = room.difficulty;
  const humans = intInRange(room.humans, 0, 24);
  const status = room.status;
  if (
    !id ||
    !name ||
    !isMode(mode) ||
    !isDifficulty(difficulty) ||
    humans === null ||
    (status !== 'lobby' && status !== 'playing')
  ) {
    return null;
  }
  return { id, name, mode, difficulty, humans, status };
}

function sanitizeRoomView(raw: unknown): RoomView | null {
  if (!isRecord(raw)) return null;
  const room = raw as RawRoomView;
  const id = cleanString(room.id, 64);
  const name = cleanString(room.name, 80);
  const seed = intInRange(room.seed, 0, 0xffffffff);
  const hostClientId = cleanString(room.hostClientId, 64);
  const mode = room.mode;
  const difficulty = room.difficulty;
  const status = room.status;
  if (
    !id ||
    !name ||
    seed === null ||
    !hostClientId ||
    !isMode(mode) ||
    !isDifficulty(difficulty) ||
    (status !== 'lobby' && status !== 'playing') ||
    !Array.isArray(room.humans) ||
    room.humans.length > MATCH_MODES[mode].maxHumans
  ) {
    return null;
  }
  const humans: LobbyHuman[] = [];
  const clientIds = new Set<string>();
  for (const entry of room.humans) {
    if (!isRecord(entry)) return null;
    const human = entry as RawLobbyHuman;
    const clientId = cleanString(human.clientId, 64);
    const humanName = cleanString(human.name, 64);
    if (!clientId || !humanName || typeof human.ready !== 'boolean') return null;
    if (clientIds.has(clientId)) return null;
    clientIds.add(clientId);
    humans.push({ clientId, name: humanName, ready: human.ready });
  }
  return { id, name, mode, difficulty, seed, hostClientId, status, humans };
}

function sanitizePlayerSetup(raw: unknown): PlayerSetup | null {
  if (!isRecord(raw)) return null;
  const setup = raw as RawPlayerSetup;
  const name = cleanString(setup.name, 64);
  const team = intInRange(setup.team, 0, 31);
  if (!name || team === null || typeof setup.isBot !== 'boolean') return null;
  if (setup.difficulty !== undefined && !isDifficulty(setup.difficulty)) return null;
  return {
    name,
    team,
    isBot: setup.isBot,
    ...(setup.difficulty !== undefined ? { difficulty: setup.difficulty } : {}),
  };
}

function sanitizeNetworkStart(raw: unknown): NetworkStart | null {
  if (!isRecord(raw)) return null;
  const start = raw as RawNetworkStart;
  const roomId = cleanString(start.roomId, 64);
  const roomName = cleanString(start.roomName, 80);
  const seed = intInRange(start.seed, 0, 0xffffffff);
  const localPlayer = intInRange(start.localPlayer, 0, 23);
  const inputDelay = intInRange(start.inputDelay, 2, 12);
  const width = intInRange(start.width, 32, 4096);
  const height = intInRange(start.height, 32, 4096);
  if (
    !roomId ||
    !roomName ||
    seed === null ||
    localPlayer === null ||
    inputDelay === null ||
    width === null ||
    height === null ||
    width * height > 0x20000 ||
    !Array.isArray(start.players) ||
    start.players.length < 2 ||
    start.players.length > 24 ||
    localPlayer >= start.players.length
  ) {
    return null;
  }
  const players: PlayerSetup[] = [];
  for (const entry of start.players) {
    const player = sanitizePlayerSetup(entry);
    if (!player) return null;
    players.push(player);
  }
  const dimensions = mapDimensions(players.length);
  if (width !== dimensions.width || height !== dimensions.height) return null;
  if (!Array.isArray(start.humanPlayers) || start.humanPlayers.length === 0 || start.humanPlayers.length > 24) {
    return null;
  }
  const humanPlayers: number[] = [];
  const seen = new Set<number>();
  for (const entry of start.humanPlayers) {
    const player = intInRange(entry, 0, players.length - 1);
    if (player === null || seen.has(player) || players[player]!.isBot) return null;
    seen.add(player);
    humanPlayers.push(player);
  }
  const expectedHumans = players.flatMap((player, index) => (player.isBot ? [] : [index]));
  if (
    humanPlayers.length !== expectedHumans.length ||
    humanPlayers.some((player, index) => player !== expectedHumans[index])
  ) {
    return null;
  }
  if (!humanPlayers.includes(localPlayer)) return null;
  return {
    roomId,
    roomName,
    seed,
    players,
    localPlayer,
    humanPlayers,
    inputDelay,
    width,
    height,
  };
}

/** Validate an untrusted relay payload before it reaches client state. */
export function sanitizeServerMsg(raw: unknown): ServerMsg | null {
  if (!isRecord(raw)) return null;
  const message = raw as RawServerMsg;
  if (typeof message.t !== 'string') return null;
  switch (message.t) {
    case 'welcome': {
      const clientId = cleanString(message.clientId, 64);
      if (!clientId || !Array.isArray(message.rooms) || message.rooms.length > 256) return null;
      const rooms: RoomSummary[] = [];
      for (const entry of message.rooms) {
        const room = sanitizeRoomSummary(entry);
        if (room) rooms.push(room);
      }
      return { t: 'welcome', clientId, rooms };
    }
    case 'rooms': {
      if (!Array.isArray(message.rooms) || message.rooms.length > 256) return null;
      const rooms: RoomSummary[] = [];
      for (const entry of message.rooms) {
        const room = sanitizeRoomSummary(entry);
        if (room) rooms.push(room);
      }
      return { t: 'rooms', rooms };
    }
    case 'room': {
      const room = sanitizeRoomView(message.room);
      return room ? { t: 'room', room } : null;
    }
    case 'left':
      return { t: 'left' };
    case 'error': {
      const text = cleanString(message.message, 512);
      return text === null ? null : { t: 'error', message: text };
    }
    case 'start': {
      const start = sanitizeNetworkStart(message.start);
      return start ? { t: 'start', start } : null;
    }
    case 'peerLeft': {
      const player = intInRange(message.player, 0, 23);
      const name = cleanString(message.name, 64);
      return player === null || name === null ? null : { t: 'peerLeft', player, name };
    }
    case 'desync': {
      const tick = intInRange(message.tick, 0, 10_000_000);
      return tick === null ? null : { t: 'desync', tick };
    }
    case 'chat': {
      const name = cleanString(message.name, 64);
      const text = cleanString(message.text, MAX_CHAT_LENGTH);
      return name === null || text === null ? null : { t: 'chat', name, text };
    }
    default:
      return null;
  }
}
