import {
  AXIAL_DIRS,
  axialDistance,
  axialRing,
  axialToOffsetCol,
  offsetDistance,
  offsetToAxialQ,
  hexCenterXZ,
  lerp,
  SQRT3,
} from '../core/hex';
import { MinHeap } from '../core/heap';
import { Rng, hash2 } from '../core/rng';
import { FOOTPRINTS, type FootprintKind } from './footprints';
import { mapDimensions } from './matchMeta';

/** Center-to-corner. Survives as a 2.77m flat-to-flat hex. */
export const HEX_SIZE = 1.6;
/** Water structures need land within four cells. */
const SHORE_ACCESS_RANGE = 4;
/** Vertical distance between terrain steps. */
export const LEVEL_Y = [-1.5, 0.15, 1.6, 3.0, 4.4];
/** Sea surface height. */
export const WATER_Y = 0.55;

export enum TerrainType {
  DeepWater = 0,
  ShallowWater = 1,
  Sand = 2,
  Grass = 3,
  Highland = 4,
  Rock = 5,
  Road = 6,
  Bridge = 7,
}

interface Decoration {
  cell: number;
  kind: 0 | 1 | 2; // conifer, broadleaf, rock
  scale: number;
  yaw: number;
}

export interface PlacementResult {
  ok: boolean;
  reason: string;
  cells: number[];
  /** Completed structure that will be replaced by this placement. */
  replace?: number;
}

export enum DomainId {
  Ground = 0,
  Air = 1,
  Water = 2,
}

function valueNoise(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function smoothNoise(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const a = valueNoise(ix, iy, seed);
  const b = valueNoise(ix + 1, iy, seed);
  const c = valueNoise(ix, iy + 1, seed);
  const d = valueNoise(ix + 1, iy + 1, seed);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

function fbm(x: number, y: number, seed: number, octaves = 4): number {
  let value = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    value += smoothNoise(x * freq, y * freq, seed + i * 131) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return value / norm;
}

/** 180-degree symmetric fbm: f(p) == f(-p) around the map center. */
function symFbm(dx: number, dz: number, seed: number, freq: number): number {
  return 0.5 * (fbm(dx * freq, dz * freq, seed) + fbm(-dx * freq, -dz * freq, seed));
}

const MAX_MAP_CELLS = 0x20000;
const MIN_MAP_DIMENSION = 32;
const MAX_MAP_DIMENSION = 4096;

/**
 * Offset-space deltas for every footprint, indexed by anchor row parity.
 * Precomputing them removes two temporary objects per footprint cell from
 * placement validation, which the AI calls thousands of times per think.
 */
const FOOTPRINT_DELTAS = (() => {
  const tables = {} as Record<FootprintKind, readonly [Int16Array, Int16Array]>;
  for (const kind of Object.keys(FOOTPRINTS) as FootprintKind[]) {
    const offsets = FOOTPRINTS[kind];
    const build = (parity: number): Int16Array => {
      const out = new Int16Array(offsets.length * 2);
      for (let i = 0; i < offsets.length; i++) {
        const f = offsets[i]!;
        out[i * 2] = f.q + ((parity + f.r - ((parity + f.r) & 1)) >> 1);
        out[i * 2 + 1] = f.r;
      }
      return out;
    };
    tables[kind] = [build(0), build(1)];
  }
  return tables;
})();

interface RoadScratch {
  g: Float32Array;
  seen: Uint32Array;
  came: Int32Array;
  closed: Uint32Array;
  stamp: number;
  heap: MinHeap;
}

/** Plain state needed to restore a generated map without rerunning generation. */
export interface BattleMapSnapshot {
  width: number;
  height: number;
  size: number;
  originX: number;
  originZ: number;
  seed: number;
  playerCount: number;
  level: Uint8Array;
  terrain: Uint8Array;
  mass: Uint8Array;
  groundBlocked: Uint8Array;
  waterBlocked: Uint8Array;
  cellX: Float32Array;
  cellZ: Float32Array;
  groundComponent: Int32Array;
  waterComponent: Int32Array;
  blockedVersion: number;
  neighborCells: Int32Array;
  neighborCount: Uint8Array;
  groundStepMask: Uint8Array;
  waterStepMask: Uint8Array;
  shoreAccess: Uint8Array;
  groundCostTable: Float64Array;
  waterCostTable: Float64Array;
  cellRow: Uint16Array;
  cellCol: Uint16Array;
  cellQ: Int16Array;
  rowQBase: Int16Array;
  massSpots: number[];
  bridgeCells: number[];
  roadCells: number[];
  decorations: Decoration[];
  startSlots: number[];
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
}

export class BattleMap {
  readonly width: number;
  readonly height: number;
  readonly size = HEX_SIZE;
  readonly originX: number;
  readonly originZ: number;

  readonly level: Uint8Array;
  readonly terrain: Uint8Array;
  readonly mass: Uint8Array;
  readonly groundBlocked: Uint8Array;
  readonly waterBlocked: Uint8Array;
  readonly cellX: Float32Array;
  readonly cellZ: Float32Array;
  readonly groundComponent: Int32Array;
  readonly waterComponent: Int32Array;
  /** Incremented whenever any dynamic ground/water block changes. */
  blockedVersion = 0;
  readonly neighborCells: Int32Array;
  readonly neighborCount: Uint8Array;
  readonly groundStepMask: Uint8Array;
  readonly waterStepMask: Uint8Array;
  /** 1 when a cell has ground access within SHORE_ACCESS_RANGE. */
  readonly shoreAccess: Uint8Array;
  readonly groundCostTable: Float64Array;
  readonly waterCostTable: Float64Array;
  readonly cellRow: Uint16Array;
  readonly cellCol: Uint16Array;
  readonly cellQ: Int16Array;

  readonly massSpots: number[] = [];
  readonly bridgeCells: number[] = [];
  readonly roadCells: number[] = [];
  readonly decorations: Decoration[] = [];
  readonly startSlots: number[] = [];
  readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number };

  readonly seed: number;
  readonly playerCount: number;
  private readonly rangeTemplates: Array<Int16Array | undefined> = [];
  private readonly ringTemplates: Array<Int16Array | undefined> = [];
  private readonly rowQBase: Int16Array;

  private constructor(width: number, height: number, seed: number, playerCount: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error('map dimensions must be positive integers');
    }
    if (
      width < MIN_MAP_DIMENSION ||
      height < MIN_MAP_DIMENSION ||
      width > MAX_MAP_DIMENSION ||
      height > MAX_MAP_DIMENSION
    ) {
      throw new Error(
        `map dimensions must be between ${MIN_MAP_DIMENSION} and ${MAX_MAP_DIMENSION}`,
      );
    }
    if (width * height > MAX_MAP_CELLS) {
      throw new Error(`map dimensions exceed ${MAX_MAP_CELLS} cells`);
    }
    this.width = width;
    this.height = height;
    this.seed = seed;
    this.playerCount = playerCount;
    this.bounds = {
      minX: -width * SQRT3 * this.size * 0.5,
      maxX: width * SQRT3 * this.size * 0.5,
      minZ: -height * 1.5 * this.size * 0.5,
      maxZ: height * 1.5 * this.size * 0.5,
    };
    const n = width * height;
    this.level = new Uint8Array(n);
    this.terrain = new Uint8Array(n);
    this.mass = new Uint8Array(n);
    this.groundBlocked = new Uint8Array(n);
    this.waterBlocked = new Uint8Array(n);
    this.cellX = new Float32Array(n);
    this.cellZ = new Float32Array(n);
    this.groundComponent = new Int32Array(n);
    this.waterComponent = new Int32Array(n);
    this.neighborCells = new Int32Array(n * 6).fill(-1);
    this.neighborCount = new Uint8Array(n);
    this.groundStepMask = new Uint8Array(n);
    this.waterStepMask = new Uint8Array(n);
    this.shoreAccess = new Uint8Array(n);
    this.groundCostTable = new Float64Array(n);
    this.waterCostTable = new Float64Array(n);
    this.cellRow = new Uint16Array(n);
    this.cellCol = new Uint16Array(n);
    this.cellQ = new Int16Array(n);
    this.rowQBase = new Int16Array(height);
    for (let row = 0; row < height; row++) {
      this.rowQBase[row] = (row - (row & 1)) >> 1;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const i = row * width + col;
        const p = hexCenterXZ(col, row, this.size);
        this.cellX[i] = p.x;
        this.cellZ[i] = p.z;
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
    }
    this.originX = -(minX + maxX) / 2;
    this.originZ = -(minZ + maxZ) / 2;
    for (let i = 0; i < n; i++) {
      this.cellX[i]! += this.originX;
      this.cellZ[i]! += this.originZ;
    }
  }

  /**
   * Snapshot every generated field. Arrays are copied by default so the
   * result is independent of later map mutation; the preview worker opts out
   * because postMessage will clone the snapshot immediately.
   */
  snapshot(copyArrays = true): BattleMapSnapshot {
    const array = <T extends { slice(): T }>(value: T): T =>
      copyArrays ? value.slice() : value;
    return {
      width: this.width,
      height: this.height,
      size: this.size,
      originX: this.originX,
      originZ: this.originZ,
      seed: this.seed,
      playerCount: this.playerCount,
      level: array(this.level),
      terrain: array(this.terrain),
      mass: array(this.mass),
      groundBlocked: array(this.groundBlocked),
      waterBlocked: array(this.waterBlocked),
      cellX: array(this.cellX),
      cellZ: array(this.cellZ),
      groundComponent: array(this.groundComponent),
      waterComponent: array(this.waterComponent),
      blockedVersion: this.blockedVersion,
      neighborCells: array(this.neighborCells),
      neighborCount: array(this.neighborCount),
      groundStepMask: array(this.groundStepMask),
      waterStepMask: array(this.waterStepMask),
      shoreAccess: array(this.shoreAccess),
      groundCostTable: array(this.groundCostTable),
      waterCostTable: array(this.waterCostTable),
      cellRow: array(this.cellRow),
      cellCol: array(this.cellCol),
      cellQ: array(this.cellQ),
      rowQBase: array(this.rowQBase),
      massSpots: [...this.massSpots],
      bridgeCells: [...this.bridgeCells],
      roadCells: [...this.roadCells],
      decorations: this.decorations.map((decoration) => ({ ...decoration })),
      startSlots: [...this.startSlots],
      bounds: { ...this.bounds },
    };
  }

  /** Restore a map produced by `snapshot`; lazy ring/range tables rebuild on use. */
  static fromSnapshot(snapshot: BattleMapSnapshot): BattleMap {
    if (!snapshot || typeof snapshot !== 'object') throw new Error('invalid map snapshot');
    const { width, height } = snapshot;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < MIN_MAP_DIMENSION ||
      height < MIN_MAP_DIMENSION ||
      width > MAX_MAP_DIMENSION ||
      height > MAX_MAP_DIMENSION ||
      width * height > MAX_MAP_CELLS
    ) {
      throw new Error('invalid map snapshot dimensions');
    }
    if (
      !Number.isFinite(snapshot.size) ||
      snapshot.size <= 0 ||
      !Number.isFinite(snapshot.originX) ||
      !Number.isFinite(snapshot.originZ) ||
      !Number.isSafeInteger(snapshot.seed) ||
      !Number.isInteger(snapshot.playerCount) ||
      snapshot.playerCount < 2 ||
      snapshot.playerCount > 24 ||
      !Number.isInteger(snapshot.blockedVersion)
    ) {
      throw new Error('invalid map snapshot metadata');
    }
    const cells = width * height;
    const typed = (value: unknown, ctor: Function, length: number): boolean =>
      value instanceof ctor &&
      typeof (value as unknown as { length?: unknown }).length === 'number' &&
      (value as unknown as { length: number }).length === length;
    if (
      !typed(snapshot.level, Uint8Array, cells) ||
      !typed(snapshot.terrain, Uint8Array, cells) ||
      !typed(snapshot.mass, Uint8Array, cells) ||
      !typed(snapshot.groundBlocked, Uint8Array, cells) ||
      !typed(snapshot.waterBlocked, Uint8Array, cells) ||
      !typed(snapshot.cellX, Float32Array, cells) ||
      !typed(snapshot.cellZ, Float32Array, cells) ||
      !typed(snapshot.groundComponent, Int32Array, cells) ||
      !typed(snapshot.waterComponent, Int32Array, cells) ||
      !typed(snapshot.neighborCells, Int32Array, cells * 6) ||
      !typed(snapshot.neighborCount, Uint8Array, cells) ||
      !typed(snapshot.groundStepMask, Uint8Array, cells) ||
      !typed(snapshot.waterStepMask, Uint8Array, cells) ||
      !typed(snapshot.shoreAccess, Uint8Array, cells) ||
      !typed(snapshot.groundCostTable, Float64Array, cells) ||
      !typed(snapshot.waterCostTable, Float64Array, cells) ||
      !typed(snapshot.cellRow, Uint16Array, cells) ||
      !typed(snapshot.cellCol, Uint16Array, cells) ||
      !typed(snapshot.cellQ, Int16Array, cells) ||
      !typed(snapshot.rowQBase, Int16Array, height)
    ) {
      throw new Error('invalid map snapshot arrays');
    }
    for (let row = 0; row < height; row++) {
      if (snapshot.rowQBase[row] !== (row - (row & 1)) >> 1) {
        throw new Error('invalid map snapshot coordinates');
      }
    }
    const expectedNeighbors = (cell: number): number[] => {
      const row = (cell / width) | 0;
      const col = cell - row * width;
      const odd = row & 1;
      const neighbors: number[] = [];
      if (col + 1 < width) neighbors.push(cell + 1);
      if (odd) {
        if (row > 0 && col + 1 < width) neighbors.push(cell - width + 1);
        if (row > 0) neighbors.push(cell - width);
      } else {
        if (row > 0) neighbors.push(cell - width);
        if (row > 0 && col > 0) neighbors.push(cell - width - 1);
      }
      if (col > 0) neighbors.push(cell - 1);
      if (odd) {
        if (row + 1 < height) neighbors.push(cell + width);
        if (row + 1 < height && col + 1 < width) neighbors.push(cell + width + 1);
      } else {
        if (row + 1 < height && col > 0) neighbors.push(cell + width - 1);
        if (row + 1 < height) neighbors.push(cell + width);
      }
      return neighbors;
    };
    for (let cell = 0; cell < cells; cell++) {
      const row = (cell / width) | 0;
      const col = cell - row * width;
      if (
        snapshot.cellRow[cell] !== row ||
        snapshot.cellCol[cell] !== col ||
        snapshot.cellQ[cell] !== col - snapshot.rowQBase[row]!
      ) {
        throw new Error('invalid map snapshot coordinates');
      }
      const count = snapshot.neighborCount[cell]!;
      const expected = expectedNeighbors(cell);
      if (count !== expected.length) throw new Error('invalid map snapshot neighbors');
      const base = cell * 6;
      for (let i = 0; i < count; i++) {
        if (snapshot.neighborCells[base + i] !== expected[i]) {
          throw new Error('invalid map snapshot neighbors');
        }
      }
      const validBits = (1 << count) - 1;
      if (
        (snapshot.groundStepMask[cell]! & ~validBits) !== 0 ||
        (snapshot.waterStepMask[cell]! & ~validBits) !== 0
      ) {
        throw new Error('invalid map snapshot step masks');
      }
      if (snapshot.shoreAccess[cell]! > 1) {
        throw new Error('invalid map snapshot shore access');
      }
      const terrain = snapshot.terrain[cell]!;
      const level = snapshot.level[cell]!;
      if (
        !Number.isInteger(level) ||
        level < 0 ||
        level > 4 ||
        terrain > TerrainType.Bridge ||
        (terrain === TerrainType.DeepWater && level !== 0) ||
        (terrain === TerrainType.ShallowWater && level !== 1) ||
        (terrain !== TerrainType.DeepWater &&
          terrain !== TerrainType.ShallowWater &&
          level < 2)
      ) {
        throw new Error('invalid map snapshot terrain');
      }
    }
    const inRange = (values: number[], length = cells): boolean =>
      Array.isArray(values) &&
      values.every((value) => Number.isInteger(value) && value >= 0 && value < length);
    const validDecoration = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const decoration = value as Partial<{ cell: unknown; kind: unknown; scale: unknown; yaw: unknown }>;
      return (
        Number.isInteger(decoration.cell) &&
        (decoration.cell as number) >= 0 &&
        (decoration.cell as number) < cells &&
        (decoration.kind === 0 || decoration.kind === 1 || decoration.kind === 2) &&
        typeof decoration.scale === 'number' &&
        Number.isFinite(decoration.scale) &&
        decoration.scale > 0 &&
        typeof decoration.yaw === 'number' &&
        Number.isFinite(decoration.yaw)
      );
    };
    if (
      !inRange(snapshot.startSlots) ||
      snapshot.startSlots.length !== Math.ceil(snapshot.playerCount / 2) * 2 ||
      new Set(snapshot.startSlots).size !== snapshot.startSlots.length ||
      !inRange(snapshot.massSpots) ||
      !inRange(snapshot.bridgeCells) ||
      !inRange(snapshot.roadCells) ||
      !Array.isArray(snapshot.decorations) ||
      !snapshot.decorations.every(validDecoration) ||
      !snapshot.bounds ||
      !Number.isFinite(snapshot.bounds.minX) ||
      !Number.isFinite(snapshot.bounds.maxX) ||
      !Number.isFinite(snapshot.bounds.minZ) ||
      !Number.isFinite(snapshot.bounds.maxZ) ||
      snapshot.bounds.minX > snapshot.bounds.maxX ||
      snapshot.bounds.minZ > snapshot.bounds.maxZ
    ) {
      throw new Error('invalid map snapshot contents');
    }
    for (let i = 0; i < snapshot.startSlots.length; i += 2) {
      const south = snapshot.startSlots[i]!;
      const north = snapshot.startSlots[i + 1]!;
      const row = (south / width) | 0;
      const col = south - row * width;
      if (north !== (height - 1 - row) * width + (width - 1 - col)) {
        throw new Error('invalid map snapshot contents');
      }
      for (const start of [south, north]) {
        const terrain = snapshot.terrain[start]!;
        if (
          terrain === TerrainType.DeepWater ||
          terrain === TerrainType.ShallowWater ||
          terrain === TerrainType.Bridge ||
          snapshot.level[start]! < 2
        ) {
          throw new Error('invalid map snapshot contents');
        }
      }
    }
    const map = Object.create(BattleMap.prototype) as BattleMap;
    Object.assign(map, {
      width: snapshot.width,
      height: snapshot.height,
      size: snapshot.size,
      originX: snapshot.originX,
      originZ: snapshot.originZ,
      seed: snapshot.seed,
      playerCount: snapshot.playerCount,
      level: snapshot.level,
      terrain: snapshot.terrain,
      mass: snapshot.mass,
      groundBlocked: snapshot.groundBlocked,
      waterBlocked: snapshot.waterBlocked,
      cellX: snapshot.cellX,
      cellZ: snapshot.cellZ,
      groundComponent: snapshot.groundComponent,
      waterComponent: snapshot.waterComponent,
      blockedVersion: snapshot.blockedVersion,
      neighborCells: snapshot.neighborCells,
      neighborCount: snapshot.neighborCount,
      groundStepMask: snapshot.groundStepMask,
      waterStepMask: snapshot.waterStepMask,
      shoreAccess: snapshot.shoreAccess,
      groundCostTable: snapshot.groundCostTable,
      waterCostTable: snapshot.waterCostTable,
      cellRow: snapshot.cellRow,
      cellCol: snapshot.cellCol,
      cellQ: snapshot.cellQ,
      rowQBase: snapshot.rowQBase,
      massSpots: snapshot.massSpots,
      bridgeCells: snapshot.bridgeCells,
      roadCells: snapshot.roadCells,
      decorations: snapshot.decorations,
      startSlots: snapshot.startSlots,
      bounds: snapshot.bounds,
      rangeTemplates: [],
      ringTemplates: [],
    });
    return map;
  }

  static generate(
    seed: number,
    playerCount: number,
    width?: number,
    height?: number,
  ): BattleMap {
    if (!Number.isSafeInteger(seed)) throw new Error('map seed must be a safe integer');
    if (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > 24) {
      throw new Error('map player count must be an integer between 2 and 24');
    }
    const count = playerCount;
    const dims = mapDimensions(count);
    const map = new BattleMap(width ?? dims.width, height ?? dims.height, seed, count);
    map.generateTerrain();
    map.carveBridges();
    map.placeStarts(count);
    map.buildTopology();
    const startNear = map.buildStartNearMask();
    map.placeMassSpots(startNear);
    map.buildComponents();
    if (map.massSpots.length < count) {
      throw new Error('map dimensions are too small for the requested player count');
    }
    const massComponents = new Set(
      map.massSpots.map((spot) => map.groundComponent[spot]!),
    );
    for (let i = 0; i < map.startSlots.length; i += 2) {
      const a = map.startSlots[i]!;
      const b = map.startSlots[i + 1]!;
      const component = map.groundComponent[a]!;
      if (component !== map.groundComponent[b] || !massComponents.has(component)) {
        throw new Error('map dimensions are too small for connected starts');
      }
    }
    map.buildRoads();
    map.buildCostTables();
    map.placeDecorations(startNear);
    map.buildShoreAccess();
    return map;
  }

  private buildShoreAccess(): void {
    const n = this.cellCount;
    const queue = new Uint32Array(n);
    let head = 0;
    let tail = 0;
    for (let cell = 0; cell < n; cell++) {
      if (!this.isGroundPassableStatic(cell)) continue;
      this.shoreAccess[cell] = SHORE_ACCESS_RANGE + 1;
      queue[tail++] = cell;
    }
    while (head < tail) {
      const cell = queue[head++]!;
      const remaining = this.shoreAccess[cell];
      if (remaining! <= 1) continue;
      const count = this.neighborCount[cell];
      const base = cell * 6;
      for (let i = 0; i < count!; i++) {
        const next = this.neighborCells[base + i];
        if (this.shoreAccess[next!] !== 0) continue;
        this.shoreAccess[next!] = remaining! - 1;
        queue[tail++] = next!;
      }
    }
    for (let cell = 0; cell < n; cell++) {
      if (this.shoreAccess[cell] !== 0) this.shoreAccess[cell] = 1;
    }
  }

  /** Immutable per-cell topology and static step masks. */
  private buildTopology(): void {
    const n = this.cellCount;
    const W = this.width;
    const neighbors: number[] = new Array(8);
    for (let cell = 0; cell < n; cell++) {
      const row = (cell / W) | 0;
      const col = cell - row * W;
      this.cellRow[cell] = row;
      this.cellCol[cell] = col;
      this.cellQ[cell] = col - this.rowQBase[row]!;
      const count = this.neighborsOf(cell, neighbors);
      this.neighborCount[cell] = count;
      const base = cell * 6;
      let groundMask = 0;
      let waterMask = 0;
      for (let i = 0; i < count; i++) {
        const next = neighbors[i]!;
        this.neighborCells[base + i] = next;
        if (this.isGroundPassableStatic(next) && Math.abs(this.level[next]! - this.level[cell]!) <= 1) {
          groundMask |= 1 << i;
        }
        if (this.isWaterPassableStatic(next)) waterMask |= 1 << i;
      }
      this.groundStepMask[cell] = groundMask;
      this.waterStepMask[cell] = waterMask;
    }
  }

  /** Costs change when roads are carved, so they are filled after road building. */
  private buildCostTables(): void {
    for (let cell = 0; cell < this.cellCount; cell++) {
      this.groundCostTable[cell] = this.groundCost(cell);
      this.waterCostTable[cell] = this.waterCost(cell);
    }
  }

  /**
   * Conservative static reachability components. Buildings are excluded because
   * they can only remove edges: a mismatch proves unreachability, while a match
   * still falls through to exact A*. Repeated unreachable searches are handled
   * by the path-failure cache in Game.
   */
  private buildComponents(): void {
    const n = this.cellCount;
    const queue = new Int32Array(n);
    const build = (out: Int32Array, domain: 'ground' | 'water'): void => {
      out.fill(-1);
      let component = 0;
      for (let start = 0; start < n; start++) {
        if (out[start]! >= 0) continue;
        const passable =
          domain === 'ground' ? this.isGroundPassableStatic(start) : this.isWaterPassableStatic(start);
        if (!passable) continue;
        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        out[start] = component;
        while (head < tail) {
          const cell = queue[head++]!;
          const count = this.neighborCount[cell]!;
          const base = cell * 6;
          for (let i = 0; i < count; i++) {
            const next = this.neighborCells[base + i]!;
            if (out[next]! >= 0) continue;
            if (domain === 'ground') {
              if (!this.isGroundPassableStatic(next)) continue;
              if (Math.abs(this.level[next]! - this.level[cell]!) > 1) continue;
            } else if (!this.isWaterPassableStatic(next)) {
              continue;
            }
            out[next] = component;
            queue[tail++] = next;
          }
        }
        component++;
      }
    };
    build(this.groundComponent, 'ground');
    build(this.waterComponent, 'water');
  }

  get cellCount(): number {
    return this.width * this.height;
  }

  index(col: number, row: number): number {
    return row * this.width + col;
  }

  colOf(cell: number): number {
    return cell % this.width;
  }

  rowOf(cell: number): number {
    return (cell / this.width) | 0;
  }

  inBounds(col: number, row: number): boolean {
    return (
      Number.isInteger(col) &&
      Number.isInteger(row) &&
      col >= 0 &&
      row >= 0 &&
      col < this.width &&
      row < this.height
    );
  }

  isWater(cell: number): boolean {
    const t = this.terrain[cell];
    return t === TerrainType.DeepWater || t === TerrainType.ShallowWater;
  }

  componentOf(domain: DomainId, cell: number): number {
    if (cell < 0 || cell >= this.cellCount) return -1;
    if (domain === DomainId.Air) return 0;
    if (domain === DomainId.Ground) return this.groundComponent[cell]!;
    if (domain === DomainId.Water) return this.waterComponent[cell]!;
    return -1;
  }

  isBridge(cell: number): boolean {
    return this.terrain[cell] === TerrainType.Bridge;
  }

  isLand(cell: number): boolean {
    return !this.isWater(cell);
  }

  isGroundPassable(cell: number): boolean {
    return (
      this.level[cell]! >= 2 &&
      !this.isWater(cell) &&
      this.groundBlocked[cell] === 0
    );
  }

  isGroundPassableStatic(cell: number): boolean {
    return this.level[cell]! >= 2 && !this.isWater(cell);
  }

  isWaterPassable(cell: number): boolean {
    return this.isWater(cell) && this.waterBlocked[cell] === 0;
  }

  isWaterPassableStatic(cell: number): boolean {
    return this.isWater(cell);
  }

  /** Ground transition including slope limit. */
  groundStepAllowed(from: number, to: number): boolean {
    if (!this.isGroundPassable(to)) return false;
    if (Math.abs(this.level[to]! - this.level[from]!) > 1) return false;
    return true;
  }

  waterStepAllowed(from: number, to: number): boolean {
    return this.isWaterPassable(to) && this.isWaterPassable(from);
  }

  cellY(cell: number): number {
    return LEVEL_Y[this.level[cell]!] ?? 0;
  }

  /** Y coordinate to stand on for a domain. */
  standY(cell: number, domain: DomainId): number {
    if (domain === DomainId.Water) return WATER_Y;
    if (domain === DomainId.Air) return 0;
    return this.cellY(cell);
  }

  centerX(cell: number): number {
    return this.cellX[cell]!;
  }

  centerZ(cell: number): number {
    return this.cellZ[cell]!;
  }

  worldToCell(x: number, z: number): number {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return -1;
    const lx = x - this.originX;
    const lz = z - this.originZ;
    const rf = (2 / 3) * (lz / this.size);
    const qf = lx / (this.size * SQRT3) - rf / 2;
    const sf = -qf - rf;
    let q = Math.round(qf);
    let r = Math.round(rf);
    const s = Math.round(sf);
    const dq = Math.abs(q - qf);
    const dr = Math.abs(r - rf);
    const ds = Math.abs(s - sf);
    if (dq > dr && dq > ds) q = -r - s;
    else if (dr > ds) r = -q - s;
    const col = q + ((r - (r & 1)) >> 1);
    if (col < 0 || col >= this.width || r < 0 || r >= this.height) return -1;
    return r * this.width + col;
  }

  neighborsOf(cell: number, out: number[]): number {
    const col = this.cellCol[cell];
    const row = this.cellRow[cell];
    const odd = row! & 1;
    let n = 0;
    // E, NE, NW, W, SW, SE
    if (col! + 1 < this.width) out[n++] = cell + 1;
    if (odd) {
      if (row! > 0 && col! + 1 < this.width) out[n++] = cell - this.width + 1;
      if (row! > 0) out[n++] = cell - this.width;
    } else {
      if (row! > 0) out[n++] = cell - this.width;
      if (row! > 0 && col! > 0) out[n++] = cell - this.width - 1;
    }
    if (col! > 0) out[n++] = cell - 1;
    if (odd) {
      if (row! + 1 < this.height) out[n++] = cell + this.width;
      if (row! + 1 < this.height && col! + 1 < this.width) out[n++] = cell + this.width + 1;
    } else {
      if (row! + 1 < this.height && col! > 0) out[n++] = cell + this.width - 1;
      if (row! + 1 < this.height) out[n++] = cell + this.width;
    }
    return n;
  }

  groundCost(cell: number): number {
    switch (this.terrain[cell]) {
      case TerrainType.Road:
        return 0.72;
      case TerrainType.Bridge:
        return 0.7;
      case TerrainType.Highland:
        return 1.4;
      case TerrainType.Rock:
        return 1.9;
      case TerrainType.Sand:
        return 1.05;
      case undefined:
        return 1;
      default:
        return 1;
    }
  }

  waterCost(cell: number): number {
    return this.terrain[cell] === TerrainType.ShallowWater ? 1.15 : 1;
  }

  /** Iterate cells within `radius` hexes of a cell (inclusive). */
  forEachInRange(cell: number, radius: number, fn: (other: number, dist: number) => void): void {
    const W = this.width;
    const H = this.height;
    const row = (cell / W) | 0;
    const col = cell - row * W;
    const q0 = col - ((row - (row & 1)) >> 1);
    for (let dq = -radius; dq <= radius; dq++) {
      const rMin = Math.max(-radius, -dq - radius);
      const rMax = Math.min(radius, -dq + radius);
      for (let dr = rMin; dr <= rMax; dr++) {
        const targetRow = row + dr;
        if (targetRow < 0 || targetRow >= H) continue;
        const targetCol = q0 + dq + ((targetRow - (targetRow & 1)) >> 1);
        if (targetCol < 0 || targetCol >= W) continue;
        const dist = (Math.abs(dq) + Math.abs(dr) + Math.abs(-dq - dr)) >> 1;
        fn(targetRow * W + targetCol, dist);
      }
    }
  }

  private rangeTemplate(radius: number): Int16Array {
    const cached = this.rangeTemplates[radius];
    if (cached) return cached;
    const rows = radius * 2 + 1;
    const template = new Int16Array(rows * 3);
    let write = 0;
    for (let dr = -radius; dr <= radius; dr++) {
      template[write++] = dr;
      template[write++] = Math.max(-radius, -dr - radius);
      template[write++] = Math.min(radius, -dr + radius);
    }
    this.rangeTemplates[radius] = template;
    return template;
  }

  /**
   * Fast disk iteration for callers that do not need the hex distance. The
   * per-radius axial slice template is cached once and shared with visibility.
   */
  forEachInRangeCells(cell: number, radius: number, fn: (other: number) => void): void {
    const W = this.width;
    const H = this.height;
    const row0 = this.cellRow[cell];
    const q0 = this.cellQ[cell];
    const template = this.rangeTemplate(radius);
    for (let i = 0; i < template.length; i += 3) {
      const row = row0! + template[i]!;
      if (row < 0 || row >= H) continue;
      const colBase = q0! + this.rowQBase[row]!;
      const start = Math.max(0, colBase + template[i + 1]!);
      const end = Math.min(W - 1, colBase + template[i + 2]!);
      let index = row * W + start;
      for (let col = start; col <= end; col++, index++) fn(index);
    }
  }

  /**
   * Add one range to a row-span difference field. A disk costs O(radius)
   * writes instead of O(radius²); resolve with `resolveRangeDiff` or
   * `resolveRangeMask` before reading coverage.
   */
  addRangeSpans(
    cell: number,
    radius: number,
    diff: Int32Array,
    delta = 1,
    dirtyRows?: Uint8Array,
    rowMax?: Int32Array,
    dirtyRowList?: number[],
    rowMin?: Int32Array,
  ): void {
    const W = this.width;
    const H = this.height;
    const row0 = this.cellRow[cell];
    const q0 = this.cellQ[cell];
    const template = this.rangeTemplate(radius);
    for (let i = 0; i < template.length; i += 3) {
      const row = row0! + template[i]!;
      if (row < 0 || row >= H) continue;
      if (dirtyRows && dirtyRows[row] === 0) {
        dirtyRows[row] = 1;
        dirtyRowList?.push(row);
      }
      const colBase = q0! + this.rowQBase[row]!;
      const start = Math.max(0, colBase + template[i + 1]!);
      const end = Math.min(W - 1, colBase + template[i + 2]!);
      if (start > end) continue;
      if (rowMax && end > rowMax[row]!) rowMax[row] = end;
      if (rowMin && start < rowMin[row]!) rowMin[row] = start;
      const index = row * W + start;
      diff[index]! += delta;
      if (end + 1 < W) diff[index + (end - start) + 1]! -= delta;
    }
  }

  /**
   * Resolve a row-span difference field into sticky explored + current visible
   * masks. Returns true when either mask changed.
   */
  resolveRangeDiff(
    diff: Int32Array,
    visible: Uint8Array,
    explored: Uint8Array,
    dirtyRows?: Uint8Array,
    rowMax?: Int32Array,
    visibleMax?: Int32Array,
    dirtyRowList?: number[],
    rowMin?: Int32Array,
    visibleMin?: Int32Array,
  ): boolean {
    const W = this.width;
    const H = this.height;
    let changed = false;
    if (dirtyRows) {
      const listLength = dirtyRowList ? dirtyRowList.length : H;
      for (let rowIndex = 0; rowIndex < listLength; rowIndex++) {
        const row = dirtyRowList ? dirtyRowList[rowIndex]! : rowIndex;
        if (dirtyRows[row] === 0) continue;
        dirtyRows[row] = 0;
        const limit = rowMax ? rowMax[row]! : W - 1;
        const scanStart = rowMin ? Math.max(0, rowMin[row]!) : 0;
        const previousMin = visibleMin ? visibleMin[row]! : 0;
        const previousMax = visibleMax ? Math.min(W - 1, visibleMax[row]!) : W - 1;
        if (rowMin && visibleMin && previousMin < scanStart && previousMin <= previousMax) {
          const leftEnd = Math.min(scanStart - 1, previousMax);
          let index = row * W + previousMin;
          for (let col = previousMin; col <= leftEnd; col++, index++) {
            if (visible[index] !== 0) {
              visible[index] = 0;
              changed = true;
            }
          }
        }
        let active = 0;
        let firstActive = -1;
        let lastActive = -1;
        let index = row * W + scanStart;
        for (let col = scanStart; col <= limit; col++, index++) {
          active += diff[index]!;
          if (active > 0) {
            if (visible[index] === 0) {
              visible[index] = 1;
              changed = true;
            }
            if (firstActive < 0) firstActive = col;
            lastActive = col;
            if (explored[index] === 0) {
              explored[index] = 1;
              changed = true;
            }
          } else if (visible[index] !== 0) {
            visible[index] = 0;
            changed = true;
          }
        }
        // Only cells that were visible before can need clearing beyond the
        // newly resolved prefix; the fog rows are a sparse subset of the map.
        const clearTo = visibleMax ? Math.min(W - 1, visibleMax[row]!) : W - 1;
        if (limit < clearTo) {
          index = row * W + limit + 1;
          for (let col = limit + 1; col <= clearTo; col++, index++) {
            if (visible[index] !== 0) {
              visible[index] = 0;
              changed = true;
            }
          }
        }
        if (rowMax) rowMax[row!] = lastActive;
        if (rowMin) rowMin[row!] = firstActive >= 0 ? firstActive : W;
        if (visibleMax) visibleMax[row!] = lastActive;
        if (visibleMin) visibleMin[row!] = firstActive >= 0 ? firstActive : W;
      }
      if (dirtyRowList) dirtyRowList.length = 0;
      return changed;
    }
    let index = 0;
    for (let row = 0; row < H; row++) {
      let active = 0;
      for (let col = 0; col < W; col++, index++) {
        active += diff[index]!;
        const v = active > 0 ? 1 : 0;
        if (visible[index] !== v) {
          visible[index] = v;
          changed = true;
        }
        if (v === 1 && explored[index] === 0) {
          explored[index] = 1;
          changed = true;
        }
      }
    }
    return changed;
  }

  /** Resolve a row-span difference field into a 0/1 coverage mask. */
  resolveRangeMask(diff: Int32Array, mask: Uint8Array): void {
    const W = this.width;
    const H = this.height;
    let index = 0;
    for (let row = 0; row < H; row++) {
      let active = 0;
      for (let col = 0; col < W; col++, index++) {
        active += diff[index]!;
        mask[index] = active > 0 ? 1 : 0;
      }
    }
  }

  footprintCellsInto(anchor: number, kind: FootprintKind, out: number[]): boolean {
    out.length = 0;
    if (!Number.isInteger(anchor) || anchor < 0 || anchor >= this.cellCount) return false;
    const col0 = this.cellCol[anchor]!;
    const row0 = this.cellRow[anchor]!;
    const table = FOOTPRINT_DELTAS[kind];
    if (!table) return false;
    const deltas = table[row0 & 1]!;
    const width = this.width;
    const height = this.height;
    for (let i = 0; i < deltas.length; i += 2) {
      const col = col0 + deltas[i]!;
      const row = row0 + deltas[i + 1]!;
      if (col < 0 || col >= width || row < 0 || row >= height) {
        out.length = 0;
        return false;
      }
      out.push(row * width + col);
    }
    return true;
  }

  canPlaceInto(
    anchor: number,
    kind: FootprintKind,
    terrain: 'land' | 'water',
    requireMass: boolean,
    ignoreBlocked: boolean,
    cells: number[],
  ): string {
    if (requireMass && this.mass[anchor]! <= 0) {
      cells.length = 0;
      return '질량 매장지 필요';
    }
    if (!this.footprintCellsInto(anchor, kind, cells)) return '범위 밖';
    const baseLevel = this.level[anchor];
    for (const c of cells) {
      if (this.isBridge(c)) return '다리 위에는 건설 불가';
      if (terrain === 'land') {
        if (this.isWater(c)) return '육지 필요';
        if (!ignoreBlocked && this.groundBlocked[c]) return 'OBSTRUCTED';
        if (this.level[c] !== baseLevel) return '울퉁불퉁한 지형';
      } else {
        if (!this.isWater(c)) return '물 위 필요';
        if (!ignoreBlocked && this.waterBlocked[c]) return 'OBSTRUCTED';
      }
    }
    return '';
  }

  setBlocked(cells: number[], terrain: 'land' | 'water', blocked: boolean): boolean {
    const arr = terrain === 'land' ? this.groundBlocked : this.waterBlocked;
    const value = blocked ? 1 : 0;
    let changed = false;
    for (const c of cells) {
      if (arr[c] === value) continue;
      arr[c] = value;
      changed = true;
    }
    if (changed) this.blockedVersion++;
    return changed;
  }

  private generateTerrain(): void {
    const W = this.width;
    const H = this.height;
    const cx = (W - 1) / 2;
    const cz = (H - 1) / 2;
    const rng = new Rng(this.seed ^ 0x51ed270b);

    for (let row = 0; row < H; row++) {
      for (let col = 0; col < W; col++) {
        const i = row * W + col;
        const mirrorCol = W - 1 - col;
        const mirrorRow = H - 1 - row;
        const mirror = mirrorRow * W + mirrorCol;
        if (mirror < i) continue;
        const dx = col - cx;
        const dz = row - cz;
        const bandNoise = symFbm(dx, dz, this.seed + 101, 0.0275);
        const wobble = (symFbm(dx, dz, this.seed + 211, 0.0175) - 0.5) * 16;
        const band = 21 + (bandNoise - 0.5) * 16;
        // abs(dz) + symmetric noise keeps the sea band exactly invariant under
        // the map's 180-degree rotation; shifting the centre by wobble would not.
        const seaDist = Math.abs(dz) + wobble;
        const mirrored = mirror !== i;

        if (seaDist < band) {
          const deep = seaDist < band - 9;
          const level = deep ? 0 : 1;
          const terrain = deep ? TerrainType.DeepWater : TerrainType.ShallowWater;
          this.level[i] = level;
          this.terrain[i] = terrain;
          if (mirrored) {
            this.level[mirror] = level;
            this.terrain[mirror] = terrain;
          }
          continue;
        }

        const inland = seaDist - band;
        const n = symFbm(dx, dz, this.seed + 7, 0.035);
        let h = 2;
        if (n > 0.66) h = 3;
        if (n > 0.86) h = 4;
        // Shoreline is low and sandy.
        let terrain: TerrainType;
        if (inland < 4.8) {
          h = 2;
          terrain = TerrainType.Sand;
        } else if (h === 2) {
          terrain = TerrainType.Grass;
        } else if (h === 3) {
          terrain = TerrainType.Highland;
        } else {
          terrain = TerrainType.Rock;
        }
        this.level[i] = h;
        this.terrain[i] = terrain;
        if (mirrored) {
          this.level[mirror] = h;
          this.terrain[mirror] = terrain;
        }
        if (hash2(col, row, this.seed) > 0.985) {
          // Occasional boulder outcrop, blocked visually but not mechanically.
          this.terrain[i] = TerrainType.Rock;
          if (mirrored) this.terrain[mirror] = TerrainType.Rock;
        }
      }
    }

    // A couple of inland lakes add naval flanking routes without splitting land.
    for (let l = 0; l < 2; l++) {
      const ex = Math.floor(rng.range(W * 0.16, W * 0.84));
      const ez = Math.floor(rng.range(H * 0.16, H * 0.84));
      const mirror = this.index(W - 1 - ex, H - 1 - ez);
      const radius = Math.floor(rng.range(5, 9));
      this.carveLake(this.index(ex, ez), radius);
      this.carveLake(mirror, radius);
    }
  }

  private carveLake(center: number, radius: number): void {
    const cq = offsetToAxialQ(this.colOf(center), this.rowOf(center));
    const cr = this.rowOf(center);
    for (let dq = -radius; dq <= radius; dq++) {
      const q = cq + dq;
      for (let dr = Math.max(-radius, -dq - radius); dr <= Math.min(radius, -dq + radius); dr++) {
        const row = cr + dr;
        const col = axialToOffsetCol(q, row);
        if (!this.inBounds(col, row)) continue;
        const i = row * this.width + col;
        this.level[i] = 1;
        this.terrain[i] = TerrainType.ShallowWater;
      }
    }
  }

  private carveBridges(): void {
    const W = this.width;
    const H = this.height;
    const perSide = Math.ceil(this.playerCount / 2);
    const pairs = Math.max(1, Math.min(4, Math.ceil(perSide / 3)));
    const columns = new Set<number>();
    const laneWidth = 4;
    // Four lanes is enough for 24 commanders; each lane is four cells wide.
    for (let i = 0; i < pairs; i++) {
      const f = 0.13 + ((i + 0.5) * 0.34) / pairs;
      const left = Math.floor(W * f);
      const right = W - laneWidth - left;
      for (let lane = 0; lane < laneWidth; lane++) {
        for (const col of [left + lane, right + lane]) {
          if (col >= 0 && col < W) columns.add(col);
        }
      }
    }
    for (const col of [...columns].sort((a, b) => a - b)) {
      let row = Math.floor(H / 2);
      while (row > 0 && !this.isWater(this.index(col, row))) row--;
      if (!this.isWater(this.index(col, row))) continue;
      let top = row;
      let bottom = row;
      while (top > 0 && this.isWater(this.index(col, top - 1))) top--;
      while (bottom < H - 1 && this.isWater(this.index(col, bottom + 1))) bottom++;
      if (bottom - top < 2) continue;
      for (let r = top; r <= bottom; r++) {
        const i = this.index(col, r);
        this.level[i] = 2;
        this.terrain[i] = TerrainType.Bridge;
        this.mass[i] = 0;
        this.bridgeCells.push(i);
      }
      for (let k = 1; k <= 4; k++) {
        for (const r of [top - k, bottom + k]) {
          if (r < 0 || r >= H) continue;
          const i = this.index(col, r);
          if (this.isWater(i)) continue;
          this.level[i] = 2;
          this.terrain[i] = TerrainType.Grass;
          this.mass[i] = 0;
        }
      }
    }
  }

  private placeStarts(playerCount: number): void {
    const W = this.width;
    const H = this.height;
    const perSide = Math.ceil(playerCount / 2);
    const margin = Math.max(14, Math.floor(W * 0.06));
    const southRow = Math.min(H - 16, Math.floor(H * 0.78));
    const northRow = H - 1 - southRow;
    const marginSpan = W - 1 - 2 * margin;
    const inset = marginSpan >= perSide - 1;
    const left = inset ? margin : 1;
    const right = inset ? W - 1 - margin : W - 2;
    const south: number[] = [];
    const north: number[] = [];
    for (let i = 0; i < perSide; i++) {
      const col =
        perSide === 1
          ? Math.round((left + right) / 2)
          : Math.round(left + (i * (right - left)) / (perSide - 1));
      south.push(this.index(col, southRow));
      north.push(this.index(W - 1 - col, northRow));
    }
    // Slots alternate south/north so every index pair is a mirrored duel.
    // Team assignment uses even (south) and odd (north) indexes.
    for (let i = 0; i < perSide; i++) this.startSlots.push(south[i]!, north[i]!);
    const flattenRadius = perSide > 8 ? 10 : 12;
    for (let i = 0; i < this.startSlots.length; i++) {
      for (let j = i + 1; j < this.startSlots.length; j++) {
        const a = this.startSlots[i]!;
        const b = this.startSlots[j]!;
        const distance = offsetDistance(
          this.colOf(a),
          this.rowOf(a),
          this.colOf(b),
          this.rowOf(b),
        );
        if (distance < flattenRadius * 2) {
          throw new Error('map dimensions are too small for start spacing');
        }
      }
    }
    for (const start of this.startSlots) {
      // A start column can coincide with a bridge lane. flattenArea preserves
      // bridges, so the start would stay unbuildable; convert that one cell to
      // the same grass pod as every other start (the crossing remains usable).
      if (this.isBridge(start)) {
        this.terrain[start] = TerrainType.Grass;
        const bridgeIndex = this.bridgeCells.indexOf(start);
        if (bridgeIndex >= 0) this.bridgeCells.splice(bridgeIndex, 1);
      }
      this.flattenArea(start, flattenRadius);
    }
  }

  private flattenArea(center: number, radius: number): void {
    const cq = offsetToAxialQ(this.colOf(center), this.rowOf(center));
    const cr = this.rowOf(center);
    for (let dq = -radius; dq <= radius; dq++) {
      const q = cq + dq;
      for (let dr = Math.max(-radius, -dq - radius); dr <= Math.min(radius, -dq + radius); dr++) {
        const row = cr + dr;
        const col = axialToOffsetCol(q, row);
        if (!this.inBounds(col, row)) continue;
        const i = row * this.width + col;
        const dist = axialDistance(cq, cr, q, row);
        if (dist > radius) continue;
        if (this.isBridge(i)) continue;
        this.level[i] = 2;
        this.terrain[i] = TerrainType.Grass;
        this.mass[i] = 0;
      }
    }
  }

  private placeMassSpots(startNear: Uint8Array): void {
    const W = this.width;
    const H = this.height;
    const perSide = Math.ceil(this.startSlots.length / 2);
    const taken = new Set<number>();
    // Every southern start seeds three mirrored deposits; the northern start
    // is the map-center mirror and therefore receives the same count.
    const specs = [
      { min: 10, max: 16, richness: 2 },
      { min: 20, max: 28, richness: 2 },
      { min: 30, max: 40, richness: 3 },
    ];
    for (let si = 0; si < perSide; si++) {
      const anchor = this.startSlots[si * 2];
      if (anchor === undefined) continue;
      const acq = offsetToAxialQ(this.colOf(anchor), this.rowOf(anchor));
      const acr = this.rowOf(anchor);
      for (let specIndex = 0; specIndex < specs.length; specIndex++) {
        const spec = specs[specIndex];
        for (let attempt = 0; attempt < 36; attempt++) {
          const dir = AXIAL_DIRS[(si * 2 + attempt * 5 + specIndex) % 6];
          const radius =
            spec!.min +
            ((attempt * 7 + si * 3 + specIndex * 5) % (spec!.max - spec!.min + 1));
          const col = axialToOffsetCol(acq + dir!.q * radius, acr + dir!.r * radius);
          const row = acr + dir!.r * radius;
          if (!this.inBounds(col, row)) continue;
          const cell = row * W + col;
          const mirror = (H - 1 - row) * W + (W - 1 - col);
          if (cell === mirror) continue;
          if (this.level[cell]! < 2 || this.isWater(cell) || this.isBridge(cell)) continue;
          if (this.level[mirror]! < 2 || this.isWater(mirror) || this.isBridge(mirror)) continue;
          if (startNear[cell] !== 0 || startNear[mirror] !== 0) continue;
          if (!this.massFree(cell, taken, 4) || !this.massFree(mirror, taken, 4)) continue;
          this.mass[cell] = spec!.richness;
          this.mass[mirror] = spec!.richness;
          taken.add(cell);
          taken.add(mirror);
          break;
        }
      }
    }

    // Contested deposits at the bridgeheads encourage map control.
    const bridgeCols = new Set<number>();
    for (const bridge of this.bridgeCells) bridgeCols.add(this.colOf(bridge));
    for (const col of bridgeCols) {
      let top = Math.floor(H / 2);
      while (top > 0 && !this.isBridge(this.index(col, top - 1))) {
        if (top < H - 1 && this.isBridge(this.index(col, top))) break;
        top--;
      }
      while (top > 0 && this.isBridge(this.index(col, top - 1))) top--;
      let bottom = top;
      while (bottom < H - 1 && this.isBridge(this.index(col, bottom + 1))) bottom++;
      for (const r of [top - 8, top - 6, bottom + 6, bottom + 8]) {
        if (r < 0 || r >= H) continue;
        const cell = this.index(col, r);
        const mirror = this.index(W - 1 - col, H - 1 - r);
        if (
          this.level[cell]! < 2 ||
          this.isWater(cell) ||
          this.isBridge(cell) ||
          this.level[mirror]! < 2 ||
          this.isWater(mirror) ||
          this.isBridge(mirror)
        ) {
          continue;
        }
        if (this.mass[cell]! > 0 || this.mass[mirror]! > 0) continue;
        if (startNear[cell] !== 0 || startNear[mirror] !== 0) continue;
        if (!this.massFree(cell, taken, 2) || !this.massFree(mirror, taken, 2)) continue;
        this.mass[cell] = 3;
        this.mass[mirror] = 3;
        taken.add(cell);
        taken.add(mirror);
      }
    }

    for (let i = 0; i < this.mass.length; i++) if (this.mass[i]! > 0) this.massSpots.push(i);
  }

  /** Cells within eight hex steps of any start, reused for deposits and props. */
  private buildStartNearMask(): Uint8Array {
    const n = this.cellCount;
    const mask = new Uint8Array(n);
    const queue = new Uint32Array(n);
    let head = 0;
    let tail = 0;
    for (const start of this.startSlots) {
      mask[start] = 9;
      queue[tail++] = start;
    }
    const neighbors: number[] = new Array(8);
    while (head < tail) {
      const cur = queue[head++]!;
      const remaining = mask[cur];
      if (remaining! <= 1) continue;
      const count = this.neighborsOf(cur, neighbors);
      for (let i = 0; i < count; i++) {
        const next = neighbors[i];
        if (mask[next!] !== 0) continue;
        mask[next!] = remaining! - 1;
        queue[tail++] = next!;
      }
    }
    for (let i = 0; i < n; i++) {
      if (mask[i] !== 0) mask[i] = 1;
    }
    return mask;
  }

  private massFree(cell: number, taken: Set<number>, separation: number): boolean {
    if (this.mass[cell]! > 0) return false;
    const col = this.colOf(cell);
    const row = this.rowOf(cell);
    for (const other of taken) {
      if (
        offsetDistance(col, row, this.colOf(other), this.rowOf(other)) < separation ||
        Math.abs(this.level[cell]! - this.level[other]!) > 1
      ) {
        return false;
      }
    }
    return true;
  }

  private buildRoads(): void {
    const starts = this.startSlots;
    const perSide = Math.ceil(starts.length / 2);
    const n = this.cellCount;
    const scratch: RoadScratch = {
      g: new Float32Array(n),
      seen: new Uint32Array(n),
      came: new Int32Array(n),
      closed: new Uint32Array(n),
      stamp: 0,
      heap: new MinHeap(),
    };
    // One multi-source Dijkstra from every bridge cell gives every deployment
    // its arterial route, replacing one full A* search per start.
    this.connectStartsToBridges(starts, scratch);
    // Lateral service roads connect neighbours on each front. Slots are
    // interleaved, so each front uses even or odd indexes.
    for (let half = 0; half < 2; half++) {
      for (let i = 0; i + 1 < perSide; i++) {
        const a = starts[half + i * 2];
        const b = starts[half + (i + 1) * 2];
        if (a === undefined || b === undefined) continue;
        this.addRoad(this.roadPath(a, b, scratch));
      }
    }
  }

  private connectStartsToBridges(starts: readonly number[], scratch: RoadScratch): void {
    if (!starts.length || !this.bridgeCells.length) return;
    const n = this.cellCount;
    const g = scratch.g;
    const seen = scratch.seen;
    const came = scratch.came;
    const closed = scratch.closed;
    const stamp = ++scratch.stamp;
    const open = scratch.heap;
    open.clear();
    for (const bridge of this.bridgeCells) {
      g[bridge] = 0;
      seen[bridge] = stamp;
      came[bridge] = -1;
      open.push(bridge, 0);
    }
    const startMark = new Uint8Array(n);
    let remaining = 0;
    for (const start of starts) {
      if (startMark[start] !== 0) continue;
      startMark[start] = 1;
      remaining++;
    }
    let guard = 0;
    while (open.size && remaining > 0 && guard++ < n * 3) {
      const cur = open.pop();
      if (cur < 0 || closed[cur] === stamp) continue;
      closed[cur] = stamp;
      if (startMark[cur] !== 0) {
        startMark[cur] = 0;
        remaining--;
      }
      const count = this.neighborCount[cur];
      const base = cur * 6;
      for (let k = 0; k < count!; k++) {
        const next = this.neighborCells[base + k]!;
        if (closed[next] === stamp) continue;
        const cost = this.roadStepCost(cur, next);
        if (cost < 0) continue;
        const tentative = g[cur]! + cost;
        if (seen[next] !== stamp || tentative < g[next]!) {
          seen[next] = stamp;
          g[next] = tentative;
          came[next] = cur;
          open.push(next, tentative);
        }
      }
    }
    for (const start of starts) {
      if (seen[start] !== stamp) continue;
      const path: number[] = [];
      let cur = start;
      let guardBack = 0;
      while (cur !== -1 && guardBack++ < n) {
        path.push(cur);
        cur = came[cur]!;
      }
      this.addRoad(path);
    }
  }

  /** Shared passability and cost for generation-time road searches. */
  private roadStepCost(from: number, to: number): number {
    if (this.isWater(to)) return -1;
    if (this.level[to]! < 2) return -1;
    if (Math.abs(this.level[to]! - this.level[from]!) > 1) return -1;
    let cost = this.groundCost(to);
    if (this.mass[to]! > 0) cost += 6;
    if (this.isBridge(to)) cost = 0.7;
    return cost;
  }

  private addRoad(path: number[]): void {
    for (const cell of path) {
      if (this.isWater(cell) || this.isBridge(cell)) continue;
      if (this.terrain[cell] === TerrainType.Road) continue;
      this.terrain[cell] = TerrainType.Road;
      this.roadCells.push(cell);
    }
  }

  private roadPath(start: number, goal: number, scratch: RoadScratch): number[] {
    if (start === goal) return [start];
    const n = this.cellCount;
    const g = scratch.g;
    const seen = scratch.seen;
    const came = scratch.came;
    const closed = scratch.closed;
    const stamp = ++scratch.stamp;
    const open = scratch.heap;
    open.clear();
    const goalRow = this.cellRow[goal];
    const goalQ = this.cellQ[goal];
    const heuristic = (cell: number): number => {
      const dq = this.cellQ[cell]! - goalQ!;
      const dr = this.cellRow[cell]! - goalRow!;
      return ((Math.abs(dq) + Math.abs(dr) + Math.abs(-dq - dr)) >> 1) * 0.55;
    };
    g[start] = 0;
    seen[start] = stamp;
    open.push(start, heuristic(start));
    let guard = 0;
    while (open.size && guard++ < n * 3) {
      const cur = open.pop();
      if (cur < 0 || closed[cur] === stamp) continue;
      if (cur === goal) break;
      closed[cur] = stamp;
      const count = this.neighborCount[cur];
      const base = cur * 6;
      for (let k = 0; k < count!; k++) {
        const next = this.neighborCells[base + k]!;
        if (closed[next] === stamp) continue;
        const cost = this.roadStepCost(cur, next);
        if (cost < 0) continue;
        const tentative = g[cur]! + cost;
        if (seen[next] !== stamp || tentative < g[next]!) {
          seen[next] = stamp;
          g[next] = tentative;
          came[next] = cur;
          open.push(next, tentative + heuristic(next));
        }
      }
    }
    if (seen[goal] !== stamp) return [];
    const path: number[] = [];
    let cur = goal;
    while (cur !== start) {
      path.push(cur);
      cur = came[cur]!;
      if (cur < 0) return [];
    }
    path.push(start);
    path.reverse();
    return path;
  }

  private placeDecorations(startNear: Uint8Array): void {
    const rng = new Rng(this.seed ^ 0xc0ffee);
    for (let row = 0; row < this.height; row++) {
      for (let col = 0; col < this.width; col++) {
        const i = this.index(col, row);
        const t = this.terrain[i];
        if (
          t === TerrainType.DeepWater ||
          t === TerrainType.ShallowWater ||
          t === TerrainType.Bridge ||
          t === TerrainType.Road ||
          this.mass[i]! > 0
        )
          continue;
        if (startNear[i] !== 0) continue;
        const r = hash2(col, row, this.seed + 991);
        const treeThreshold = 0.98875;
        const rockThreshold = 0.98625;
        if (r > treeThreshold) {
          const treeRoll = (r - treeThreshold) / 0.01125;
          this.decorations.push({
            cell: i,
            kind: treeRoll > 0.6 ? 1 : 0,
            scale: rng.range(0.65, 1.3),
            yaw: rng.range(0, Math.PI * 2),
          });
        } else if (r > rockThreshold && t === TerrainType.Rock) {
          this.decorations.push({
            cell: i,
            kind: 2,
            scale: rng.range(0.5, 1.1),
            yaw: rng.range(0, Math.PI * 2),
          });
        }
      }
    }
  }

  /**
   * Walk exactly one hex ring without allocating offset objects. Spawn and AI
   * staging searches call this thousands of times; repeated `axialRing` arrays
   * were a measurable allocation/scan hotspot.
   */
  forEachInRingCells(cell: number, radius: number, fn: (other: number) => void): void {
    const W = this.width;
    const H = this.height;
    const row0 = this.cellRow[cell];
    const q0 = this.cellQ[cell];
    const ring = this.ringTemplate(radius);
    for (let i = 0; i < ring.length; i += 2) {
      const row = row0! + ring[i + 1]!;
      if (row < 0 || row >= H) continue;
      const col = q0! + ring[i]! + this.rowQBase[row]!;
      if (col < 0 || col >= W) continue;
      fn(row * W + col);
    }
  }

  private ringTemplate(radius: number): Int16Array {
    const cached = this.ringTemplates[radius];
    if (cached) return cached;
    const ring = new Int16Array(Math.max(2, radius * 12));
    let write = 0;
    for (const offset of axialRing(0, 0, radius)) {
      ring[write++] = offset.q;
      ring[write++] = offset.r;
    }
    const used = ring.subarray(0, write);
    this.ringTemplates[radius] = used;
    return used;
  }

  /** Pick a free land cell near a point, avoiding buildings and a predicate. */
  findFreeCellNear(
    center: number,
    maxRadius: number,
    blockedCell: (cell: number) => boolean,
    terrain: 'land' | 'water' = 'land',
  ): number {
    for (let radius = 1; radius <= maxRadius; radius++) {
      let found = -1;
      this.forEachInRingCells(center, radius, (cell) => {
        if (found >= 0) return;
        if (terrain === 'land') {
          if (!this.isGroundPassableStatic(cell) || this.groundBlocked[cell]) return;
        } else {
          if (!this.isWaterPassableStatic(cell) || this.waterBlocked[cell]) return;
        }
        if (blockedCell(cell)) return;
        found = cell;
      });
      if (found >= 0) return found;
    }
    return -1;
  }


}
