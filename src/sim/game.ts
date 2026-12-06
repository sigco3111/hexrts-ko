import { angleDelta, offsetDistance } from '../core/hex';
import { EntityHandleSet, EntityMap, EntityStampSet } from '../core/entitySets';
import { fnv1a } from '../core/rng';
import { Ecs, ENTITY_INDEX_MASK } from './ecs';
import type { Entity } from './ecs';
import type {
  BuildingComp,
  Health,
  Order,
  ProductionItem,
  ProjectileComp,
  Transform,
  UnitComp,
} from './components';
import {
  BuildingC,
  HealthC,
  ProjectileC,
  TransformC,
  UnitC,
} from './components';
import {
  BUILDING_DEFS,
  BUILDING_YAW,
  TEAM_COLORS,
  UNIT_DEFS,
  builderCanConstruct,
  type BuildingDef,
  type UnitDef,
  type WeaponDef,
} from './defs';
import { BattleMap, DomainId, HEX_SIZE, WATER_Y } from './map';
import type { PlacementResult } from './map';
import { mapDimensions } from './matchMeta';
import { takePreviewMap } from './mapCache';
import { Pathfinder, formationSlots } from './path';
import { TargetScan, type TargetScanStores } from './targetScan';
import { findSpawnCellNear } from './spawnSearch';
import { BASE_ENERGY_CAP, BASE_MASS_CAP, Economy } from './economy';
import { WorkQueue } from './workQueue';
import { ApproachSearch, PathCostCache, PathPlanner } from './pathPlanner';
import { SimulationQueries } from './queries';
import { PlacementValidator } from './placement';
import { BUILD_RANGE, TICK_DT } from './types';
import type {
  Command,
  MatchConfig,
  PlayerCommand,
  PlayerSetup,
  PlayerStats,
  RadarContact,
  SimEvent,
} from './types';
import { BotBrain } from './ai';

const GROUP_PATH_EXPANSION_LIMIT = 20_000;
const VISION_INTERVAL = 12;
const RADAR_CONTACT_INTERVAL = 6;
const RADAR_MEMORY = 90;
const SHIELD_INTERVAL = 6;
const UNIT_SCAN_INTERVAL = 10;
const STARTING_MASS = 2000;
const STARTING_ENERGY = 5000;
const BUILDING_SCAN_INTERVAL = 12;
const MAX_QUEUED_ORDERS = 32;
/**
 * Hard per-factory cap so untrusted command streams cannot grow queues
 * forever. Large enough that normal queuing never hits it; documented in the
 * README and field manual.
 */
const MAX_PRODUCTION_QUEUE = 256;
/** Repeat cycle is a pattern snapshot, not an order queue; keep it small. */
const MAX_REPEAT_CYCLE = 64;
const HEX_SPACING = Math.sqrt(3) * HEX_SIZE;

export interface WorkStatus {
  buildPower: number;
  massPerSecond: number;
  energyPerSecond: number;
  paused: boolean;
  working: boolean;
}

const EMPTY_WORK_STATUS: WorkStatus = Object.freeze({
  buildPower: 0,
  massPerSecond: 0,
  energyPerSecond: 0,
  paused: false,
  working: false,
});

export interface PlayerState {
  id: number;
  name: string;
  team: number;
  color: number;
  isBot: boolean;
  defeated: boolean;
  mass: number;
  energy: number;
  massCap: number;
  energyCap: number;
  incomeMass: number;
  incomeEnergy: number;
  upkeepEnergy: number;
  massSpentTick: number;
  energySpentTick: number;
  massDrain: number;
  energyDrain: number;
  /** Last shared work budget fraction; used for honest UI draw display. */
  workFraction: number;
  lowPower: boolean;
  visible: Uint8Array;
  explored: Uint8Array;
  lastUnderAttack: number;
  visVersion: number;
  /** Mirrors the team perception summary; avoids a Map lookup per unit tick. */
  sawEnemy: boolean;
  stats: PlayerStats;
  /** Number of live units + buildings, maintained incrementally. */
  assets: number;
  /** Live unit and started-building counts maintained incrementally. */
  unitCount: number;
  buildingCount: number;
  bot: BotBrain | null;
}

const DOMAIN_AIR = DomainId.Air;
const DOMAIN_GROUND = DomainId.Ground;
const DOMAIN_WATER = DomainId.Water;

function domainForUnit(def: UnitDef): DomainId {
  return def.domain === 'air' ? DOMAIN_AIR : def.domain === 'water' ? DOMAIN_WATER : DOMAIN_GROUND;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

const EMPTY_ENTITIES: readonly Entity[] = [];
/** Paths are only replaced, never mutated, so empty paths can share one array. */
const EMPTY_PATH: number[] = [];
const TARGET_TILE_SHIFT = 3 + 1;
const TARGET_TILE_SIZE = 1 << TARGET_TILE_SHIFT;
const NO_TARGET_TEAM = -2;
const UNSTARTED_SITE_BLOCK_TIMEOUT_TICKS = 300;

interface VisionContribution {
  team: number;
  cell: number;
  radius: number;
}

export interface TeamEnemySummary {
  armedUnits: Entity[];
  air: number;
  ground: number;
  navy: number;
  defense: number;
  sawEnemy: boolean;
  sawUnits: boolean;
  sawBuildings: boolean;
}

export class Game {
  readonly seed: number;
  readonly map: BattleMap;
  readonly ecs: Ecs;
  readonly pathfinder: Pathfinder;
  readonly players: PlayerState[] = [];
  readonly localPlayer: number;
  readonly startCellForPlayer: number[] = [];

  units: Entity[] = [];
  buildings: Entity[] = [];
  projectiles: Entity[] = [];
  /** Projectile entities keep their components and are recycled on next fire. */
  private readonly projectilePool: Entity[] = [];
  /** Set when damage reaches zero; cleanup scans only on those ticks. */
  private deadCleanupNeeded = false;
  /** Dead handles whose stale orders/locks are cleared once per cleanup pass. */
  private readonly pendingDeadTargets = new Set<Entity>();
  private airUnits: Entity[] = [];
  private readonly combatUnits: Entity[] = [];
  private readonly combatScratch: Entity[] = [];
  private readonly supportScratch: Entity[] = [];
  /** Weaponless units that currently have an order or regeneration work. */
  private readonly activeSupport = new Set<Entity>();
  private readonly activeWorkers = new Set<Entity>();
  private readonly unitsByPlayer: Entity[][] = [];
  private readonly waterUnitsByPlayer: Entity[][] = [];
  private readonly buildingsByPlayer: Entity[][] = [];
  private readonly radarBuildingsByPlayer: Array<Set<Entity>> = [];
  private readonly unstartedSites = new Set<Entity>();
  private readonly unstartedBlockedSince = new Map<Entity, number>();
  private readonly repairBuildings = new Set<Entity>();
  private readonly shieldProjectors = new Set<Entity>();

  tick = 0;
  gameOver = false;
  winnerTeam = -1;
  lastChecksum = 0;
  readonly checksumHistory: Array<{ tick: number; hash: number }> = [];
  readonly checksumsEnabled: boolean;

  private readonly groundAt: Uint32Array;
  private readonly waterAt: Uint32Array;
  private readonly airAt: Uint32Array;
  private readonly reservedGround: Uint32Array;
  private readonly reservedWater: Uint32Array;
  private readonly reservedAir: Uint32Array;
  private readonly buildingAt: Uint32Array;
  private readonly pathPlanner: PathPlanner;
  private readonly approachSearch: ApproachSearch;
  private readonly groupPathCosts: PathCostCache;
  private readonly queries: SimulationQueries;
  private readonly placement: PlacementValidator;
  private readonly botCommandPool: PlayerCommand[] = [];
  private readonly commandBuckets: PlayerCommand[][] = [];
  private plansDirty = false;
  private readonly listeners = new Set<(event: SimEvent) => void>();
  private readonly onLowPowerChange = (p: PlayerState): void => {
    this.teamRadarDirty.add(p.team);
    this.refreshPlayerRadarVision(p.id);
  };
  // Sim listeners consume events synchronously and never retain them, so one
  // mutable object per type removes a short-lived allocation per shot/impact.
  private readonly shotEvent: Extract<SimEvent, { type: 'shot' }> = {
    type: 'shot',
    kind: 'bullet',
    player: -1,
    x: 0,
    y: 0,
    z: 0,
    ex: 0,
    ey: 0,
    ez: 0,
  };
  private readonly impactEvent: Extract<SimEvent, { type: 'impact' }> = {
    type: 'impact',
    x: 0,
    y: 0,
    z: 0,
    radius: 0,
    water: false,
    player: -1,
    entity: 0,
  };
  private readonly deathEvent: Extract<SimEvent, { type: 'death' }> = {
    type: 'death',
    x: 0,
    y: 0,
    z: 0,
    defId: '',
    building: false,
    player: -1,
    killer: -1,
    entity: 0,
  };
  private readonly underAttackEvent: Extract<SimEvent, { type: 'underAttack' }> = {
    type: 'underAttack',
    player: -1,
    x: 0,
    z: 0,
  };
  private readonly buildCompleteEvent: Extract<SimEvent, { type: 'buildComplete' }> = {
    type: 'buildComplete',
    x: 0,
    y: 0,
    z: 0,
    defId: '',
    player: -1,
    entity: 0,
  };
  private readonly playerDefeatedEvent: Extract<SimEvent, { type: 'playerDefeated' }> = {
    type: 'playerDefeated',
    player: -1,
  };
  private readonly gameOverEvent: Extract<SimEvent, { type: 'gameOver' }> = {
    type: 'gameOver',
    winnerTeam: -1,
  };
  private readonly teamVisionDiff = new Map<number, Int32Array>();
  private readonly teamVisionDirty = new Set<number>();
  private readonly teamVisionRows = new Map<number, Uint8Array>();
  private readonly teamVisionRowList = new Map<number, number[]>();
  private readonly teamVisionRowMax = new Map<number, Int32Array>();
  private readonly teamVisionRowMin = new Map<number, Int32Array>();
  private readonly teamVisionVisibleMax = new Map<number, Int32Array>();
  private readonly teamVisionVisibleMin = new Map<number, Int32Array>();
  private readonly visionContributions = new EntityMap<VisionContribution>();
  private readonly teamVisible = new Map<number, Uint8Array>();
  private readonly teamExplored = new Map<number, Uint8Array>();
  private readonly teamMembers = new Map<number, PlayerState[]>();
  private readonly teamEnemyPlayers = new Map<number, PlayerState[]>();
  private readonly teamEnemyUnits = new Map<number, Entity[]>();
  private readonly teamEnemyBuildings = new Map<number, Entity[]>();
  private readonly teamEnemySummary = new Map<number, TeamEnemySummary>();
  /** Teams whose enemy snapshots are actually consumed by bots or callers. */
  private readonly teamEnemyListsActive = new Set<number>();
  private readonly teamRadarDiff = new Map<number, Int32Array>();
  private readonly teamRadarCoverage = new Map<number, Uint8Array>();
  private readonly teamRadarDirty = new Set<number>();
  /** Teams with at least one powered radar in the last coverage rebuild. */
  private readonly teamRadarActive = new Set<number>();
  private readonly teamRadarContacts = new Map<number, Map<Entity, RadarContact>>();
  private lastRadarUpdateTick = -1;
  private readonly radarContactScratch: RadarContact[] = [];
  private readonly economy: Economy;
  private targetIndexCols = 0;
  private targetSurfaceHeads = new Int32Array(0);
  private targetAirHeads = new Int32Array(0);
  private targetSurfaceNext = new Int32Array(0);
  private targetSurfacePrev = new Int32Array(0);
  private targetAirNext = new Int32Array(0);
  private targetAirPrev = new Int32Array(0);
  private targetSurfaceTeam = new Int16Array(0);
  private targetAirTeam = new Int16Array(0);
  private targetSurfaceTeamMask = new Int32Array(0);
  private targetAirTeamMask = new Int32Array(0);
  private targetSurfaceTeamCounts = new Uint16Array(0);
  private targetAirTeamCounts = new Uint16Array(0);
  private targetCellBucket = new Uint32Array(0);
  private readonly targetScan = new TargetScan(
    (w, targetMaskBit, dist2) => this.weaponReaches(w, targetMaskBit, dist2),
  );
  private readonly targetStores: TargetScanStores = {
    transform: [],
    health: [],
    building: [],
  };
  private readonly workQueue = new WorkQueue(
    (owner, mass, energy) => this.economy.addWorkDemand(owner, mass, energy),
  );
  private readonly assistedBuildings: Entity[] = [];
  private readonly assistedMark = new EntityStampSet();
  private readonly repairWorkers: Entity[] = [];
  private readonly constructionSites = new Set<Entity>();
  private readonly productionBuildings = new Set<Entity>();
  private readonly armedBuildings = new Set<Entity>();
  private readonly shieldedEntities = new EntityHandleSet();
  private readonly previousShielded: Entity[] = [];
  private readonly assignedSites = new EntityStampSet();
  private readonly splashApplied = new EntityStampSet();
  private readonly builderResolutionSeen = new EntityStampSet();
  /** Live destination cell ownership for queued formation orders. */
  private readonly formationCells: [
    Map<number, Entity>,
    Map<number, Entity>,
    Map<number, Entity>,
  ] = [new Map(), new Map(), new Map()];
  private readonly formationOwners: [
    Map<Entity, Set<number>>,
    Map<Entity, Set<number>>,
    Map<Entity, Set<number>>,
  ] = [new Map(), new Map(), new Map()];
  private readonly departingUnits = new Set<Entity>();

  constructor(config: MatchConfig) {
    if (
      !Array.isArray(config.players) ||
      config.players.length < 2 ||
      config.players.length > 24
    ) {
      throw new Error('matches require 2 to 24 players');
    }
    if (
      !Number.isInteger(config.localPlayer) ||
      config.localPlayer < 0 ||
      config.localPlayer >= config.players.length
    ) {
      throw new Error('local player index is out of range');
    }
    for (const player of config.players) {
      if (typeof player.name !== 'string') throw new Error('player name must be a string');
      if (!Number.isInteger(player.team) || player.team < 0 || player.team > 31) {
        throw new Error('player team must be an integer in 0..31');
      }
      if (typeof player.isBot !== 'boolean') throw new Error('player bot flag must be boolean');
    }
    this.seed = config.seed >>> 0;
    this.localPlayer = config.localPlayer;
    this.checksumsEnabled = config.checksums !== false;
    const dimensions = mapDimensions(config.players.length);
    const width = config.width ?? dimensions.width;
    const height = config.height ?? dimensions.height;
    this.map =
      takePreviewMap(this.seed, config.players.length, width, height) ??
      BattleMap.generate(this.seed, config.players.length, width, height);
    this.ecs = new Ecs(Math.max(4096, config.players.length * 256));
    this.pathfinder = new Pathfinder(this.map);

    const n = this.map.cellCount;
    this.groundAt = new Uint32Array(n);
    this.waterAt = new Uint32Array(n);
    this.airAt = new Uint32Array(n);
    this.reservedGround = new Uint32Array(n);
    this.reservedWater = new Uint32Array(n);
    this.reservedAir = new Uint32Array(n);
    this.buildingAt = new Uint32Array(n);
    this.pathPlanner = new PathPlanner(this.map, this.pathfinder, {
      tick: () => this.tick,
      getUnit: (e) => this.ecs.get(e, UnitC),
      isAlive: (e) => this.isAlive(e),
      goalsFor: (e, u, order) => this.pathGoalsFor(e, u, order),
      onFailed: (u, order) => this.failPath(u, order),
      cellValue: (cell, domain, e, u) => this.pathCellValue(cell, domain, e, u),
      pathAllowed: (cell, _domain, _e, u) => !this.isOwnBodyInterior(u, cell),
    });
    this.approachSearch = new ApproachSearch(this.map, (cell, domain, self) =>
      this.cellFreeForMove(cell, domain, self, false, true),
    );
    this.groupPathCosts = new PathCostCache(n);
    this.queries = new SimulationQueries({
      ecs: this.ecs,
      players: this.players,
      localPlayer: this.localPlayer,
      unitsByPlayer: this.unitsByPlayer,
      buildingsByPlayer: this.buildingsByPlayer,
      teamEnemyUnits: this.teamEnemyUnits,
      teamEnemyBuildings: this.teamEnemyBuildings,
      teamEnemySummary: this.teamEnemySummary,
      unstartedSites: this.unstartedSites,
      activeWorkers: this.activeWorkers,
      tick: () => this.tick,
    });
    this.placement = new PlacementValidator({
      map: this.map,
      buildingAt: this.buildingAt,
      groundAt: this.groundAt,
      waterAt: this.waterAt,
      reservedGround: this.reservedGround,
      reservedWater: this.reservedWater,
      getBuilding: (e) => this.getBuilding(e),
      getOwner: (e) => this.getOwner(e),
    });

    this.assignStartSlots(config.players);
    for (let i = 0; i < config.players.length; i++) {
      this.createTeamVision(config.players[i]!.team);
      this.players.push(this.createPlayer(config.players[i]!, i));
    }
    const playerCount = this.players.length;
    for (const p of this.players) {
      let members = this.teamMembers.get(p.team);
      if (!members) {
        members = [];
        this.teamMembers.set(p.team, members);
      }
      members.push(p);
    }
    for (const team of this.teamMembers.keys()) {
      this.teamEnemyPlayers.set(
        team,
        this.players.filter((p) => p.team !== team),
      );
    }
    this.economy = new Economy(playerCount);
    this.initTargetIndex();

    for (const player of this.players) {
      const slot = this.startCellForPlayer[player.id];
      const center = slot ?? this.map.startSlots[player.id % Math.max(1, this.map.startSlots.length)];
      this.spawnStartingForce(player.id, center!);
    }

    for (const player of this.players) {
      if (player.isBot) {
        const setup = config.players[player.id];
        player.bot = new BotBrain(player.id, setup!.difficulty ?? 'normal', this.seed + player.id * 7919);
      }
    }

    this.updateEconomy(0);
    this.updateVisibility();
    this.updateShields(0);
    if (this.checksumsEnabled) this.lastChecksum = this.checksum();
  }

  // ── Setup ────────────────────────────────────────────────────────────────

  private createTeamVision(team: number): void {
    if (this.teamVisible.has(team)) return;
    const n = this.map.cellCount;
    this.teamVisionDiff.set(team, new Int32Array(n));
    this.teamVisionRows.set(team, new Uint8Array(this.map.height));
    this.teamVisionRowList.set(team, []);
    this.teamVisionRowMax.set(team, new Int32Array(this.map.height).fill(-1));
    this.teamVisionRowMin.set(team, new Int32Array(this.map.height));
    this.teamVisionVisibleMax.set(team, new Int32Array(this.map.height).fill(-1));
    this.teamVisionVisibleMin.set(team, new Int32Array(this.map.height).fill(this.map.width));
    this.teamVisible.set(team, new Uint8Array(n));
    this.teamExplored.set(team, new Uint8Array(n));
    this.teamEnemyUnits.set(team, []);
    this.teamEnemyBuildings.set(team, []);
    this.teamEnemySummary.set(team, {
      armedUnits: [],
      air: 0,
      ground: 0,
      navy: 0,
      defense: 0,
      sawEnemy: false,
      sawUnits: false,
      sawBuildings: false,
    });
    this.teamRadarDiff.set(team, new Int32Array(n));
    this.teamRadarCoverage.set(team, new Uint8Array(n));
    this.teamRadarDirty.add(team);
    this.teamRadarContacts.set(team, new Map());
  }

  private createPlayer(setup: PlayerSetup, index: number): PlayerState {
    const colorIndex = ((setup.team % TEAM_COLORS.length) + TEAM_COLORS.length) % TEAM_COLORS.length;
    const stats: PlayerStats = {
      kills: 0,
      unitsBuilt: 0,
      buildingsBuilt: 0,
      massGathered: 0,
    };
    this.unitsByPlayer[index] = [];
    this.waterUnitsByPlayer[index] = [];
    this.buildingsByPlayer[index] = [];
    this.radarBuildingsByPlayer[index] = new Set();
    this.commandBuckets[index] = [];
    return {
      id: index,
      name: setup.name || `플레이어 ${index + 1}`,
      team: setup.team,
      color: TEAM_COLORS[colorIndex]!,
      isBot: setup.isBot,
      defeated: false,
      mass: STARTING_MASS,
      energy: STARTING_ENERGY,
      massCap: BASE_MASS_CAP,
      energyCap: BASE_ENERGY_CAP,
      incomeMass: 0,
      incomeEnergy: 0,
      upkeepEnergy: 0,
      massSpentTick: 0,
      energySpentTick: 0,
      massDrain: 0,
      energyDrain: 0,
      workFraction: 1,
      lowPower: false,
      visible: this.teamVisible.get(setup.team)!,
      explored: this.teamExplored.get(setup.team)!,
      lastUnderAttack: -9999,
      visVersion: 0,
      sawEnemy: false,
      stats,
      assets: 0,
      unitCount: 0,
      buildingCount: 0,
      bot: null,
    }!;
  }

  private assignStartSlots(setups: PlayerSetup[]): void {
    const slots = new Array<number>(setups.length).fill(-1);
    const byTeam = new Map<number, number[]>();
    for (let i = 0; i < setups.length; i++) {
      const arr = byTeam.get(setups[i]!.team) ?? [];
      arr.push(i);
      byTeam.set(setups[i]!.team, arr);
    }
    const teams = [...byTeam.keys()].sort((a, b) => a - b);
    const startSlots = this.map.startSlots;
    const used = new Set<number>();
    const takeNext = (preferredParity?: number): number => {
      if (preferredParity !== undefined) {
        for (let i = preferredParity; i < startSlots.length; i += 2) {
          if (!used.has(i)) {
            used.add(i);
            return startSlots[i]!;
          }
        }
      }
      for (let i = 0; i < startSlots.length; i++) {
        if (!used.has(i)) {
          used.add(i);
          return startSlots[i]!;
        }
      }
      return startSlots[0]!;
    };
    if (teams.length === 2) {
      // Prefer the mirrored south/north rings, then spill into any unused
      // slot so unbalanced teams never share a start pod.
      for (let t = 0; t < 2; t++) {
        for (const pid of byTeam.get(teams[t]!) ?? []) {
          slots[pid] = takeNext(t);
        }
      }
    } else {
      for (const members of byTeam.values()) {
        for (const pid of members) slots[pid] = takeNext();
      }
    }
    this.startCellForPlayer.length = 0;
    for (let i = 0; i < setups.length; i++) this.startCellForPlayer.push(slots[i]!);
  }

  private spawnStartingForce(player: number, center: number): void {
    const free = (cell: number): boolean =>
      this.groundAt[cell] === 0 &&
      this.reservedGround[cell] === 0 &&
      this.buildingAt[cell] === 0;
    let cell = free(center) && this.map.isGroundPassable(center)
      ? center
      : this.map.findFreeCellNear(center, 12, (c) => !free(c));
    let commander = cell >= 0 ? this.createUnit(player, 'commander', cell) : 0;
    // A flattened start pod normally has room for the commander's footprint.
    // Widen the search before giving up so a narrow or bridge-overwritten pod
    // cannot leave the player asset-less and auto-defeated on tick 1.
    for (const radius of [20, 32]) {
      if (commander) break;
      const retry = this.map.findFreeCellNear(center, radius, (c) => !free(c));
      if (retry >= 0) commander = this.createUnit(player, 'commander', retry);
    }
    if (!commander) throw new Error('could not place the starting command mech');
    for (const defId of ['engineer', 'infantry', 'infantry']) {
      const spot = this.map.findFreeCellNear(
        center,
        16,
        (c) => !free(c) || this.groundAt[c] !== 0,
      );
      if (spot >= 0) this.createUnit(player, defId, spot);
    }
  }

  // ── Public API ───────────────────────────────────────────────────────────

  onEvent(fn: (event: SimEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(event: SimEvent): void {
    if (this.listeners.size === 0) return;
    for (const fn of this.listeners) fn(event);
  }

  getLocalPlayer(): PlayerState | undefined {
    return this.queries.getLocalPlayer();
  }

  /** Read-only per-player unit index, maintained incrementally. */
  unitsOf(player: number): readonly Entity[] {
    return this.queries.unitsOf(player);
  }

  /** Read-only per-player building index, maintained incrementally. */
  buildingsOf(player: number): readonly Entity[] {
    return this.queries.buildingsOf(player);
  }

  get timeSeconds(): number {
    return this.queries.timeSeconds;
  }

  getUnit(e: Entity): UnitComp | undefined {
    return this.queries.getUnit(e);
  }

  unitComponents(): ReadonlyArray<UnitComp | undefined> {
    return this.queries.unitComponents();
  }

  buildingComponents(): ReadonlyArray<BuildingComp | undefined> {
    return this.queries.buildingComponents();
  }

  transformComponents(): ReadonlyArray<Transform | undefined> {
    return this.queries.transformComponents();
  }

  healthComponents(): ReadonlyArray<Health | undefined> {
    return this.queries.healthComponents();
  }

  projectileComponents(): ReadonlyArray<ProjectileComp | undefined> {
    return this.queries.projectileComponents();
  }

  getBuilding(e: Entity): BuildingComp | undefined {
    return this.queries.getBuilding(e);
  }

  getProjectile(e: Entity): ProjectileComp | undefined {
    return this.queries.getProjectile(e);
  }

  getTransform(e: Entity): Transform | undefined {
    return this.queries.getTransform(e);
  }

  getOwner(e: Entity): number {
    return this.queries.getOwner(e);
  }

  getHealth(e: Entity): Health | undefined {
    return this.queries.getHealth(e);
  }

  getCell(e: Entity): number {
    return this.queries.getCell(e);
  }

  isAlive(e: Entity): boolean {
    return this.queries.isAlive(e);
  }

  /**
   * Current requested construction/production draw for UI display. This is the
   * rate the entity asks for when resources exist, not a per-tick ledger.
   */
  workStatus(e: Entity): WorkStatus {
    const empty = EMPTY_WORK_STATUS;
    const unit = this.ecs.get(e, UnitC);
    if (unit) {
      if (!unit.canBuild) return empty;
      const allocation = this.players[unit.player]?.workFraction ?? 1;
      const paused = unit.workPaused;
      const status: WorkStatus = {
        buildPower: unit.buildPower,
        massPerSecond: 0,
        energyPerSecond: 0,
        paused,
        working: false,
      };
      if (paused) return status;
      const order = unit.orders[0];
      if (!order) return status;
      if (order.kind === 'repair') {
        const h = this.ecs.get(order.target, HealthC);
        const targetBuilding = this.ecs.get(order.target, BuildingC);
        const targetDef = targetBuilding
          ? targetBuilding.def
          : this.ecs.get(order.target, UnitC)?.def;
        if (!h || !targetDef || h.hp >= h.maxHp) return status;
        const healPerSecond = 55 * unit.buildPower;
        status.massPerSecond =
          (targetDef.cost.mass / Math.max(1, h.maxHp)) * healPerSecond * 0.5;
        status.energyPerSecond =
          (targetDef.cost.energy / Math.max(1, h.maxHp)) * healPerSecond * 0.5;
        status.massPerSecond *= allocation;
        status.energyPerSecond *= allocation;
        status.working = this.inBuildRange(unit, order.target, targetBuilding);
        return status;
      }
      if (order.kind !== 'build' && order.kind !== 'assist') return status;
      const b = this.ecs.get(order.target, BuildingC);
      if (!b) return status;
      const def = b.def;
      if (!def) return status;
      if (b.paused) {
        status.working = false;
        return status;
      }
      status.working = this.inBuildRange(unit, order.target, b);
      const totalPower = b.active
        ? (def.production?.buildPower ?? 0) + b.assistPower
        : b.assistPower;
      if (totalPower <= 0) return status;
      const share = unit.buildPower / totalPower;
      if (!b.active) {
        status.massPerSecond = (def.cost.mass / Math.max(1, def.buildTime)) * b.assistPower * share;
        status.energyPerSecond =
          (def.cost.energy / Math.max(1, def.buildTime)) * b.assistPower * share;
      } else if (def.production && b.queue[0]) {
        const itemDef = UNIT_DEFS[b.queue[0].defId];
        if (!itemDef) return status;
        status.massPerSecond =
          (itemDef.cost.mass / Math.max(1, itemDef.buildTime)) * totalPower * share;
        status.energyPerSecond =
          (itemDef.cost.energy / Math.max(1, itemDef.buildTime)) * totalPower * share;
      }
      status.massPerSecond *= allocation;
      status.energyPerSecond *= allocation;
      return status;
    }

    const building = this.ecs.get(e, BuildingC);
    if (!building) return empty;
    const def = BUILDING_DEFS[building.defId];
    if (!def) return empty;
    const paused = building.paused;
    const allocation = this.players[building.player]?.workFraction ?? 1;
    const status: WorkStatus = {
      buildPower: building.active
        ? (def.production?.buildPower ?? 0) + building.assistPower
        : building.assistPower,
      massPerSecond: 0,
      energyPerSecond: 0,
      paused,
      working: building.active ? !!def.production : true,
    };
    if (paused) return status;
    if (!building.active) {
      status.massPerSecond =
        (def.cost.mass / Math.max(1, def.buildTime)) * building.assistPower;
      status.energyPerSecond =
        (def.cost.energy / Math.max(1, def.buildTime)) * building.assistPower;
    } else if (def.production && building.queue[0]) {
      const itemDef = UNIT_DEFS[building.queue[0].defId];
      if (itemDef) {
        const power = def.production.buildPower + building.assistPower;
        status.massPerSecond =
          (itemDef.cost.mass / Math.max(1, itemDef.buildTime)) * power;
        status.energyPerSecond =
          (itemDef.cost.energy / Math.max(1, itemDef.buildTime)) * power;
      }
    }
    status.massPerSecond *= allocation;
    status.energyPerSecond *= allocation;
    return status;
  }

  /**
   * Right-click build routing: group selected constructors by tier and return
   * only the extractor definitions that are valid at this crystal cell.
   */
  extractorBuildGroups(
    builders: readonly Entity[],
    cell: number,
    player: number,
  ): Array<{ defId: string; builders: Entity[] }> {
    if (cell < 0 || cell >= this.map.cellCount || this.map.mass[cell]! <= 0) return [];
    const normal: Entity[] = [];
    const advanced: Entity[] = [];
    for (const e of builders) {
      const u = this.ecs.get(e, UnitC);
      if (!u?.canBuild || this.getOwner(e) !== player) continue;
      (u.builderTier && u.builderTier >= 2 ? advanced : normal).push(e);
    }
    const basic = Object.values(BUILDING_DEFS).find(
      (def) => def.extractor && def.tier === 1,
    );
    const upgraded = Object.values(BUILDING_DEFS).find(
      (def) => def.extractor && def.tier === 2,
    );
    const out: Array<{ defId: string; builders: Entity[] }> = [];
    if (basic && normal.length && this.checkPlacement(basic.id, cell, player).ok) {
      out.push({ defId: basic.id, builders: normal });
    }
    if (upgraded && advanced.length && this.checkPlacement(upgraded.id, cell, player).ok) {
      out.push({ defId: upgraded.id, builders: advanced });
    }
    return out;
  }

  /** Public pathing/spawn query used by AI and UI previews. */
  isCellFree(cell: number, domain: 'ground' | 'water' | 'air' = 'ground'): boolean {
    if (cell < 0 || cell >= this.map.cellCount) return false;
    const domainId =
      domain === 'water' ? DOMAIN_WATER : domain === 'air' ? DOMAIN_AIR : DOMAIN_GROUND;
    return this.cellFreeForMove(cell, domainId, 0);
  }

  /** All constructors with construction/repair/assist orders, including armed ones. */
  activeWorkerUnits(): ReadonlySet<Entity> {
    return this.queries.activeWorkerUnits();
  }

  private ensureEnemyLists(team: number): void {
    const visible = this.teamVisible.get(team);
    if (!visible || this.teamEnemyListsActive.has(team)) return;
    this.teamEnemyListsActive.add(team);
    this.rebuildEnemyLists(team, visible);
  }

  visibleEnemyUnitsForTeam(team: number): readonly Entity[] {
    this.ensureEnemyLists(team);
    return this.queries.visibleEnemyUnitsForTeam(team);
  }

  visibleEnemyBuildingsForTeam(team: number): readonly Entity[] {
    this.ensureEnemyLists(team);
    return this.queries.visibleEnemyBuildingsForTeam(team);
  }

  enemySummaryForTeam(team: number): TeamEnemySummary {
    this.ensureEnemyLists(team);
    return this.queries.enemySummaryForTeam(team);
  }

  /** Maintained index of structures whose construction has not started yet. */
  unstartedSitesView(): ReadonlySet<Entity> {
    return this.queries.unstartedSitesView();
  }

  isVisibleTo(player: number, e: Entity): boolean {
    return this.queries.isVisibleTo(player, e);
  }

  isEnemy(a: number, b: number): boolean {
    return this.queries.isEnemy(a, b);
  }

  /**
   * Validate placement without allocating a result object or footprint array.
   * Candidate searches use this; UI/commands call checkPlacement for the full
   * reason and cells.
   */
  canPlaceStructure(
    def: string | BuildingDef,
    anchor: number,
    player = -1,
    ignoreUnits = false,
  ): boolean {
    return typeof def === 'string'
      ? this.placement.canPlace(def, anchor, player, ignoreUnits)
      : this.placement.canPlaceDef(def, anchor, player, ignoreUnits);
  }

  /** Validate a building placement for the build ghost and commands. */
  checkPlacement(
    defId: string,
    anchor: number,
    player = -1,
    ignoreUnits = false,
  ): PlacementResult {
    return this.placement.check(defId, anchor, player, ignoreUnits);
  }

  /** Main fixed-tick simulation step. External commands must all belong to this tick. */
  step(commands: PlayerCommand[] = []): void {
    if (this.gameOver) return;
    this.tick++;

    for (const p of this.players) {
      p.massSpentTick = 0;
      p.energySpentTick = 0;
      p.upkeepEnergy = 0;
    }
    this.updateEconomy(TICK_DT);
    if (this.tick % VISION_INTERVAL === 0 || this.tick === 1) this.updateVisibility();

    const buckets = this.commandBuckets;
    for (const bucket of buckets) bucket.length = 0;
    const botCommandPool = this.botCommandPool;
    let botCommandCount = 0;
    for (const p of this.players) {
      if (p.isBot && p.bot && !p.defeated && p.bot.nextThinkAt <= this.tick) {
        const cmds = p.bot.think(this);
        const bucket = buckets[p.id];
        for (const cmd of cmds) {
          let entry = botCommandPool[botCommandCount];
          if (entry) {
            entry.player = p.id;
            entry.cmd = cmd;
          } else {
            entry = { player: p.id, cmd };
            botCommandPool.push(entry);
          }
          botCommandCount++;
          bucket?.push(entry);
        }
      }
    }
    for (const entry of commands) buckets[entry.player]?.push(entry);
    this.departingUnits.clear();
    for (const bucket of buckets) {
      for (const entry of bucket) {
        const cmd = entry.cmd;
        if (cmd.t === 'move' || cmd.t === 'patrol') {
          if (cmd.cell < 0 || cmd.cell >= this.map.cellCount) continue;
          const limit = Math.min(cmd.units.length, 256);
          for (let i = 0; i < limit; i++) {
            const entity = cmd.units[i]!;
            const unit = this.ecs.get(entity, UnitC);
            if (
              !unit ||
              unit.player !== entry.player ||
              unit.transport !== 0
            ) {
              continue;
            }
            if (cmd.queue === true) {
              if (unit.cell !== cmd.cell && unit.orders.length === 0) {
                this.departingUnits.add(entity);
              }
            } else if (unit.cell === cmd.cell) {
              this.departingUnits.delete(entity);
            } else {
              this.departingUnits.add(entity);
            }
          }
          continue;
        }
        // Sanitized/network commands omit `queue` when it is false. Any later
        // replacement order therefore cancels a departure advertised earlier;
        // a queued order preserves it.
        const replaces =
          cmd.t === 'stop' ||
          ((cmd.t === 'attack' ||
            cmd.t === 'build' ||
            cmd.t === 'assist' ||
            cmd.t === 'repair' ||
            cmd.t === 'load' ||
            cmd.t === 'unload') &&
            cmd.queue !== true);
        if (!replaces) continue;
        switch (cmd.t) {
          case 'stop':
            for (let i = 0; i < Math.min(cmd.units.length, 256); i++) {
              this.departingUnits.delete(cmd.units[i]!);
            }
            break;
          case 'attack':
            for (let i = 0; i < Math.min(cmd.units.length, 256); i++) {
              this.departingUnits.delete(cmd.units[i]!);
            }
            break;
          case 'build':
            for (let i = 0; i < Math.min(cmd.builders.length, 256); i++) {
              this.departingUnits.delete(cmd.builders[i]!);
            }
            break;
          case 'assist':
          case 'repair':
            for (let i = 0; i < Math.min(cmd.builders.length, 256); i++) {
              this.departingUnits.delete(cmd.builders[i]!);
            }
            break;
          case 'load':
            for (let i = 0; i < Math.min(cmd.transports.length, 32); i++) {
              this.departingUnits.delete(cmd.transports[i]!);
            }
            break;
          case 'unload':
            for (let i = 0; i < Math.min(cmd.transports.length, 32); i++) {
              this.departingUnits.delete(cmd.transports[i]!);
            }
            break;
          default:
            break;
        }
      }
      for (const entry of bucket) {
        const p = this.players[entry.player];
        if (!p || p.defeated) continue;
        this.applyCommand(p, entry.cmd);
      }
    }

    if (this.unstartedSites.size > 0 && (this.plansDirty || this.tick % 30 === 0)) {
      this.pruneUnstartedSites();
      this.plansDirty = false;
    }
    this.processPathQueue();
    this.updateUnits(TICK_DT);
    this.prepareAssists();
    this.applyWork(TICK_DT);
    this.updateBuildings(TICK_DT);
    this.updateProjectiles(TICK_DT);
    this.updateShields(TICK_DT);
    this.cleanupDead();
    this.checkDefeat();

    for (const p of this.players) {
      const a = Math.min(1, TICK_DT / 0.5);
      const massRate = p.massSpentTick / TICK_DT;
      const energyRate = p.energySpentTick / TICK_DT + p.upkeepEnergy;
      p.massDrain += (massRate - p.massDrain) * a;
      p.energyDrain += (energyRate - p.energyDrain) * a;
      if (p.massDrain < 0.02) p.massDrain = 0;
      if (p.energyDrain < 0.02) p.energyDrain = 0;
    }

    if (this.checksumsEnabled && this.tick % 30 === 0) {
      const hash = this.checksum();
      this.lastChecksum = hash;
      this.checksumHistory.push({ tick: this.tick, hash });
      if (this.checksumHistory.length > 40) this.checksumHistory.shift();
    }
  }

  // ── Economy ──────────────────────────────────────────────────────────────

  private updateEconomy(dt: number): void {
    this.economy.update(this.players, dt, this.onLowPowerChange);
  }

  private syncProductionBuilding(e: Entity, b: BuildingComp): void {
    if (b.active && b.queue.length > 0) this.productionBuildings.add(e);
    else this.productionBuildings.delete(e);
  }

  private refundProduction(player: PlayerState, item: ProductionItem): void {
    const def = UNIT_DEFS[item.defId];
    if (!def) return;
    const progress = clamp(item.progress, 0, 1);
    // Refunds are income and respect the same storage ceilings as extractors;
    // any portion that does not fit is discarded rather than bypassing caps.
    player.mass = Math.min(player.massCap, player.mass + def.cost.mass * progress);
    player.energy = Math.min(player.energyCap, player.energy + def.cost.energy * progress);
  }

  private markRadarDirtyForOwner(owner: number): void {
    const team = this.players[owner]?.team;
    if (team !== undefined) this.teamRadarDirty.add(team);
  }

  // ── Commands ─────────────────────────────────────────────────────────────

  private applyCommand(player: PlayerState, cmd: Command): void {
    if (
      cmd.t === 'stop' ||
      cmd.t === 'build' ||
      cmd.t === 'assist' ||
      cmd.t === 'repair' ||
      cmd.t === 'selfDestruct'
    ) {
      this.plansDirty = true;
    }
    switch (cmd.t) {
      case 'move': {
        const units = this.ownUnits(player.id, cmd.units);
        if (!units.length || !this.map.inBounds(this.map.colOf(cmd.cell), this.map.rowOf(cmd.cell)))
          return;
        this.issueGroupMove(units, cmd.cell, cmd.attackMove ? 'attackMove' : 'move', !!cmd.queue);
        break;
      }
      case 'patrol': {
        const units = this.ownUnits(player.id, cmd.units);
        if (
          !units.length ||
          cmd.cell < 0 ||
          cmd.cell >= this.map.cellCount ||
          !this.map.inBounds(this.map.colOf(cmd.cell), this.map.rowOf(cmd.cell))
        ) {
          return;
        }
        if (!cmd.queue) this.releaseFormationClaimsForUnits(units);
        const slots = this.slotsForGroup(units, cmd.cell);
        for (const e of units) {
          const u = this.ecs.get(e, UnitC);
          if (!u) continue;
          const slot = this.sanitizedMoveGoal(e, u, slots.get(e) ?? cmd.cell);
          const accepted = this.setOrder(
            e,
            u,
            {
              kind: 'patrol',
              cell: slot,
              target: 0,
              origin: u.cell,
            },
            !!cmd.queue,
          );
          if (accepted) this.claimFormationCell(u.domain, slot, e);
        }
        break;
      }
      case 'attack': {
        const units = this.ownUnits(player.id, cmd.units);
        const target = cmd.target;
        if (!this.validEnemyTarget(player.id, target)) return;
        const targetDomain = this.targetDomain(target);
        if (targetDomain === undefined) return;
        let ordered = false;
        for (const e of units) {
          const u = this.ecs.get(e, UnitC);
          if (!u || !this.unitCanTargetDomain(u, targetDomain)) continue;
          const accepted = this.setOrder(
            e,
            u,
            {
              kind: 'attack',
              cell: this.getCell(target),
              target,
              origin: u.cell,
            },
            !!cmd.queue,
          );
          if (!accepted) continue;
          u.target = target;
          ordered = true;
        }
        if (!ordered) return;
        break;
      }
      case 'stop': {
        const units = this.ownUnits(player.id, cmd.units);
        this.releaseFormationClaimsForUnits(units);
        for (const e of units) {
          const u = this.ecs.get(e, UnitC);
          if (!u) continue;
          u.orders = [];
          u.path = EMPTY_PATH;
          u.pathIndex = 0;
          u.awaitingPath = false;
          u.target = 0;
          u.repathTimer = 0;
          u.moveAdvance = 1;
          this.settleActiveStep(e, u);
          this.snapPreviousTransform(e);
          this.activeWorkers.delete(e);
          if (u.def.weapons.length === 0 && u.toCell < 0 && !u.def.passiveRegen) {
            this.activeSupport.delete(e);
          }
        }
        break;
      }
      case 'selfDestruct': {
        for (const e of this.ownBuildings(player.id, cmd.buildings)) {
          const h = this.ecs.get(e, HealthC);
          if (h) h.lastAttacker = -1;
          this.removeBuilding(e);
        }
        break;
      }
      case 'toggleWork': {
        for (const e of this.ownUnits(player.id, cmd.units ?? [])) {
          const u = this.ecs.get(e, UnitC);
          if (!u?.canBuild) continue;
          u.workPaused = !u.workPaused;
          if (u.workPaused) {
            u.path = EMPTY_PATH;
            u.pathIndex = 0;
            u.awaitingPath = false;
            u.repathTimer = 0;
            u.waitTimer = 0;
            u.stuckTime = 0;
            this.settleActiveStep(e, u);
          }
        }
        for (const e of this.ownBuildings(player.id, cmd.buildings ?? [])) {
          const b = this.ecs.get(e, BuildingC);
          // Only unfinished sites and production facilities have meaningful
          // work to pause; toggling an operational turret must be a no-op.
          if (b && (!b.active || b.def.production)) b.paused = !b.paused;
        }
        break;
      }
      case 'build': {
        const def = BUILDING_DEFS[cmd.defId];
        if (!def) return;
        const builders = this.ownUnits(player.id, cmd.builders).filter((e) => {
          const u = this.ecs.get(e, UnitC);
          return (
            !!u?.canBuild &&
            builderCanConstruct(def, u.builderTier ?? 1, u.def.domain) &&
            // A builder whose order queue is full cannot take the site order;
            // drop it before the site entity is created so a plan is never
            // left unassigned and pruned later.
            (!cmd.queue || (u.orders.length ?? 0) < MAX_QUEUED_ORDERS)
          );
        });
        if (!builders.length) return;
        let existing = this.buildingAt[cmd.cell]!;
        let existingBuilding = existing ? this.ecs.get(existing, BuildingC) : undefined;
        if (
          !existingBuilding ||
          existingBuilding.player !== player.id ||
          existingBuilding.defId !== def.id ||
          existingBuilding.active
        ) {
          for (const site of this.unstartedSites) {
            const plan = this.ecs.get(site, BuildingC);
            if (
              plan &&
              plan.player === player.id &&
              plan.defId === def.id &&
              plan.anchor === cmd.cell &&
              !plan.started
            ) {
              existing = site;
              existingBuilding = plan;
              break;
            }
          }
        }
        if (
          existingBuilding &&
          existingBuilding.player === player.id &&
          existingBuilding.defId === def.id &&
          !existingBuilding.active
        ) {
          // A split build command for the same site must join it instead of
          // creating a duplicate. The first chunk creates the site; later
          // chunks assist it.
          for (const e of builders) {
            const u = this.ecs.get(e, UnitC);
            if (!u) continue;
            this.setOrder(
              e,
              u,
              {
                kind: 'assist',
                cell: cmd.cell,
                target: existing,
                origin: u.cell,
              },
              !!cmd.queue,
            );
          }
          return;
        }
        const site = this.createBuilding(
          player.id,
          def.id,
          cmd.cell,
          false,
          cmd.ignoreUnits === true,
        );
        if (!site) return;
        for (const e of builders) {
          const u = this.ecs.get(e, UnitC);
          if (!u) continue;
          this.setOrder(
            e,
            u,
            {
              kind: 'build',
              cell: cmd.cell,
              target: site,
              origin: u.cell,
            },
            !!cmd.queue,
          );
        }
        break;
      }
      case 'assist': {
        const builders = this.ownUnits(player.id, cmd.builders).filter(
          (e) => e !== cmd.target && this.ecs.get(e, UnitC)?.canBuild,
        );
        if (!builders.length) return;
        if (this.getOwner(cmd.target) !== player.id) return;
        const targetBuilding = this.ecs.get(cmd.target, BuildingC);
        const targetUnit = this.ecs.get(cmd.target, UnitC);
        let kind: 'assist' | 'repair' = 'assist';
        let workTarget = cmd.target;
        const follow = targetUnit?.canBuild ? cmd.target : 0;
        if (!targetBuilding) {
          if (!targetUnit?.canBuild) return;
          this.builderResolutionSeen.begin();
          const resolved = this.resolveBuilderWork(cmd.target, this.builderResolutionSeen);
          if (resolved) {
            kind = resolved.kind;
            workTarget = resolved.target;
          }
        }
        const targetCell = this.getCell(workTarget);
        if (targetCell < 0) return;
        const workBuilding = this.ecs.get(workTarget, BuildingC);
        const eligible = workBuilding
          ? builders.filter((e) => this.builderCanWorkOnBuilding(e, workTarget))
          : builders;
        if (!eligible.length) return;
        for (const e of eligible) {
          const u = this.ecs.get(e, UnitC);
          if (!u) continue;
          this.setOrder(
            e,
            u,
            {
              kind,
              cell: targetCell,
              target: workTarget,
              origin: u.cell,
              ...(follow ? { follow } : {}),
            },
            !!cmd.queue,
          );
        }
        break;
      }
      case 'repair': {
        const builders = this.ownUnits(player.id, cmd.builders).filter(
          (e) => this.ecs.get(e, UnitC)?.canBuild,
        );
        if (!builders.length) return;
        const owner = this.getOwner(cmd.target);
        if (owner !== player.id) return;
        const targetCell = this.getCell(cmd.target);
        if (targetCell < 0) return;
        const targetBuilding = this.ecs.get(cmd.target, BuildingC);
        const targetUnit = this.ecs.get(cmd.target, UnitC);
        if (!targetBuilding && !targetUnit) return;
        if (targetUnit?.transport) return;
        const kind = targetBuilding && !targetBuilding.active ? 'assist' : 'repair';
        // Building construction/repair has a definition/tier gate; unit repair
        // is available to any constructor.
        const eligible = targetBuilding
          ? builders.filter((e) => this.builderCanWorkOnBuilding(e, cmd.target))
          : builders;
        if (!eligible.length) return;
        for (const e of eligible) {
          const u = this.ecs.get(e, UnitC);
          if (!u) continue;
          this.setOrder(
            e,
            u,
            {
              kind,
              cell: targetCell,
              target: cmd.target,
              origin: u.cell,
            },
            !!cmd.queue,
          );
        }
        break;
      }
      case 'load': {
        const transports = this.ownUnits(player.id, cmd.transports).filter(
          (e) => (this.ecs.get(e, UnitC)?.def.transportCapacity ?? 0) > 0,
        );
        const candidates = this.ownUnits(player.id, cmd.units).filter((e) => {
          const u = this.ecs.get(e, UnitC);
          return !!u && this.canBeLoaded(u, e);
        });
        if (!transports.length || !candidates.length) return;
        const selectedTransports = new Set(transports);
        if (!cmd.queue) {
          for (const e of transports) {
            const transport = this.ecs.get(e, UnitC);
            if (transport) this.clearLoadOrders(transport);
          }
        }
        const assigned = cmd.queue
          ? this.pendingLoadCargo(player.id)
          : this.pendingLoadCargo(player.id, selectedTransports);
        for (const e of transports) {
          const transport = this.ecs.get(e, UnitC);
          if (!transport) continue;
          let used =
            this.transportUsedSlots(transport) +
            (cmd.queue ? this.pendingLoadSlots(transport) : 0);
          let first = !cmd.queue;
          for (const cargoEntity of candidates) {
            if (assigned.has(cargoEntity)) continue;
            const cargo = this.ecs.get(cargoEntity, UnitC);
            if (!cargo) continue;
            const slots = cargo.def.transportSlots ?? 1;
            if (used + slots > (transport.def.transportCapacity ?? 0)) continue;
            if (!first && transport.orders.length >= MAX_QUEUED_ORDERS) break;
            assigned.add(cargoEntity);
            used += slots;
            this.setOrder(
              e,
              transport,
              {
                kind: 'load',
                cell: cargo.cell,
                target: cargoEntity,
                origin: transport.cell,
              },
              !first,
            );
            first = false;
          }
        }
        break;
      }
      case 'unload': {
        const transports = this.ownUnits(player.id, cmd.transports).filter(
          (e) => (this.ecs.get(e, UnitC)?.cargo.length ?? 0) > 0,
        );
        if (
          !transports.length ||
          cmd.cell < 0 ||
          cmd.cell >= this.map.cellCount ||
          !this.map.isGroundPassable(cmd.cell)
        ) {
          return;
        }
        for (const e of transports) {
          const u = this.ecs.get(e, UnitC);
          if (!u) continue;
          this.setOrder(
            e,
            u,
            {
              kind: 'unload',
              cell: cmd.cell,
              target: 0,
              origin: u.cell,
            },
            !!cmd.queue,
          );
        }
        break;
      }
      case 'produce': {
        const def = UNIT_DEFS[cmd.defId];
        if (!def) return;
        const rawCount =
          typeof cmd.count === 'number' && Number.isFinite(cmd.count)
            ? Math.floor(cmd.count)
            : 1;
        const count = clamp(rawCount, 1, 10);
        for (const e of this.ownBuildings(player.id, cmd.buildings)) {
          const b = this.ecs.get(e, BuildingC);
          if (!b || !b.active) continue;
          const bdef = b.def;
          if (!bdef?.production?.units.includes(def.id)) continue;
          const accepted = Math.min(count, MAX_PRODUCTION_QUEUE - b.queue.length);
          if (accepted <= 0) continue;
          for (let i = 0; i < accepted; i++) {
            b.queue.push({ defId: def.id, progress: 0 });
          }
          this.syncProductionBuilding(e, b);
        }
        break;
      }
      case 'cancelProduction': {
        const e = cmd.building;
        if (this.getOwner(e) !== player.id) return;
        const b = this.ecs.get(e, BuildingC);
        if (!b) return;
        if (cmd.index >= 0 && cmd.index < b.queue.length) {
          const [item] = b.queue.splice(cmd.index, 1);
          if (item) this.refundProduction(player, item);
          b.repeatCycle.length = 0;
          this.syncProductionBuilding(e, b);
        }
        break;
      }
      case 'clearProduction': {
        for (const e of this.ownBuildings(player.id, cmd.buildings)) {
          const b = this.ecs.get(e, BuildingC);
          if (!b) continue;
          for (const item of b.queue) this.refundProduction(player, item);
          b.queue.length = 0;
          b.repeatCycle.length = 0;
          this.syncProductionBuilding(e, b);
        }
        break;
      }
      case 'setRepeat': {
        for (const e of this.ownBuildings(player.id, cmd.buildings)) {
          const b = this.ecs.get(e, BuildingC);
          if (b) {
            b.repeat = !!cmd.enabled;
            if (!b.repeat) b.repeatCycle.length = 0;
          }
        }
        break;
      }
      case 'rally': {
        for (const e of this.ownBuildings(player.id, cmd.buildings)) {
          const b = this.ecs.get(e, BuildingC);
          if (!b) continue;
          if (this.map.inBounds(this.map.colOf(cmd.cell), this.map.rowOf(cmd.cell))) {
            b.rally = cmd.cell;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  private ownUnits(player: number, ids: Entity[]): Entity[] {
    if (!Array.isArray(ids)) return [];
    const seen = new Set<Entity>();
    const out: Entity[] = [];
    const limit = Math.min(ids.length, 256);
    for (let i = 0; i < limit; i++) {
      const e = ids[i]!;
      if (!Number.isInteger(e) || seen.has(e)) continue;
      const unit = this.ecs.get(e, UnitC);
      if (!unit || unit.player !== player || unit.transport !== 0) continue;
      seen.add(e);
      out.push(e);
    }
    return out;
  }

  private ownBuildings(player: number, ids: Entity[]): Entity[] {
    if (!Array.isArray(ids)) return [];
    const seen = new Set<Entity>();
    const out: Entity[] = [];
    const limit = Math.min(ids.length, 64);
    for (let i = 0; i < limit; i++) {
      const e = ids[i]!;
      if (!Number.isInteger(e) || seen.has(e)) continue;
      const building = this.ecs.get(e, BuildingC);
      if (!building || building.player !== player) continue;
      seen.add(e);
      out.push(e);
    }
    return out;
  }

  private validEnemyTarget(player: number, target: Entity, aliveKnown = false): boolean {
    if (!aliveKnown && !this.isAlive(target)) return false;
    const owner = this.getOwner(target);
    if (owner < 0 || owner === player) return false;
    if (!this.isEnemy(player, owner)) return false;
    if (this.players[owner]!.defeated) return false;
    const targetUnit = this.ecs.get(target, UnitC);
    if (targetUnit) {
      if (targetUnit.transport !== 0) return false;
      const visible = this.players[player]!.visible;
      for (const cell of targetUnit.cells) if (visible[cell] === 1) return true;
      return false;
    }
    const targetBuilding = this.ecs.get(target, BuildingC);
    if (!targetBuilding) return false;
    const visible = this.players[player]!.visible;
    for (const cell of targetBuilding.cells) if (visible[cell] === 1) return true;
    return false;
  }

  private formationTeam(entity: Entity): number {
    const unit = this.ecs.get(entity, UnitC);
    if (!unit || unit.player < 0) return 31;
    return (this.players[unit.player]?.team ?? -1) & 31;
  }

  private formationKey(cell: number, entity: Entity): number {
    return cell * 32 + this.formationTeam(entity);
  }

  private releaseFormationClaimCell(domain: DomainId, cell: number, e: Entity): void {
    const cells = this.formationCells[domain]!;
    const key = this.formationKey(cell, e);
    if (cells.get(key) !== e) return;
    cells.delete(key);
    const owned = this.formationOwners[domain]!.get(e);
    if (!owned) return;
    owned.delete(cell);
    if (owned.size === 0) this.formationOwners[domain]!.delete(e);
  }

  private releaseFormationClaimsFor(e: Entity): void {
    for (let domain = 0; domain < this.formationOwners.length; domain++) {
      const owned = this.formationOwners[domain]!.get(e);
      if (!owned) continue;
      const cells = this.formationCells[domain]!;
      for (const cell of owned) {
        if (cells.get(this.formationKey(cell, e)) === e) {
          cells.delete(this.formationKey(cell, e));
        }
      }
      this.formationOwners[domain]!.delete(e);
    }
  }

  private releaseFormationClaimsForUnits(units: Iterable<Entity>): void {
    for (const e of units) this.releaseFormationClaimsFor(e);
  }

  private claimFormationCell(domain: DomainId, cell: number, e: Entity): void {
    const cells = this.formationCells[domain]!;
    const key = this.formationKey(cell, e);
    const existing = cells.get(key);
    if (existing !== undefined && existing !== e) return;
    cells.set(key, e);
    const owners = this.formationOwners[domain]!;
    const owned = owners.get(e);
    if (owned) owned.add(cell);
    else owners.set(e, new Set([cell]));
  }

  private orderClaimsCell(order: Order): boolean {
    return order.kind === 'move' || order.kind === 'attackMove' || order.kind === 'patrol';
  }

  private slotsForGroup(units: Entity[], center: number): Map<Entity, number> {
    const result = new Map<Entity, number>();
    const unitStore = this.ecs.store(UnitC)!;
    const single = units.length === 1 ? unitStore[units[0]! & ENTITY_INDEX_MASK] : undefined;
    if (single) {
      result.set(units[0]!, center);
      return result;
    }
    const byDomain = new Map<DomainId, Entity[]>();
    for (const e of units) {
      const u = unitStore[e & ENTITY_INDEX_MASK];
      if (!u) continue;
      const arr = byDomain.get(u.domain) ?? [];
      arr.push(e);
      byDomain.set(u.domain, arr);
      result.set(e, center);
    }
    const selected = new Set(units);
    const cellCol = this.map.cellCol;
    const cellRow = this.map.cellRow;
    const cc = cellCol[center]!;
    const cr = cellRow[center]!;
    for (const [domain, list] of byDomain) {
      const used = new Set<number>();
      const claimed = this.formationCells[domain]!;
      const team = this.players[unitStore[list[0]! & ENTITY_INDEX_MASK]?.player ?? -1]?.team ?? -1;
      const claimKey = (cell: number): number => cell * 32 + (team & 31);
      const isFreeSlot = (cell: number): boolean => {
        if (used.has(cell) || claimed.has(claimKey(cell))) return false;
        if (domain === DOMAIN_GROUND) {
          if (!this.map.isGroundPassable(cell)) return false;
          const occ = this.groundAt[cell];
          const res = this.reservedGround[cell];
          if (occ !== 0 && !selected.has(occ!)) return false;
          if (res !== 0 && !selected.has(res!)) return false;
        } else if (domain === DOMAIN_WATER) {
          if (!this.map.isWaterPassable(cell)) return false;
          const occ = this.waterAt[cell];
          const res = this.reservedWater[cell];
          if (occ !== 0 && !selected.has(occ!)) return false;
          if (res !== 0 && !selected.has(res!)) return false;
        } else {
          const occ = this.airAt[cell];
          const res = this.reservedAir[cell];
          if (occ !== 0 && !selected.has(occ!)) return false;
          if (res !== 0 && !selected.has(res!)) return false;
        }
        if (domain !== DOMAIN_AIR && this.buildingAt[cell] !== 0) return false;
        used.add(cell);
        return true;
      };
      const slots = formationSlots(this.map, center, list.length, domain, isFreeSlot);
      const sorted = list.slice().sort((a, b) => {
        const ua = unitStore[a & ENTITY_INDEX_MASK]!;
        const ub = unitStore[b & ENTITY_INDEX_MASK]!;
        return (
          offsetDistance(cellCol[ua.cell]!, cellRow[ua.cell]!, cc, cr) -
            offsetDistance(cellCol[ub.cell]!, cellRow[ub.cell]!, cc, cr) || a - b
        );
      });
      // Greedy nearest-slot matching avoids the systematic crossing caused by
      // assigning slot N to the Nth unit in an unrelated sort order.
      const freeSlots = slots.slice();
      const freeCols = new Array<number>(slots.length);
      const freeRows = new Array<number>(slots.length);
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        freeCols[i] = cellCol[slot]!;
        freeRows[i] = cellRow[slot]!;
      }
      let freeCount = freeSlots.length;
      for (const e of sorted) {
        const u = unitStore[e & ENTITY_INDEX_MASK]!;
        const ucol = cellCol[u.cell]!;
        const urow = cellRow[u.cell]!;
        let best = -1;
        let bestD = Infinity;
        if (freeCount > 0) {
          best = 0;
          for (let i = 0; i < freeCount; i++) {
            const cell = freeSlots[i]!;
            const d = offsetDistance(ucol, urow, freeCols[i]!, freeRows[i]!);
            if (d < bestD || (d === bestD && cell < freeSlots[best]!)) {
              bestD = d;
              best = i;
            }
          }
        }
        let slot: number;
        if (best >= 0) {
          slot = freeSlots[best]!;
          freeCount--;
          freeSlots[best] = freeSlots[freeCount]!;
          freeCols[best] = freeCols[freeCount]!;
          freeRows[best] = freeRows[freeCount]!;
        } else {
          // formationSlots found fewer cells than units. Extend the search
          // outward and claim each fallback through isFreeSlot so displaced
          // units never share a destination.
          let fallback = -1;
          for (let radius = 1; radius <= 16 && fallback < 0; radius++) {
            this.map.forEachInRingCells(center, radius, (cell) => {
              if (fallback >= 0) return;
              if (isFreeSlot(cell)) fallback = cell;
            });
          }
          // With no free cell anywhere nearby, keeping the unit where it is
          // preserves one unit per goal; the requested center is already full.
          slot = fallback >= 0 ? fallback : u.cell;
        }
        result.set(e, slot);
      }
    }
    return result;
  }

  private friendlyUnitAt(goal: number, domain: DomainId, self: Entity): UnitComp | undefined {
    const occupancy =
      domain === DOMAIN_GROUND
        ? this.groundAt[goal]!
        : domain === DOMAIN_WATER
          ? this.waterAt[goal]!
          : this.airAt[goal]!;
    if (occupancy === 0 || occupancy === self) return undefined;
    const other = this.ecs.get(occupancy, UnitC);
    if (!other || other.domain !== domain || other.player < 0) return undefined;
    const selfPlayer = this.ecs.get(self, UnitC)?.player ?? -1;
    if (selfPlayer < 0 || this.players[selfPlayer]?.team !== this.players[other.player]?.team) {
      return undefined;
    }
    return other;
  }

  private sanitizedMoveGoal(e: Entity, u: UnitComp, goal: number): number {
    const claims = this.formationCells[u.domain]!;
    const owner = claims.get(this.formationKey(goal, e));
    if ((owner === undefined || owner === e) && this.cellFreeForMove(goal, u.domain, e)) {
      return goal;
    }
    const friendly = this.friendlyUnitAt(goal, u.domain, e);
    if (
      friendly &&
      (owner === undefined || owner === e) &&
      this.departingUnits.has(friendly.entity) &&
      !(u.def.passThroughVehicles && friendly.def.vehicle) &&
      offsetDistance(
        this.map.cellCol[u.cell]!,
        this.map.cellRow[u.cell]!,
        this.map.cellCol[goal]!,
        this.map.cellRow[goal]!,
      ) === 1
    ) {
      return goal;
    }
    let fallback = -1;
    let ownFallback = -1;
    for (let radius = 1; radius <= 16 && fallback < 0; radius++) {
      this.map.forEachInRingCells(goal, radius, (cell) => {
        if (fallback >= 0) return;
        if (cell === u.cell) {
          if (this.cellFreeForMove(cell, u.domain, e)) ownFallback = cell;
          return;
        }
        if (claims.has(this.formationKey(cell, e))) return;
        if (this.cellFreeForMove(cell, u.domain, e)) fallback = cell;
      });
    }
    if (fallback >= 0) return fallback;
    if (ownFallback >= 0) return u.cell;
    // A one-cell corridor may have no alternative cell; keep the requested
    // destination so the serialized friendly-swap movement can resolve it.
    if (owner !== undefined && owner !== e) return u.cell;
    return this.isOwnBodyInterior(u, goal) ? u.cell : goal;
  }

  private issueGroupMove(
    units: Entity[],
    cell: number,
    kind: 'move' | 'attackMove',
    queue: boolean,
  ): void {
    if (!queue) this.releaseFormationClaimsForUnits(units);
    const slots = this.slotsForGroup(units, cell);
    const mobile: Entity[] = [];
    let batchDomain = -1;
    let canFlow = !queue && units.length >= 8;
    for (const e of units) {
      const u = this.ecs.get(e, UnitC);
      if (!u) continue;
      if (u.domain === DOMAIN_AIR) continue;
      if (batchDomain < 0) batchDomain = u.domain;
      else if (u.domain !== batchDomain) canFlow = false;
      mobile.push(e);
    }
    // The flow-field fast path assigns orders only to surface units. If the
    // selection also contains aircraft, fall through so every unit is ordered.
    if (mobile.length !== units.length) canFlow = false;
    let passCount = 0;
    for (const e of mobile) {
      if (this.ecs.get(e, UnitC)?.def.passThroughVehicles) passCount++;
    }
    if (passCount > 0 && passCount < mobile.length) canFlow = false;
    const groupPassesVehicles =
      batchDomain === DOMAIN_GROUND && passCount > 0 && passCount === mobile.length;
    const flowLead = mobile[0];

    if (canFlow && batchDomain >= 0 && mobile.length >= 8) {
      const selected = new Set(mobile);
      const costs = this.groupPathCosts;
      costs.begin();
      const extraCost = (other: number): number => {
        let value = costs.lookup(other);
        if (value < 0) {
          const occ = batchDomain === DOMAIN_GROUND ? this.groundAt[other]! : this.waterAt[other]!;
          const reserved =
            batchDomain === DOMAIN_GROUND
              ? this.reservedGround[other]!
              : this.reservedWater[other]!;
          if (reserved !== 0 && !selected.has(reserved)) {
            value = 1;
          } else if (occ !== 0 && !selected.has(occ)) {
            value =
              groupPassesVehicles &&
              flowLead !== undefined &&
              this.isPassableVehicle(occ, batchDomain, flowLead)
                ? 2
                : 1;
          } else {
            value = 0;
          }
          costs.set(other, value as 0 | 1 | 2);
        }
        return value === 1 ? 30 : value === 2 ? 4 : 0;
      };
      const starts = new Array<number>(mobile.length);
      for (let i = 0; i < mobile.length; i++) {
        starts[i] = this.ecs.get(mobile[i]!, UnitC)!.cell;
      }
      const goalSet = new Set<number>();
      const goals: number[] = [];
      for (const e of mobile) {
        const goal = slots.get(e) ?? cell;
        if (goalSet.has(goal)) continue;
        if (
          batchDomain === DOMAIN_GROUND
            ? !this.map.isGroundPassable(goal)
            : !this.map.isWaterPassable(goal)
        ) {
          continue;
        }
        goalSet.add(goal);
        goals.push(goal);
      }
      if (goals.length) {
        const paths = this.pathfinder.findManyFromGoals(
          starts,
          goals,
          batchDomain,
          extraCost,
          GROUP_PATH_EXPANSION_LIMIT,
        );
        let allFound = true;
        const destinations = new Set<number>();
        for (let i = 0; i < mobile.length; i++) {
          const path = paths[i];
          const u = this.ecs.get(mobile[i]!, UnitC);
          if (!path || !u) {
            allFound = false;
            break;
          }
          if (path.some((cell) => this.isOwnBodyInterior(u, cell))) {
            allFound = false;
            break;
          }
          const destination = path.length ? path[path.length - 1] : u.cell;
          if (!goalSet.has(destination!)) {
            allFound = false;
            break;
          }
          destinations.add(destination!);
        }
        // A shared flow field may let several starts reach the same nearest
        // goal. Accept it when every unit reaches a distinct formation slot;
        // otherwise fall back to individually assigned paths.
        if (allFound && destinations.size === mobile.length) {
          for (let i = 0; i < mobile.length; i++) {
            const e = mobile[i]!;
            const u = this.ecs.get(e, UnitC);
            const path = paths[i]!;
            if (!u) continue;
            const destination = path.length ? path[path.length - 1]! : u.cell;
            this.setOrder(
              e,
              u,
              {
                kind,
                cell: destination,
                target: 0,
                origin: u.cell,
              },
              false,
            );
            this.claimFormationCell(u.domain, destination, e);
            // A unit already mid-step must plan the new route from the cell it
            // will actually occupy; setOrder left the path empty, so the next
            // update requests a route after the segment completes.
            if (u.toCell < 0) {
              u.path = path;
              u.pathIndex = 0;
            }
          }
          return;
        }
      }
    }

    for (const e of units) {
      const u = this.ecs.get(e, UnitC);
      if (!u) continue;
      let goal = slots.get(e) ?? cell;
      if (goal === undefined) goal = cell;
      goal = this.sanitizedMoveGoal(e, u, goal);
      const accepted = this.setOrder(
        e,
        u,
        {
          kind,
          cell: goal,
          target: 0,
          origin: u.cell,
        },
        queue,
      );
      if (accepted) this.claimFormationCell(u.domain, goal, e);
    }
  }

  private setOrder(e: Entity, u: UnitComp, order: Order, queue: boolean): boolean {
    if (!this.ecs.isAlive(e)) return false;
    u.sleeping = false;
    if (u.def.weapons.length === 0) this.activeSupport.add(e);
    const workerOrder =
      order.kind === 'build' || order.kind === 'assist' || order.kind === 'repair';
    if (queue && u.orders.length) {
      if (u.orders.length >= MAX_QUEUED_ORDERS) return false;
      u.orders.push(order);
      if (workerOrder) this.activeWorkers.add(e);
      return true;
    }
    this.releaseFormationClaimsFor(e);
    if (workerOrder) this.activeWorkers.add(e);
    else this.activeWorkers.delete(e);
    u.orders = [order];
    u.path = EMPTY_PATH;
    u.pathIndex = 0;
    u.awaitingPath = false;
    u.pathFailures = 0;
    u.repathTimer = 0;
    u.waitTimer = 0;
    u.moveAdvance = 1;
    u.target = order.kind === 'attack' && order.target ? order.target : 0;
    // Paths are requested lazily by movement, one tick later; this keeps
    // command bursts (e.g. 100-unit group orders) cheap and deterministic.
    return true;
  }

  private targetDomain(e: Entity): DomainId | undefined {
    const unit = this.ecs.getUnchecked(e, UnitC);
    if (unit) return unit.domain;
    const building = this.ecs.getUnchecked(e, BuildingC);
    if (!building) return undefined;
    return building.terrain === 'water' ? DOMAIN_WATER : DOMAIN_GROUND;
  }

  private unitCanTargetDomain(u: UnitComp, domain: DomainId): boolean {
    const bit = 1 << domain;
    if (u.def.targetMask !== undefined) return (u.def.targetMask & bit) !== 0;
    return u.def.weapons.some((weapon) => ((weapon.targetMask ?? 0) & bit) !== 0);
  }

  private snapPreviousTransform(e: Entity): void {
    const tr = this.ecs.getUnchecked(e, TransformC);
    if (!tr) return;
    tr.px = tr.x;
    tr.py = tr.y;
    tr.pz = tr.z;
    tr.pyaw = tr.yaw;
    tr.pturretYaw = tr.turretYaw;
  }

  private hasWorkerOrder(u: UnitComp): boolean {
    return u.orders.some(
      (order) =>
        order.kind === 'build' || order.kind === 'assist' || order.kind === 'repair',
    );
  }

  private refreshWorkerActivity(e: Entity, u: UnitComp): void {
    if (this.hasWorkerOrder(u)) this.activeWorkers.add(e);
    else this.activeWorkers.delete(e);
  }

  private finishOrder(u: UnitComp): void {
    this.snapPreviousTransform(u.entity);
    this.plansDirty = true;
    const current = u.orders[0];
    if (
      current &&
      !u.orders.some(
        (order, index) =>
          index > 0 && this.orderClaimsCell(order) && order.cell === current.cell,
      )
    ) {
      this.releaseFormationClaimCell(u.domain, current.cell, u.entity);
    }
    u.orders.shift();
    u.path = EMPTY_PATH;
    u.pathIndex = 0;
    u.awaitingPath = false;
    u.pathFailures = 0;
    u.target = 0;
    u.repathTimer = 0;
    u.waitTimer = 0;
    u.moveAdvance = 1;
    const next = u.orders[0];
    if (next?.kind === 'patrol') next.origin = u.cell;
    let hasWorkerOrder = false;
    for (const queued of u.orders) {
      if (queued.kind === 'build' || queued.kind === 'assist' || queued.kind === 'repair') {
        hasWorkerOrder = true;
        break;
      }
    }
    if (hasWorkerOrder) this.activeWorkers.add(u.entity);
    else this.activeWorkers.delete(u.entity);
    if (
      u.def.weapons.length === 0 &&
      u.orders.length === 0 &&
      u.toCell < 0 &&
      !u.def.passiveRegen
    ) {
      this.activeSupport.delete(u.entity);
    }
  }

  // ── Path requests ────────────────────────────────────────────────────────

  private invalidateFailedPaths(): void {
    // A distant blocker may be why a cached search failed; open routes are
    // rare enough that a full failed-path clear is cheaper than stale failures.
    this.pathPlanner.invalidateFailed();
  }

  private requestOrderPath(e: Entity, u: UnitComp, order: Order): void {
    this.pathPlanner.request(e, u, order);
  }

  private processPathQueue(): void {
    this.pathPlanner.process();
  }

  private failPath(u: UnitComp, order: Order): void {
    u.awaitingPath = false;
    u.pathFailures++;
    if (order.kind === 'build' || order.kind === 'assist' || order.kind === 'repair') {
      // A construction order is a commitment under congestion, but an
      // unreachable footprint must not block the rest of a queue forever.
      if (u.pathFailures >= 12) {
        this.finishOrder(u);
        return;
      }
      u.repathTimer = Math.min(3, 0.6 + u.pathFailures * 0.35);
      return;
    }
    u.repathTimer = 0.8;
    if (
      u.pathFailures >= 3 &&
      (order.kind === 'move' ||
        order.kind === 'attackMove' ||
        order.kind === 'patrol' ||
        order.kind === 'load' ||
        order.kind === 'unload')
    ) {
      this.finishOrder(u);
      return;
    }
    if (order.kind === 'attack' && u.pathFailures >= 12) this.finishOrder(u);
  }

  /** If a followed constructor has started work, join it immediately. */
  private retargetFollowWork(u: UnitComp, order: Order, self: Entity): void {
    if (!order.follow) return;
    this.builderResolutionSeen.begin();
    const resolved = this.resolveBuilderWork(order.follow, this.builderResolutionSeen);
    if (!resolved || resolved.target === order.target || resolved.target === self) return;
    if (!this.builderCanWorkOnBuilding(self, resolved.target)) return;
    order.kind = resolved.kind;
    order.target = resolved.target;
    order.cell = this.getCell(resolved.target);
    u.path = EMPTY_PATH;
    u.pathIndex = 0;
    u.awaitingPath = false;
    u.pathFailures = 0;
    u.repathTimer = 0;
  }

  /** Resume following the constructor named by a right-click assist order. */
  private returnToFollow(u: UnitComp, order: Order): boolean {
    const follow = order.follow;
    if (!follow || !this.isAlive(follow)) return false;
    const target = this.ecs.get(follow, UnitC);
    if (!target?.canBuild) return false;
    if (order.target === follow && order.kind === 'assist') return true;
    order.kind = 'assist';
    order.target = follow;
    order.cell = target.cell;
    u.path = EMPTY_PATH;
    u.pathIndex = 0;
    u.awaitingPath = false;
    u.pathFailures = 0;
    u.repathTimer = 0;
    u.waitTimer = 0;
    return true;
  }

  private pathGoalsFor(e: Entity, u: UnitComp, order: Order): number[] {
    return this.approachCells(e, u, order);
  }

  private approachCells(e: Entity, u: UnitComp, order: Order): number[] {
    const target = order.target;
    if (!this.isAlive(target)) return [];
    const building = this.ecs.get(target, BuildingC);
    const unit = this.ecs.get(target, UnitC);
    const options =
      order.kind === 'attack'
        ? (() => {
            const targetTr = this.ecs.get(target, TransformC);
            const targetDomain = unit
              ? unit.domain
              : building?.terrain === 'water'
                ? DOMAIN_WATER
                : DOMAIN_GROUND;
            const targetDomainBit = 1 << targetDomain;
            const targetX = targetTr?.x ?? 0;
            const targetZ = targetTr?.z ?? 0;
            const weapons = u.def.weapons;
            const maxRange =
              u.def.maxWeaponRange ??
              Math.max(0, ...weapons.map((weapon) => weapon.range));
            return {
              radius: Math.min(128, metersToHexes(maxRange) + 1),
              accept: (cell: number): boolean => {
                if (!targetTr) return false;
                const dx = targetX - this.map.centerX(cell);
                const dz = targetZ - this.map.centerZ(cell);
                const dist2 = dx * dx + dz * dz;
                return weapons.some((weapon) =>
                  this.weaponReaches(weapon, targetDomainBit, dist2),
                );
              },
            };
          })()
        : undefined;
    if (building) {
      return this.approachSearch.collect(e, u, order, { cells: building.cells }, options);
    }
    if (unit) {
      return this.approachSearch.collect(e, u, order, { cell: unit.cell }, options);
    }
    return [];
  }

  private pathCellValue(
    cell: number,
    domain: DomainId,
    e: Entity,
    u: UnitComp,
  ): 0 | 1 | 2 {
    const occ =
      domain === DOMAIN_GROUND
        ? this.groundAt[cell]!
        : domain === DOMAIN_WATER
          ? this.waterAt[cell]!
          : this.airAt[cell]!;
    const reserved =
      domain === DOMAIN_GROUND
        ? this.reservedGround[cell]!
        : domain === DOMAIN_WATER
          ? this.reservedWater[cell]!
          : this.reservedAir[cell]!;
    let value: 0 | 1 | 2 = 0;
    const other = occ !== 0 && occ !== e ? occ : 0;
    if (other !== 0) {
      const vehiclePassable = this.isPassableVehicle(other, domain, e, u, u.player);
      if (vehiclePassable) value = 2;
      else if (!this.canPassFriendly(other, domain, e, cell, u, u.player, false)) value = 1;
    } else if (occ === e && cell !== u.cell) {
      if (this.isOwnBodyInterior(u, cell)) value = 1;
    }
    if (value === 0 && reserved !== 0 && reserved !== e) value = 1;
    return value;
  }

  private isPassableVehicle(
    blocker: Entity,
    domain: DomainId,
    self: Entity,
    selfUnit: UnitComp | undefined = this.ecs.get(self, UnitC),
    selfPlayer = selfUnit?.player ?? -1,
  ): boolean {
    if (domain !== DOMAIN_GROUND || blocker === 0 || blocker === self) return false;
    if (!this.ecs.isAlive(blocker)) return false;
    const other = this.ecs.get(blocker, UnitC);
    const health = this.ecs.get(blocker, HealthC);
    if (
      !selfUnit?.def.passThroughVehicles ||
      !other?.def.vehicle ||
      !health ||
      health.hp <= 0 ||
      other.transport !== 0
    ) {
      return false;
    }
    return (
      selfPlayer >= 0 &&
      other.player >= 0 &&
      this.players[selfPlayer]?.team === this.players[other.player]?.team
    );
  }

  /**
   * Friendly units already moving out of a cell can be passed one at a time.
   * Pathfinding supplies the requester's unit/owner and the already-computed
   * vehicle verdict, so one neighbour test does not repeat the same lookups.
   */
  private canPassFriendly(
    blocker: Entity,
    domain: DomainId,
    self: Entity,
    blockedCell: number,
    selfUnit: UnitComp | undefined = this.ecs.get(self, UnitC),
    selfPlayer = selfUnit?.player ?? -1,
    vehiclePassable?: boolean,
  ): boolean {
    if (domain === DOMAIN_AIR) return false;
    if (blocker === 0 || blocker === self) return false;
    if (!this.ecs.isAlive(blocker)) return false;
    const other = this.ecs.get(blocker, UnitC);
    const health = this.ecs.get(blocker, HealthC);
    if (!other || !health || health.hp <= 0 || other.domain !== domain) return false;
    const b = other.player;
    if (selfPlayer < 0 || b < 0) return false;
    if (this.players[selfPlayer]?.team !== this.players[b]?.team) return false;
    if (vehiclePassable ?? this.isPassableVehicle(blocker, domain, self, selfUnit, selfPlayer)) {
      return true;
    }
    if (other.toCell >= 0) {
      // A held final step has not vacated yet; only a mover that can still
      // complete this tick opens its current cell.
      if (other.moveT >= 1) return false;
      // A single-cell mover vacates its current cell, but a multi-cell mover's
      // head becomes its tail. Its whole footprint therefore remains solid
      // until the move completes; don't create overlapping tail cells.
      return other.cells.length <= 1 && blockedCell !== other.toCell;
    }
    // Head-on swap deadlock: both units can be stationary and each waiting on
    // the other's cell. If this unit is the blocker's next path cell, allow one
    // side to start the swap; reservations then serialize the actual pass.
    // Multi-cell footprints cannot swap anchors because both old heads remain
    // occupied as tails after the move.
    if (!selfUnit) return false;
    if (selfUnit.cells.length > 1 || other.cells.length > 1) return false;
    // Serialize head-on swaps: only the lower entity ID enters first. The
    // other waits one beat, so one mover has already reserved and vacated the
    // contested cell before the second starts. Also require the blocker's
    // destination to be available now; otherwise a third reservation can
    // strand the blocker and admit an overlapping arrival.
    if (self >= blocker) return false;
    if (other.path[other.pathIndex] !== selfUnit.cell) return false;
    return this.cellFreeForMove(selfUnit.cell, domain, self, false, true);
  }

  private cellFreeForMove(
    cell: number,
    domain: DomainId,
    self: Entity,
    allowPassing = false,
    knownInBounds = false,
  ): boolean {
    if (!knownInBounds && (cell < 0 || cell >= this.map.cellCount)) return false;
    const selfUnit = this.ecs.get(self, UnitC);
    if (selfUnit && cell !== selfUnit.cell && this.isOwnBodyInterior(selfUnit, cell)) {
      return false;
    }
    if (domain !== DOMAIN_AIR) {
      const building = this.buildingAt[cell];
      if (building !== 0) {
        const b = this.ecs.get(building!, BuildingC);
        if (!b || b.started) return false;
      }
    }
    if (domain === DOMAIN_GROUND) {
      if (!this.map.isGroundPassable(cell)) return false;
      const occ = this.groundAt[cell];
      const res = this.reservedGround[cell];
      if (occ !== 0 && occ !== self) {
        if (!allowPassing || !this.canPassFriendly(occ!, domain, self, cell)) return false;
      }
      if (res !== 0 && res !== self) return false;
    } else if (domain === DOMAIN_WATER) {
      if (!this.map.isWaterPassable(cell)) return false;
      const occ = this.waterAt[cell];
      const res = this.reservedWater[cell];
      if (occ !== 0 && occ !== self) {
        if (!allowPassing || !this.canPassFriendly(occ!, domain, self, cell)) return false;
      }
      if (res !== 0 && res !== self) return false;
    } else if (domain === DOMAIN_AIR) {
      const occ = this.airAt[cell];
      const res = this.reservedAir[cell];
      if (occ !== 0 && occ !== self) return false;
      if (res !== 0 && res !== self) return false;
      return true;
    } else {
      return false;
    }
    return true;
  }

  private findFreeCellNear(
    center: number,
    domain: DomainId,
    self: Entity,
    maxRadius: number,
  ): number {
    for (let radius = 1; radius <= maxRadius; radius++) {
      let best = -1;
      this.map.forEachInRingCells(center, radius, (cell) => {
        if (!this.cellFreeForMove(cell, domain, self)) return;
        if (best < 0 || cell < best) best = cell;
      });
      if (best >= 0) return best;
    }
    return -1;
  }

  // ── Unit systems ─────────────────────────────────────────────────────────

  private updateUnits(dt: number): void {
    // Load/unload can splice from combatUnits while a transport updates. Use a
    // reusable snapshot so the following unit is never skipped for this tick.
    // Sleeping combat state lives on UnitComp; the outer loop only decrements
    // the acquisition timer until the unit wakes.
    const units = this.ecs.store(UnitC) ?? [];
    const transforms = this.ecs.store(TransformC) ?? [];
    const healths = this.ecs.store(HealthC) ?? [];
    const combat = this.combatScratch;
    const combatUnits = this.combatUnits;
    const combatCount = combatUnits.length;
    combat.length = combatCount;
    for (let i = 0; i < combatCount; i++) combat[i] = combatUnits[i]!;
    for (const e of combat) {
      const index = e & ENTITY_INDEX_MASK;
      const u = units[index];
      const tr = transforms[index];
      const h = healths[index];
      if (u?.sleeping) {
        if (u.scanTimer > 0) {
          // Same per-unit tick position as the old fast path: decrement once
          // and leave all other idle state untouched.
          u.scanTimer -= dt;
          continue;
        }
        u.sleeping = false;
      }
      this.updateUnit(e, u, tr, h, dt);
    }
    const support = this.supportScratch;
    support.length = 0;
    for (const e of this.activeSupport) support.push(e);
    for (const e of support) {
      const index = e & ENTITY_INDEX_MASK;
      this.updateUnit(e, units[index], transforms[index], healths[index], dt);
    }
  }

  private updateUnit(
    e: Entity,
    u: UnitComp | undefined,
    tr: Transform | undefined,
    h: Health | undefined,
    dt: number,
  ): void {
    if (!u || !tr || !h || h.hp <= 0) return;
    // Cargo may have boarded earlier in this tick after the combat snapshot
    // was taken. Loaded units are inert until unloaded.
    if (u.transport !== 0) return;
    const owner = u.player;
    const player = owner >= 0 ? this.players[owner] : undefined;
    if (!player || player.defeated) return;
    // Interpolation only needs the previous state of units that actually run
    // this tick. A separate all-units copy pass was pure duplicated work.
    tr.px = tr.x;
    tr.py = tr.y;
    tr.pz = tr.z;
    tr.pyaw = tr.yaw;
    tr.pturretYaw = tr.turretYaw;
    const def = u.def;
    const weapons = def.weapons;
    const hasWeapons = weapons.length > 0;
    const noOrders = u.orders.length === 0;
    if (
      !hasWeapons &&
      noOrders &&
      u.toCell < 0 &&
      !(def.passiveRegen && h.hp < h.maxHp)
    ) {
      this.activeSupport.delete(e);
      return;
    }

    if (def.passiveRegen && h.hp < h.maxHp) {
      h.hp = Math.min(h.maxHp, h.hp + def.passiveRegen * dt);
      if (!hasWeapons && noOrders && u.toCell < 0 && h.hp >= h.maxHp) {
        this.activeSupport.delete(e);
        return;
      }
    }
    // An idle unarmed unit has no targeting, movement or weapon timers to
    // advance. Passive regeneration was handled above and shields are updated
    // separately, so return before touching per-tick timer state.
    if (!hasWeapons && noOrders && u.toCell < 0 && u.target === 0) return;
    // Stationary idle armed units probe weapon readiness once. A waiting
    // acquisition pulse only advances its timer; once it expires with no
    // enemy seen, there is no acquisition state to advance at all.
    if (
      hasWeapons &&
      noOrders &&
      u.toCell < 0 &&
      u.target === 0 &&
      Math.abs(angleDelta(tr.turretYaw, 0)) <= 1e-6
    ) {
      let busy = false;
      for (const cooldown of u.weaponCooldowns) {
        if (cooldown > 0) {
          busy = true;
          break;
        }
      }
      if (!busy) {
        for (const left of u.burstLeft) {
          if (left > 0) {
            busy = true;
            break;
          }
        }
      }
      if (!busy) {
        if (u.scanTimer > 0) {
          u.scanTimer -= dt;
          if (!def.passiveRegen) u.sleeping = true;
          return;
        }
      }
    }
    u.scanTimer -= dt;
    u.repathTimer -= dt;
    if (u.waitTimer > 0) u.waitTimer -= dt;

    const attackOrder = !noOrders && u.orders[0]!.kind === 'attack';
    let targetWork = u.target !== 0 || attackOrder;
    if (!targetWork && hasWeapons) {
      targetWork = player.sawEnemy;
      if (!targetWork && u.scanTimer <= 0) {
        // Preserve the original acquisition cadence even though there is
        // nothing visible to search for.
        u.scanTimer = UNIT_SCAN_INTERVAL * TICK_DT * (0.75 + (e & 7) / 16);
      }
    }
    // A live, non-attack lock with a positive acquisition timer is a no-op
    // inside updateUnitTargeting. Keep the dead-target clear here and skip the
    // call until the pulse or an explicit attack order requires validation.
    if (targetWork && u.target !== 0 && !attackOrder && u.scanTimer > 0) {
      if (!this.isAlive(u.target)) u.target = 0;
    } else if (targetWork && (u.target !== 0 || attackOrder || u.scanTimer <= 0)) {
      this.updateUnitTargeting(e, u, tr);
    }
    // Without an order or an in-progress step, movement systems have no
    // state to advance and immediately return.
    if (u.toCell >= 0 || !noOrders) {
      if (u.domain === DOMAIN_AIR) {
        this.updateAirUnit(e, u, tr, dt);
      } else {
        this.updateGroundUnit(e, u, tr, dt);
      }
    }

    if (hasWeapons) {
      let weaponWork = u.target !== 0;
      if (!weaponWork) {
        for (const cooldown of u.weaponCooldowns) {
          if (cooldown > 0) {
            weaponWork = true;
            break;
          }
        }
        if (!weaponWork) {
          for (const left of u.burstLeft) {
            if (left > 0) {
              weaponWork = true;
              break;
            }
          }
        }
        if (!weaponWork && Math.abs(angleDelta(tr.turretYaw, 0)) > 1e-6) {
          weaponWork = true;
        }
      }
      if (!weaponWork && noOrders && u.toCell < 0) {
        if (u.scanTimer > 0 && !def.passiveRegen) {
          // The arrival tick changed the transform after updateUnit's initial
          // snapshot. Capture it before the sleeping fast path skips this unit,
          // otherwise renderer interpolation oscillates on the last segment.
          this.snapPreviousTransform(e);
          u.sleeping = true;
        }
        return;
      }
      if (weaponWork) {
        this.updateWeapons(
          owner,
          tr,
          u.target,
          weapons,
          u.weaponCooldowns,
          u.burstLeft,
          u.burstTimer,
          dt,
        );
      }
    }
  }

  private updateUnitTargeting(
    e: Entity,
    u: UnitComp,
    tr: Transform,
  ): void {
    const order = u.orders[0];
    if (order?.kind === 'attack') {
      const domain = this.isAlive(order.target) ? this.targetDomain(order.target) : undefined;
      if (domain === undefined || !this.unitCanTargetDomain(u, domain)) {
        this.finishOrder(u);
        return;
      }
      if (u.scanTimer <= 0) {
        if (!this.validEnemyTarget(u.player, order.target, true)) {
          this.finishOrder(u);
          return;
        }
        u.scanTimer = (UNIT_SCAN_INTERVAL * TICK_DT) * (0.75 + ((e & 7) / 16));
      }
      u.target = order.target;
      return;
    }
    if (u.target) {
      if (!this.isAlive(u.target)) {
        u.target = 0;
      } else if (u.scanTimer > 0) {
        return;
      } else if (this.canAttackTarget(u.player, u.target, u, tr, true)) {
        u.scanTimer = (UNIT_SCAN_INTERVAL * TICK_DT) * (0.75 + ((e & 7) / 16));
        return;
      } else {
        u.target = 0;
      }
    }
    if (u.scanTimer > 0 || u.def.weapons.length === 0) return;
    // Units may acquire and fire while moving, building or patrolling; only an
    // explicit attack order pins them to a target. They never stop to shoot.
    u.scanTimer = (UNIT_SCAN_INTERVAL * TICK_DT) * (0.75 + ((e & 7) / 16));
    u.target = this.findTargetForUnit(e, u, tr);
  }

  /**
   * Persistent bucket index for target acquisition. Ground, water and air
   * occupancy is one entity per cell, so buckets store cell indices. Surface
   * and air use separate doubly linked lists because both may coexist in a
   * cell. Team masks let a query skip friendly cells before ECS validation.
   *
   * Unlike a tick-local rebuild, membership follows spawns, deaths, building
   * state and movement directly. This removes a full entity scan from every
   * target-acquisition tick while preserving exact range checks in the caller.
   */
  private initTargetIndex(): void {
    const map = this.map;
    const cols = Math.ceil(map.width / TARGET_TILE_SIZE);
    const rows = Math.ceil(map.height / TARGET_TILE_SIZE);
    const buckets = cols * rows;
    const n = map.cellCount;
    this.targetIndexCols = cols;
    this.targetSurfaceHeads = new Int32Array(buckets).fill(-1);
    this.targetAirHeads = new Int32Array(buckets).fill(-1);
    this.targetSurfaceNext = new Int32Array(n).fill(-1);
    this.targetSurfacePrev = new Int32Array(n).fill(-1);
    this.targetAirNext = new Int32Array(n).fill(-1);
    this.targetAirPrev = new Int32Array(n).fill(-1);
    this.targetSurfaceTeam = new Int16Array(n).fill(NO_TARGET_TEAM);
    this.targetAirTeam = new Int16Array(n).fill(NO_TARGET_TEAM);
    this.targetSurfaceTeamMask = new Int32Array(buckets);
    this.targetAirTeamMask = new Int32Array(buckets);
    this.targetSurfaceTeamCounts = new Uint16Array(buckets * 32);
    this.targetAirTeamCounts = new Uint16Array(buckets * 32);
    this.targetCellBucket = new Uint32Array(n);
    const width = map.width;
    for (let cell = 0; cell < n; cell++) {
      const row = (cell / width) | 0;
      const col = cell - row * width;
      this.targetCellBucket[cell] =
        (row >> TARGET_TILE_SHIFT) * cols + (col >> TARGET_TILE_SHIFT);
    }
  }

  private adjustTargetTeam(
    counts: Uint16Array,
    masks: Int32Array,
    bucket: number,
    team: number,
    delta: 1 | -1,
  ): void {
    if (team < 0 || team >= 32) return;
    const slot = bucket * 32 + team;
    if (delta === 1) {
      if (counts[slot]!++ === 0) masks[bucket]! |= 1 << team;
    } else if (counts[slot]! > 0) {
      counts[slot]!--;
      if (counts[slot] === 0) masks[bucket]! &= ~(1 << team);
    }
  }

  private linkTargetCell(cell: number, air: boolean, team: number): void {
    const heads = air ? this.targetAirHeads : this.targetSurfaceHeads;
    const next = air ? this.targetAirNext : this.targetSurfaceNext;
    const prev = air ? this.targetAirPrev : this.targetSurfacePrev;
    const teams = air ? this.targetAirTeam : this.targetSurfaceTeam;
    const counts = air ? this.targetAirTeamCounts : this.targetSurfaceTeamCounts;
    const masks = air ? this.targetAirTeamMask : this.targetSurfaceTeamMask;
    const bucket = this.targetCellBucket[cell]!;
    const previousTeam = teams[cell]!;
    if (previousTeam !== NO_TARGET_TEAM) {
      if (previousTeam !== team) {
        this.adjustTargetTeam(counts, masks, bucket, previousTeam, -1);
        this.adjustTargetTeam(counts, masks, bucket, team, 1);
        teams[cell] = team;
      }
      return;
    }
    const head = heads[bucket]!;
    next[cell] = head;
    prev[cell] = -1;
    if (head >= 0) prev[head] = cell;
    heads[bucket] = cell;
    teams[cell] = team;
    this.adjustTargetTeam(counts, masks, bucket, team, 1);
  }

  private unlinkTargetCell(cell: number, air: boolean): void {
    const heads = air ? this.targetAirHeads : this.targetSurfaceHeads;
    const next = air ? this.targetAirNext : this.targetSurfaceNext;
    const prev = air ? this.targetAirPrev : this.targetSurfacePrev;
    const teams = air ? this.targetAirTeam : this.targetSurfaceTeam;
    const team = teams[cell]!;
    if (team === NO_TARGET_TEAM) return;
    const bucket = this.targetCellBucket[cell]!;
    const before = prev[cell]!;
    const after = next[cell]!;
    if (before >= 0) next[before] = after;
    else heads[bucket] = after;
    if (after >= 0) prev[after] = before;
    next[cell] = -1;
    prev[cell] = -1;
    teams[cell] = NO_TARGET_TEAM;
    this.adjustTargetTeam(
      air ? this.targetAirTeamCounts : this.targetSurfaceTeamCounts,
      air ? this.targetAirTeamMask : this.targetSurfaceTeamMask,
      bucket!,
      team,
      -1,
    );
  }

  /** Recompute one surface cell after occupancy or building state changes. */
  private refreshSurfaceTargetCell(cell: number): void {
    if (cell < 0 || cell >= this.map.cellCount) return;
    let occupant = this.groundAt[cell] || this.waterAt[cell];
    if (occupant === 0) {
      const building = this.buildingAt[cell];
      if (building !== 0) {
        const b = this.ecs.get(building!, BuildingC);
        if (b?.started) occupant = building;
      }
    }
    if (occupant === 0) {
      this.unlinkTargetCell(cell, false);
      return;
    }
    const owner = this.ecs.get(occupant!, UnitC)?.player
      ?? this.ecs.get(occupant!, BuildingC)?.player
      ?? -1;
    const team = this.players[owner]?.team;
    if (team === undefined) {
      this.unlinkTargetCell(cell, false);
      return;
    }
    this.linkTargetCell(cell, false, team);
  }

  /** Recompute one air cell after air occupancy changes. */
  private refreshAirTargetCell(cell: number): void {
    if (cell < 0 || cell >= this.map.cellCount) return;
    const occupant = this.airAt[cell];
    if (occupant === 0) {
      this.unlinkTargetCell(cell, true);
      return;
    }
    const owner = this.ecs.get(occupant!, UnitC)?.player ?? -1;
    const team = this.players[owner]?.team;
    if (team === undefined) {
      this.unlinkTargetCell(cell, true);
      return;
    }
    this.linkTargetCell(cell, true, team);
  }

  private forEachTargetCandidate(
    owner: number,
    tr: Transform,
    origin: number,
    maxRange: number,
    targetMask: number,
  ): void {
    const range2 = maxRange * maxRange;
    const broad2 = (maxRange + HEX_SIZE * 2) * (maxRange + HEX_SIZE * 2);
    const ownerVisible = this.players[owner]?.visible;
    const map = this.map;
    if (origin < 0) {
      if (targetMask & (1 << DOMAIN_AIR)) {
        for (const e of this.airUnits) {
          const targetTr = this.targetScan.transformAt(e & ENTITY_INDEX_MASK);
          if (!targetTr) continue;
          const dx = targetTr.x - tr.x;
          const dz = targetTr.z - tr.z;
          if (dx * dx + dz * dz <= range2) {
            this.targetScan.consider(e, DOMAIN_AIR, this.getCell(e));
          }
        }
      }
      return;
    }
    const row0 = (origin / map.width) | 0;
    const col0 = origin - row0 * map.width;
    const radius = metersToHexes(maxRange) + 2;
    const minRow = Math.max(0, row0 - radius);
    const maxRow = Math.min(map.height - 1, row0 + radius);
    const minCol = Math.max(0, col0 - radius);
    const maxCol = Math.min(map.width - 1, col0 + radius);
    const minTileCol = minCol >> TARGET_TILE_SHIFT;
    const maxTileCol = maxCol >> TARGET_TILE_SHIFT;
    const ownerTeam = this.players[owner]?.team;
    const groundMask = 1 << DOMAIN_GROUND;
    const waterMask = 1 << DOMAIN_WATER;
    const airMask = 1 << DOMAIN_AIR;
    const surfaceMask = targetMask & (groundMask | waterMask);
    const surfaceHeads = this.targetSurfaceHeads;
    const surfaceNext = this.targetSurfaceNext;
    const surfaceTeam = this.targetSurfaceTeam;
    const surfaceTeamMasks = this.targetSurfaceTeamMask;
    const airHeads = this.targetAirHeads;
    const airNext = this.targetAirNext;
    const airTeam = this.targetAirTeam;
    const airTeamMasks = this.targetAirTeamMask;
    const enemyTeamMask =
      ownerTeam === undefined || ownerTeam >= 32 ? -1 : ~(1 << ownerTeam);
    const indexCols = this.targetIndexCols;
    const groundAt = this.groundAt;
    const waterAt = this.waterAt;
    const airAt = this.airAt;
    const buildingAt = this.buildingAt;
    const cellX = map.cellX;
    const cellZ = map.cellZ;
    for (
      let tileRow = minRow >> TARGET_TILE_SHIFT;
      tileRow <= (maxRow >> TARGET_TILE_SHIFT);
      tileRow++
    ) {
      const rowBase = tileRow * indexCols;
      for (let tileCol = minTileCol; tileCol <= maxTileCol; tileCol++) {
        const bucket = rowBase + tileCol;
        if (surfaceMask !== 0 && (surfaceTeamMasks[bucket]! & enemyTeamMask) !== 0) {
          for (let cell = surfaceHeads[bucket]!; cell >= 0; cell = surfaceNext[cell]!) {
            if (ownerTeam !== undefined && surfaceTeam[cell] === ownerTeam) continue;
            if (ownerVisible && ownerVisible[cell] !== 1) continue;
            const broadDx = cellX[cell]! - tr.x;
            const broadDz = cellZ[cell]! - tr.z;
            if (broadDx * broadDx + broadDz * broadDz > broad2) continue;
            if (groundMask & targetMask) {
              const ground = groundAt[cell!];
              if (ground) this.targetScan.consider(ground, DOMAIN_GROUND, cell!, false, true);
            }
            if (waterMask & targetMask) {
              const water = waterAt[cell!];
              if (water) this.targetScan.consider(water, DOMAIN_WATER, cell!, false, true);
            }
            const building = buildingAt[cell!];
            if (building) {
              const b = this.targetScan.buildingAt(building & ENTITY_INDEX_MASK);
              // A structure is targetable from any footprint cell; candidate
              // dedupe keeps it to one entity.
              if (b?.started) {
                this.targetScan.consider(
                  building,
                  b.terrain === 'water' ? DOMAIN_WATER : DOMAIN_GROUND,
                  cell!,
                  true,
                  true,
                );
              }
            }
          }
        }
        if ((airMask & targetMask) !== 0 && (airTeamMasks[bucket]! & enemyTeamMask) !== 0) {
          for (let cell = airHeads[bucket]; cell! >= 0; cell = airNext[cell!]) {
            if (ownerTeam !== undefined && airTeam[cell!] === ownerTeam) continue;
            if (ownerVisible && ownerVisible[cell!] !== 1) continue;
            const air = airAt[cell!];
            if (!air) continue;
            const targetTr = this.targetScan.transformAt(air & ENTITY_INDEX_MASK);
            if (!targetTr) continue;
            const dx = targetTr.x - tr.x;
            const dz = targetTr.z - tr.z;
            if (dx * dx + dz * dz > range2) continue;
            this.targetScan.consider(air, DOMAIN_AIR, cell!, false, true);
          }
        }
      }
    }
  }

  private groundLevelAtCell(cell: number): number {
    return cell >= 0 ? (this.map.level[cell] ?? 0) : 0;
  }

  /** Weapon range is fixed by content; line of sight equals it exactly. */
  private effectiveWeaponRangeSqAt(w: WeaponDef): number {
    return w.rangeSq ?? w.range * w.range;
  }

  private effectiveMinRangeAt(w: WeaponDef): number {
    return w.minRange ?? 0;
  }

  /** Whether one weapon can hit a target of this domain at squared distance. */
  private weaponReaches(w: WeaponDef, targetMaskBit: number, dist2: number): boolean {
    if (!((w.targetMask ?? 0) & targetMaskBit)) return false;
    if (dist2 > this.effectiveWeaponRangeSqAt(w)) return false;
    const minRange = this.effectiveMinRangeAt(w);
    return !(minRange > 0 && dist2 < minRange * minRange);
  }

  private beginTargetScan(
    owner: number,
    self: Entity,
    tr: Transform,
    weapons: readonly WeaponDef[],
  ): void {
    const stores = this.targetStores;
    stores.transform = this.ecs.store(TransformC) ?? [];
    stores.health = this.ecs.store(HealthC) ?? [];
    stores.building = this.ecs.store(BuildingC) ?? [];
    this.targetScan.begin(self, tr, weapons, this.players[owner]?.visible ?? null, stores);
  }

  private findTargetForUnit(
    self: Entity,
    u: UnitComp,
    tr: Transform,
  ): Entity {
    const owner = u.player;
    if (owner < 0) return 0;
    this.beginTargetScan(owner, self, tr, u.def.weapons);
    this.forEachTargetCandidate(
      owner,
      tr,
      u.cell,
      (u.def.maxWeaponRange ?? 0) * 1.2,
      u.def.targetMask ?? 0,
    );
    return this.targetScan.result;
  }

  private canAttackTarget(
    player: number,
    target: Entity,
    u: UnitComp,
    tr: Transform,
    aliveKnown = false,
  ): boolean {
    if (!aliveKnown && !this.isAlive(target)) return false;
    const owner = this.getOwner(target);
    if (owner < 0 || owner === player) return false;
    if (!this.isEnemy(player, owner)) return false;
    if (this.players[owner]!.defeated) return false;
    const targetTr = this.ecs.get(target, TransformC);
    if (!targetTr) return false;
    const visible = this.players[player]!.visible;
    const targetUnit = this.ecs.get(target, UnitC);
    let domain: DomainId;
    if (targetUnit) {
      if (targetUnit.transport !== 0) return false;
      let seen = false;
      for (const cell of targetUnit.cells) {
        if (visible[cell] === 1) {
          seen = true;
          break;
        }
      }
      if (!seen) return false;
      domain = targetUnit.domain;
    } else {
      const targetBuilding = this.ecs.get(target, BuildingC);
      if (!targetBuilding) return false;
      let seen = false;
      for (const cell of targetBuilding.cells) {
        if (visible[cell] === 1) {
          seen = true;
          break;
        }
      }
      if (!seen) return false;
      domain = targetBuilding.terrain === 'water' ? DOMAIN_WATER : DOMAIN_GROUND;
    }
    const dx = targetTr.x - tr.x;
    const dz = targetTr.z - tr.z;
    const dist2 = dx * dx + dz * dz;
    const domainBit = 1 << domain;
    for (const w of u.def.weapons) {
      if (this.weaponReaches(w, domainBit, dist2)) return true;
    }
    return false;
  }

  private canAnyWeaponReach(u: UnitComp, target: Entity, tr: Transform): boolean {
    const targetTr = this.ecs.get(target, TransformC);
    if (!targetTr) return false;
    const targetUnit = this.ecs.get(target, UnitC);
    const targetBuilding = targetUnit ? undefined : this.ecs.get(target, BuildingC);
    const domain = targetUnit
      ? targetUnit.domain
      : targetBuilding?.terrain === 'water'
        ? DOMAIN_WATER
        : DOMAIN_GROUND;
    const dx = targetTr.x - tr.x;
    const dz = targetTr.z - tr.z;
    const dist2 = dx * dx + dz * dz;
    const domainBit = 1 << domain;
    for (const w of u.def.weapons) {
      if (this.weaponReaches(w, domainBit, dist2)) return true;
    }
    return false;
  }

  private updateGroundUnit(
    e: Entity,
    u: UnitComp,
    tr: Transform,
    dt: number,
  ): void {
    const order = u.orders[0];
    if (order?.kind === 'assist') this.retargetFollowWork(u, order, e);
    if (
      order &&
      order.target !== 0 &&
      (order.kind === 'build' ||
        order.kind === 'assist' ||
        order.kind === 'repair' ||
        order.kind === 'load' ||
        order.kind === 'unload') &&
      !this.isAlive(order.target)
    ) {
      if (this.returnToFollow(u, order)) return;
      this.finishOrder(u);
      return;
    }
    if (u.toCell >= 0) {
      this.advanceGroundMove(e, u, tr, dt);
      if (u.toCell >= 0) return;
    }
    if (!order) {
      u.waitTimer = 0;
      return;
    }
    if (
      order.kind === 'attackMove' &&
      u.target &&
      this.canAttackTarget(u.player, u.target, u, tr)
    ) {
      return;
    }
    if (order.kind === 'attack') {
      if (!this.isAlive(order.target)) {
        this.finishOrder(u);
        return;
      }
      u.target = order.target;
      if (this.canAnyWeaponReach(u, order.target, tr)) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.awaitingPath = false;
        return;
      }
      if (u.repathTimer <= 0 && !u.awaitingPath && u.pathIndex >= u.path.length) {
        this.requestOrderPath(e, u, order);
        u.repathTimer = 0.7;
      }
    } else if (order.kind === 'build' || order.kind === 'assist' || order.kind === 'repair') {
      if (u.workPaused) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.awaitingPath = false;
        return;
      }
      const target = order.target;
      if (!this.isAlive(target)) {
        if (this.returnToFollow(u, order)) return;
        this.finishOrder(u);
        return;
      }
      const building = this.ecs.get(target, BuildingC);
      if (
        (order.kind === 'build' || order.kind === 'assist') &&
        building &&
        !building.started &&
        this.planBlockedByStartedSite(target, building)
      ) {
        this.discardUnstartedSite(target, building);
        // The discarded handle is cleared from all workers during the batched
        // dead-target cleanup at the end of this tick.
        return;
      }
      if (order.kind === 'build' && building?.active) {
        this.finishOrder(u);
        return;
      }
      if (order.kind === 'repair' && building && !building.active) {
        // Damage on an unfinished structure is construction state, not a
        // separate repair job. Redirect so the queue continues through the site.
        order.kind = 'assist';
      }
      if (
        order.kind === 'assist' &&
        building?.active &&
        !BUILDING_DEFS[building.defId]?.production
      ) {
        if (this.returnToFollow(u, order)) return;
        this.finishOrder(u);
        return;
      }
      if (order.kind === 'repair') {
        const h = this.ecs.get(target, HealthC);
        if (h && h.hp >= h.maxHp) {
          if (this.returnToFollow(u, order)) return;
          this.finishOrder(u);
          return;
        }
      }
      if (this.inBuildRange(u, target, building)) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.awaitingPath = false;
        return;
      }
      if (u.repathTimer <= 0 && !u.awaitingPath && u.pathIndex >= u.path.length) {
        this.requestOrderPath(e, u, order);
        u.repathTimer = 0.7;
      }
    } else {
      if (u.pathIndex >= u.path.length && !u.awaitingPath && u.repathTimer <= 0) {
        if (u.cell === order.cell) {
          this.completeMoveOrder(u, order);
          return;
        }
        this.requestOrderPath(e, u, order);
        u.repathTimer = 0.6;
      }
    }

    if (u.awaitingPath || u.toCell >= 0) return;
    if (u.waitTimer > 0) return;
    if (u.pathIndex >= u.path.length) {
      if (
        (order.kind === 'move' || order.kind === 'attackMove' || order.kind === 'patrol') &&
        u.cell === order.cell
      ) {
        this.completeMoveOrder(u, order);
      }
      return;
    }
    const next = u.path[u.pathIndex];
    if (next === undefined) return;
    if (next === u.cell) {
      u.pathIndex++;
      return;
    }
    let destination = next;
    let moveAdvance = 1;
    if (u.def.passThroughVehicles) {
      let passIndex = u.pathIndex;
      while (
        passIndex < u.path.length &&
        this.isPassableVehicle(this.groundAt[u.path[passIndex]!]!, DOMAIN_GROUND, e)
      ) {
        passIndex++;
      }
      if (passIndex > u.pathIndex) {
        if (passIndex >= u.path.length) {
          // The route ends on a vehicle hex. Do not stop there or request the
          // same goal forever; finish the move at the last free cell. Patrol
          // reverses through completeMoveOrder so its route stays meaningful.
          u.path = EMPTY_PATH;
          u.pathIndex = 0;
          u.repathTimer = 0;
          u.stuckTime = 0;
          if (order.kind === 'patrol') this.completeMoveOrder(u, order);
          else this.finishOrder(u);
          return;
        }
        destination = u.path[passIndex]!;
        moveAdvance = passIndex - u.pathIndex + 1;
      }
    }
    if (this.isOwnBodyInterior(u, destination)) {
      u.path = EMPTY_PATH;
      u.pathIndex = 0;
      u.stuckTime = 0;
      this.failPath(u, order);
      return;
    }
    if (!this.cellFreeForMove(destination, u.domain, e, true)) {
      u.waitTimer = 0.08;
      const previousStuck = u.stuckTime;
      u.stuckTime += dt;
      if (u.stuckTime > 0.8 && !u.awaitingPath) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.repathTimer = 0;
        u.stuckTime = 0;
      } else if (u.stuckTime > 0.25 && previousStuck <= 0.25) {
        // Try one nudge, but keep accumulating: if the blocker is a structure
        // the unit must still clear the path and re-route instead of looping.
        this.tryPushBlocker(e, u, destination);
      }
      return;
    }
    const from = u.cell;
    const fromX = this.map.cellX[from];
    const fromZ = this.map.cellZ[from];
    const toX = this.map.cellX[destination];
    const toZ = this.map.cellZ[destination];
    const dx = toX! - tr.x;
    const dz = toZ! - tr.z;
    u.toCell = destination;
    u.moveT = 0;
    u.moveAdvance = moveAdvance;
    u.moveFromX = fromX!;
    u.moveFromY = this.map.cellY(from);
    u.moveFromZ = fromZ!;
    u.moveToX = toX!;
    u.moveToY = this.map.cellY(destination);
    u.moveToZ = toZ!;
    u.moveDistance =
      moveAdvance > 1
        ? HEX_SPACING *
          Math.max(
            1,
            offsetDistance(
              this.map.colOf(from),
              this.map.rowOf(from),
              this.map.colOf(destination),
              this.map.rowOf(destination),
            ),
          )
        : HEX_SPACING;
    const slope = this.groundLevelAtCell(destination) - this.groundLevelAtCell(from);
    u.moveSlopeSpeed = u.speed * clamp(1 - slope * 0.18, 0.6, 1.4);
    u.stuckTime = 0;
    if (u.domain === DOMAIN_GROUND) {
      this.reservedGround[destination] = e;
    } else {
      this.reservedWater[destination] = e;
    }
    if (dx !== 0 || dz !== 0) tr.yaw = Math.atan2(dx, dz);
  }

  /**
   * Idle friendly units in a chokepoint are nudged one cell aside. Without
   * this, occupied cells and multi-cell vehicle tails can permanently trap a
   * builder behind its own starting escort. Only truly idle, same-team
   * ground/water units move.
   */
  private tryPushBlocker(e: Entity, u: UnitComp, blockedCell: number): void {
    const domain = u.domain;
    const occ =
      domain === DOMAIN_GROUND ? this.groundAt[blockedCell] : this.waterAt[blockedCell];
    const reserved =
      domain === DOMAIN_GROUND
        ? this.reservedGround[blockedCell]
        : this.reservedWater[blockedCell];
    const blocker = occ !== 0 ? occ : reserved;
    if (!blocker || blocker === e) return;
    if (!this.ecs.isAlive(blocker)) return;
    const other = this.ecs.get(blocker, UnitC);
    if (!other || other.domain !== domain) return;
    if (other.toCell >= 0 || other.orders.length > 0) return;
    const myOwner = u.player;
    const theirOwner = other.player;
    if (myOwner < 0 || theirOwner < 0) return;
    if (this.players[theirOwner]!.defeated) return;
    if (this.players[myOwner]!.team !== this.players[theirOwner]!.team) return;
    const neigh: number[] = [];
    const count = this.map.neighborsOf(other.cell, neigh);
    let best = -1;
    let claimedFallback = -1;
    for (let i = 0; i < count; i++) {
      const cell = neigh[i];
      if (cell === blockedCell) continue;
      const claim = this.formationCells[domain]!.get(
        cell! * 32 + this.formationTeam(blocker),
      );
      if (claim !== undefined) {
        if (claim === e && (claimedFallback < 0 || cell! < claimedFallback)) {
          claimedFallback = cell!;
        }
        continue;
      }
      if (!this.cellFreeForMove(cell!, domain, blocker)) continue;
      if (best < 0 || cell! < best) best = cell!;
    }
    if (best < 0) best = claimedFallback;
    if (best < 0) return;
    this.setOrder(
      blocker,
      other,
      {
        kind: 'move',
        cell: best,
        target: 0,
        origin: other.cell,
      },
      false,
    );
    this.claimFormationCell(domain, best, blocker);
    u.waitTimer = 0.35;
  }

  private reversePatrolGoal(u: UnitComp, from: number): number {
    const sanitized = this.sanitizedMoveGoal(u.entity, u, from);
    if (sanitized !== u.cell && !u.cells.includes(sanitized)) return sanitized;
    // The serialized origin can fall inside a multi-cell footprint after one
    // step. A free neighbouring head cell keeps the patrol alive instead of
    // retiring it on the self-body path exclusion.
    const neighbors: number[] = [];
    const count = this.map.neighborsOf(u.cell, neighbors);
    let best = -1;
    for (let i = 0; i < count; i++) {
      const cell = neighbors[i]!;
      if (u.cells.includes(cell)) continue;
      const owner = this.formationCells[u.domain]!.get(this.formationKey(cell, u.entity));
      if (owner !== undefined && owner !== u.entity) continue;
      if (!this.cellFreeForMove(cell, u.domain, u.entity)) continue;
      if (best < 0 || cell < best) best = cell;
    }
    return best;
  }

  private completeMoveOrder(u: UnitComp, order: Order): void {
    if (order.kind === 'patrol') {
      if (order.origin === u.cell) {
        this.finishOrder(u);
        return;
      }
      const from = order.origin;
      const held = order.cell;
      const stillQueued = u.orders.some(
        (other, index) =>
          index > 0 && this.orderClaimsCell(other) && other.cell === held,
      );
      if (!stillQueued) this.releaseFormationClaimCell(u.domain, held, u.entity);
      const reverse = u.cells.includes(from)
        ? this.reversePatrolGoal(u, from)
        : from;
      if (reverse < 0 || reverse === u.cell || u.cells.includes(reverse)) {
        this.finishOrder(u);
        return;
      }
      order.origin = u.cell;
      order.cell = reverse;
      this.claimFormationCell(u.domain, order.cell, u.entity);
      u.path = EMPTY_PATH;
      u.pathIndex = 0;
      u.awaitingPath = false;
      u.repathTimer = 0;
      return;
    }
    this.finishOrder(u);
  }

  /**
   * Advance a completed move step. Single-cell units mutate their one-element
   * footprint in place; multi-cell units still build a new head-to-tail array.
   */
  private advanceFootprint(entity: Entity, u: UnitComp, head: number): boolean {
    const occupancy = this.unitOccupancy(u.domain);
    const occupant = occupancy[head];
    if (occupant !== 0 && occupant !== entity) {
      const other = this.ecs.get(occupant!, UnitC);
      // A cell only opens when its occupant has actually started moving out.
      // Head-on swap admission can become stale if a third reservation blocks
      // the other side, so re-check at arrival instead of creating two
      // stationary units in the same cell.
      if (
        !other ||
        other.domain !== u.domain ||
        other.toCell < 0 ||
        other.moveT >= 1 ||
        other.toCell === head
      ) {
        return false;
      }
    }
    const previous = u.cells;
    if (previous.length !== 1) {
      const next = u.cellsScratch;
      this.fillShiftedFootprint(previous, head, next);
      this.applyUnitCells(entity, u, next);
      u.cellsScratch = previous;
      return true;
    }
    const from = previous[0]!;
    if (from === head) return true;
    const reserved = this.unitReservations(u.domain);
    if (occupancy[from] === entity) occupancy[from] = 0;
    if (occupant === 0 || occupant === entity) {
      occupancy[head] = entity;
    } else {
      // The occupant is already moving elsewhere; it will clear its old cell
      // when its step completes.
      occupancy[head] = entity;
    }
    if (u.toCell >= 0 && reserved[u.toCell] === entity) reserved[u.toCell] = 0;
    if (u.domain === DOMAIN_AIR) {
      this.refreshAirTargetCell(from);
      this.refreshAirTargetCell(head);
    } else {
      this.refreshSurfaceTargetCell(from);
      this.refreshSurfaceTargetCell(head);
    }
    previous[0] = head;
    u.cell = head;
    return true;
  }

  private fillShiftedFootprint(
    previous: readonly number[],
    head: number,
    out: number[],
  ): void {
    const size = previous.length;
    out.length = size;
    out[0] = head;
    const bodyIndex = previous.indexOf(head);
    if (bodyIndex === 0) {
      for (let i = 0; i < size; i++) out[i] = previous[i]!;
      return;
    }
    if (bodyIndex === size - 1 && size > 1) {
      // Reversing into the old tail keeps the chain contiguous but reverses
      // its head-to-tail order.
      for (let i = size - 2, write = 1; i >= 0; i--, write++) {
        out[write] = previous[i]!;
      }
      return;
    }
    let write = 1;
    for (let i = 0; i < size - 1 && write < size; i++) {
      const cell = previous[i]!;
      if (cell !== head) out[write++] = cell;
    }
    // A step into the unit's own middle is rejected by cellFreeForMove; this
    // truncation is only a defensive fallback for malformed callers.
    if (write < size) out.length = write;
  }

  /**
   * Resolve an unfinished movement segment after a stop/pause command. If the
   * destination can be entered now, the step completes immediately so the unit
   * stops on the next cell and releases the reservation; otherwise it snaps
   * back to its origin cell instead of sliding towards a dead destination.
   */
  private settleActiveStep(e: Entity, u: UnitComp): void {
    if (u.toCell < 0) return;
    const to = u.toCell;
    // Stop/pause settlement runs in command order. Unlike normal movement,
    // there is no guarantee that another unit's in-flight origin will vacate
    // later in the same pass (it may abort instead), so never step into a cell
    // currently claimed by another entity. Snapping back is always safe.
    const occupant = this.unitOccupancy(u.domain)[to]!;
    if (occupant !== 0 && occupant !== e) {
      this.abortActiveStep(e, u);
      return;
    }
    const tr = this.ecs.get(e, TransformC);
    if (u.moveT >= 0.5 && this.advanceFootprint(e, u, to)) {
      u.toCell = -1;
      u.moveT = 0;
      u.stuckTime = 0;
      u.waitTimer = 0;
      if (tr) {
        tr.x = this.map.centerX(to);
        tr.y = this.map.standY(to, u.domain);
        tr.z = this.map.centerZ(to);
        tr.px = tr.x;
        tr.py = tr.y;
        tr.pz = tr.z;
      }
      this.refreshVision(e);
      u.visualRevision++;
      return;
    }
    this.abortActiveStep(e, u);
  }

  private abortActiveStep(e: Entity, u: UnitComp): void {
    if (u.toCell < 0) return;
    const reserved = this.unitReservations(u.domain);
    if (u.toCell >= 0 && reserved[u.toCell] === e) reserved[u.toCell] = 0;
    const tr = this.ecs.get(e, TransformC);
    const x = this.map.centerX(u.cell);
    const z = this.map.centerZ(u.cell);
    const y = this.map.standY(u.cell, u.domain);
    if (tr) {
      tr.x = x;
      tr.y = y;
      tr.z = z;
      tr.px = x;
      tr.py = y;
      tr.pz = z;
    }
    u.moveFromX = x;
    u.moveFromY = y;
    u.moveFromZ = z;
    u.moveToX = x;
    u.moveToY = y;
    u.moveToZ = z;
    u.moveDistance = HEX_SPACING;
    u.moveT = 0;
    u.toCell = -1;
    u.stuckTime = 0;
    u.waitTimer = 0;
    u.visualRevision++;
  }

  /** Advance by the cells consumed by one completed segment and never overrun. */
  private consumePathStep(u: UnitComp): void {
    if (u.path.length === 0) u.pathIndex = 0;
    else u.pathIndex = Math.min(u.path.length, u.pathIndex + u.moveAdvance);
    u.moveAdvance = 1;
  }

  private holdBlockedStep(entity: Entity, u: UnitComp, tr: Transform, dt: number): void {
    u.moveT = 1;
    u.stuckTime += dt;
    if (u.stuckTime <= 1) return;
    const occupancy = this.unitOccupancy(u.domain);
    if (occupancy[u.cell] === 0) {
      // A swap/pass can clear the authoritative entry before the held step
      // resolves. Reassert it so a third unit cannot occupy the origin and
      // leave the eventual snap-back overlapping.
      occupancy[u.cell] = entity;
      if (u.domain === DOMAIN_AIR) this.refreshAirTargetCell(u.cell);
      else this.refreshSurfaceTargetCell(u.cell);
    }
    const originOccupant = occupancy[u.cell];
    if (originOccupant !== 0 && originOccupant !== entity) {
      // Another mover already claimed the origin while this step was in flight.
      // Try to clear the destination blocker, then nudge the held unit to a
      // free footprint; never snap back into the new occupant.
      const target = u.toCell;
      this.tryPushBlocker(entity, u, target);
      if (u.stuckTime > 2) {
        const reserved = this.unitReservations(u.domain);
        if (reserved[target] === entity) reserved[target] = 0;
        if (this.relocateUnitOutsideFootprint(entity, new Set([target]))) {
          u.stuckTime = 0;
          return;
        }
      }
      return;
    }
    const reserved = this.unitReservations(u.domain);
    if (u.toCell >= 0 && reserved[u.toCell] === entity) reserved[u.toCell] = 0;
    u.toCell = -1;
    u.moveT = 0;
    u.path = EMPTY_PATH;
    u.pathIndex = 0;
    u.awaitingPath = false;
    u.repathTimer = 0;
    u.stuckTime = 0;
    const x = this.map.centerX(u.cell);
    const z = this.map.centerZ(u.cell);
    const y = this.map.standY(u.cell, u.domain);
    tr.x = x;
    tr.z = z;
    tr.y = y;
    tr.px = x;
    tr.pz = z;
    tr.py = y;
    u.visualRevision++;
  }

  private advanceGroundMove(
    entity: Entity,
    u: UnitComp,
    tr: Transform,
    dt: number,
  ): void {
    if (u.toCell < 0) return;
    const to = u.toCell;
    const fx = u.moveFromX;
    const fz = u.moveFromZ;
    const tx = u.moveToX;
    const tz = u.moveToZ;
    u.moveT += (u.moveSlopeSpeed * dt) / u.moveDistance;
    if (u.moveT >= 1) {
      // The head advances and the last cell becomes the new tail. Reversing
      // into an old tail cell is safe because footprint membership is a set.
      if (!this.advanceFootprint(entity, u, to)) {
        this.holdBlockedStep(entity, u, tr, dt);
        return;
      }
      u.toCell = -1;
      u.moveT = 0;
      this.consumePathStep(u);
      this.refreshVision(entity);
      tr.x = tx;
      tr.z = tz;
      tr.y = this.map.standY(to, u.domain);
      u.waitTimer = 0;
      u.stuckTime = 0;
    } else {
      tr.x = fx + (tx - fx) * u.moveT;
      tr.z = fz + (tz - fz) * u.moveT;
      if (u.domain === DOMAIN_GROUND) {
        tr.y = u.moveFromY + (u.moveToY - u.moveFromY) * u.moveT;
      }
    }
  }

  private advanceAirMove(
    entity: Entity,
    u: UnitComp,
    tr: Transform,
    dt: number,
  ): void {
    if (u.toCell < 0) return;
    const to = u.toCell;
    const fx = u.moveFromX;
    const fz = u.moveFromZ;
    const tx = u.moveToX;
    const tz = u.moveToZ;
    u.moveT += (u.speed * dt) / u.moveDistance;
    if (u.moveT >= 1) {
      if (!this.advanceFootprint(entity, u, to)) {
        this.holdBlockedStep(entity, u, tr, dt);
        return;
      }
      u.toCell = -1;
      u.moveT = 0;
      this.consumePathStep(u);
      this.refreshVision(entity);
      tr.x = tx;
      tr.z = tz;
      tr.y = u.def.altitude ?? tr.y;
      u.waitTimer = 0;
      u.stuckTime = 0;
    } else {
      tr.x = fx + (tx - fx) * u.moveT;
      tr.z = fz + (tz - fz) * u.moveT;
      tr.y = u.def.altitude ?? tr.y;
    }
  }

  private canBeLoaded(u: UnitComp, entity: Entity): boolean {
    return (
      entity !== 0 &&
      u.transport === 0 &&
      u.domain === DOMAIN_GROUND &&
      u.def.transportable !== false &&
      (u.def.transportSlots ?? 1) > 0
    );
  }

  private transportUsedSlots(u: UnitComp): number {
    let used = 0;
    for (const cargoEntity of u.cargo) {
      const cargo = this.ecs.get(cargoEntity, UnitC);
      if (cargo) used += cargo.def.transportSlots ?? 1;
    }
    return used;
  }

  private clearLoadOrders(u: UnitComp): void {
    while (u.orders[0]?.kind === 'load') this.finishOrder(u);
    for (let i = u.orders.length - 1; i >= 1; i--) {
      if (u.orders[i]?.kind === 'load') u.orders.splice(i, 1);
    }
  }

  private pendingLoadSlots(u: UnitComp): number {
    let used = 0;
    for (const order of u.orders) {
      if (order.kind !== 'load' || !order.target) continue;
      const cargo = this.ecs.get(order.target, UnitC);
      if (!cargo || cargo.transport || !this.isAlive(order.target)) continue;
      used += cargo.def.transportSlots ?? 1;
    }
    return used;
  }

  private pendingLoadCargo(
    player: number,
    ignore?: ReadonlySet<Entity>,
  ): Set<Entity> {
    const reserved = new Set<Entity>();
    for (const e of this.unitsOf(player)) {
      if (ignore?.has(e)) continue;
      const u = this.ecs.get(e, UnitC);
      if (!u) continue;
      for (const order of u.orders) {
        if (order.kind === 'load' && order.target) reserved.add(order.target);
      }
    }
    return reserved;
  }

  private loadCargoUnit(
    transportEntity: Entity,
    transport: UnitComp,
    cargoEntity: Entity,
    cargo: UnitComp,
  ): boolean {
    if (
      !this.canBeLoaded(cargo, cargoEntity) ||
      this.getOwner(transportEntity) !== this.getOwner(cargoEntity) ||
      this.transportUsedSlots(transport) + (cargo.def.transportSlots ?? 1) >
        (transport.def.transportCapacity ?? 0)
    ) {
      return false;
    }
    const transportTr = this.ecs.get(transportEntity, TransformC);
    const cargoTr = this.ecs.get(cargoEntity, TransformC);
    this.retractVision(cargoEntity);
    if (cargo.def.weapons.length > 0) {
      const scheduledIndex = this.combatUnits.indexOf(cargoEntity);
      if (scheduledIndex >= 0) this.combatUnits.splice(scheduledIndex, 1);
    }
    cargo.sleeping = false;
    this.releaseFormationClaimsFor(cargoEntity);
    this.activeSupport.delete(cargoEntity);
    this.activeWorkers.delete(cargoEntity);
    this.releaseUnitCells(cargoEntity, cargo);
    // The unit is no longer at its old cell. Clear orders from other units that
    // still target it, but keep the transport's executing load order intact.
    this.clearOrdersTargeting(cargoEntity, transport.orders[0]);
    cargo.cell = -1;
    this.clearTargetLocks(cargoEntity);
    for (const contacts of this.teamRadarContacts.values()) contacts.delete(cargoEntity);
    cargo.orders = [];
    cargo.path = [];
    cargo.pathIndex = 0;
    cargo.awaitingPath = false;
    cargo.pathFailures = 0;
    cargo.toCell = -1;
    cargo.moveT = 0;
    cargo.target = 0;
    cargo.repathTimer = 0;
    cargo.waitTimer = 0;
    cargo.stuckTime = 0;
    cargo.transport = transportEntity;
    cargo.visualRevision++;
    if (transportTr && cargoTr) {
      cargoTr.x = transportTr.x;
      cargoTr.y = transportTr.y;
      cargoTr.z = transportTr.z;
      cargoTr.px = transportTr.x;
      cargoTr.py = transportTr.y;
      cargoTr.pz = transportTr.z;
    }
    transport.cargo.push(cargoEntity);
    if (cargo.canBuild) this.plansDirty = true;
    return true;
  }

  /** Drop queued/first orders that can never resolve after a target is removed. */
  private clearOrdersTargeting(target: Entity, keep?: Order): void {
    if (target === 0) return;
    const unitStore = this.ecs.store(UnitC);
    if (!unitStore) return;
    for (const e of this.units) {
      const u = unitStore[e & ENTITY_INDEX_MASK];
      if (!u) continue;
      if (keep && u.orders[0] === keep) {
        // Keep the order that is currently executing (e.g. the transport's
        // load order), but remove every later order aimed at the same target.
        for (let i = u.orders.length - 1; i >= 1; i--) {
          if (u.orders[i]?.target === target) u.orders.splice(i, 1);
        }
        this.refreshWorkerActivity(e, u);
        continue;
      }
      const firstTargeted = u.orders[0]?.target === target;
      if (!firstTargeted && !u.orders.some((order) => order.target === target)) continue;
      // Remove later queued orders first, then finish each targeted first
      // order through the normal path/timer/worker cleanup.
      for (let i = u.orders.length - 1; i >= 1; i--) {
        if (u.orders[i]?.target === target) u.orders.splice(i, 1);
      }
      while (u.orders[0]?.target === target) this.finishOrder(u);
      this.refreshWorkerActivity(e, u);
    }
  }

  private clearTargetLocks(target: Entity): void {
    const unitStore = this.ecs.store(UnitC);
    if (unitStore) {
      for (const e of this.units) {
        const u = unitStore[e & ENTITY_INDEX_MASK];
        if (!u || u.target !== target) continue;
        u.target = 0;
        u.scanTimer = 0;
      }
    }
    const buildingStore = this.ecs.store(BuildingC);
    if (buildingStore) {
      for (const e of this.buildings) {
        const b = buildingStore[e & ENTITY_INDEX_MASK];
        if (!b || b.target !== target) continue;
        b.target = 0;
        b.scanTimer = 0;
      }
    }
  }

  private unloadCargoAt(transport: UnitComp, targetCell: number): number {
    if (!transport.cargo.length) return 0;
    const component = this.map.componentOf(DOMAIN_GROUND, targetCell);
    let unloaded = 0;
    for (let i = transport.cargo.length - 1; i >= 0; i--) {
      const cargoEntity = transport.cargo[i]!;
      const cargo = this.ecs.get(cargoEntity, UnitC);
      const cargoTr = this.ecs.get(cargoEntity, TransformC);
      const cargoHealth = this.ecs.get(cargoEntity, HealthC);
      if (!cargo || !cargoTr || !cargoHealth || cargoHealth.hp <= 0) {
        transport.cargo.splice(i, 1);
        continue;
      }
      const cells = this.findUnitFootprint(
        DOMAIN_GROUND,
        targetCell,
        this.unitFootprintSize(cargo.def),
        0,
        8,
        undefined,
        component,
      );
      if (!cells) continue;
      const to = cells[0]!;
      transport.cargo.splice(i, 1);
      cargo.transport = 0;
      cargo.cell = to;
      cargo.cells = cells;
      cargo.toCell = -1;
      cargo.moveT = 0;
      this.releaseFormationClaimsFor(cargoEntity);
      cargo.orders = [];
      cargo.path = [];
      cargo.pathIndex = 0;
      cargo.awaitingPath = false;
      cargo.pathFailures = 0;
      cargo.target = 0;
      cargo.repathTimer = 0;
      cargo.waitTimer = 0;
      cargo.stuckTime = 0;
      const x = this.map.centerX(to);
      const z = this.map.centerZ(to);
      const y = this.map.standY(to, DOMAIN_GROUND);
      cargoTr.x = x;
      cargoTr.y = y;
      cargoTr.z = z;
      cargoTr.px = x;
      cargoTr.py = y;
      cargoTr.pz = z;
      cargo.visualRevision++;
      const occupancy = this.groundAt;
      for (const cell of cells) {
        occupancy[cell] = cargoEntity;
        this.refreshSurfaceTargetCell(cell);
      }
      if (cargo.def.weapons.length > 0 && !this.combatUnits.includes(cargoEntity)) {
        this.combatUnits.push(cargoEntity);
      }
      this.applyVision(cargoEntity);
      if (cargo.canBuild) this.plansDirty = true;
      unloaded++;
    }
    return unloaded;
  }

  private updateAirUnit(
    e: Entity,
    u: UnitComp,
    tr: Transform,
    dt: number,
  ): void {
    if (u.toCell >= 0) {
      this.advanceAirMove(e, u, tr, dt);
      if (u.toCell >= 0) return;
    }
    const order = u.orders[0];
    if (!order) {
      u.waitTimer = 0;
      return;
    }
    if (order.kind === 'attack') {
      if (!this.isAlive(order.target)) {
        this.finishOrder(u);
        return;
      }
      u.target = order.target;
      if (this.canAnyWeaponReach(u, order.target, tr)) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.awaitingPath = false;
        return;
      }
      if (u.repathTimer <= 0 && !u.awaitingPath && u.pathIndex >= u.path.length) {
        this.requestOrderPath(e, u, order);
        u.repathTimer = 0.6;
      }
    } else if (order.kind === 'build' || order.kind === 'assist' || order.kind === 'repair') {
      this.finishOrder(u);
      return;
    } else if (order.kind === 'load') {
      const cargo = this.ecs.get(order.target, UnitC);
      if (
        !cargo ||
        !this.isAlive(order.target) ||
        cargo.transport !== 0 ||
        !this.canBeLoaded(cargo, order.target) ||
        (u.def.transportCapacity ?? 0) <
          this.transportUsedSlots(u) + (cargo.def.transportSlots ?? 1)
      ) {
        this.finishOrder(u);
        return;
      }
      if (order.cell !== cargo.cell) {
        order.cell = cargo.cell;
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.awaitingPath = false;
        u.repathTimer = 0;
      }
      if (u.cells.includes(cargo.cell)) {
        if (this.loadCargoUnit(e, u, order.target, cargo)) this.finishOrder(u);
        return;
      }
    } else if (order.kind === 'unload') {
      if (u.cargo.length === 0) {
        this.finishOrder(u);
        return;
      }
      if (u.cell === order.cell) {
        const unloaded = this.unloadCargoAt(u, order.cell);
        if (unloaded > 0 && u.cargo.length === 0) {
          this.finishOrder(u);
        } else {
          // Keep the order active when no cargo fits. The player can pick a
          // different landing cell or cancel; silently abandoning the order
          // while cargo remains loaded is worse than waiting.
          u.waitTimer = 0.5;
        }
        return;
      }
    } else {
      if (
        order.kind === 'attackMove' &&
        u.target &&
        this.canAttackTarget(u.player, u.target, u, tr)
      ) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.awaitingPath = false;
        return;
      }
      if (u.pathIndex >= u.path.length && !u.awaitingPath && u.repathTimer <= 0) {
        if (u.cell === order.cell) {
          this.completeMoveOrder(u, order);
          return;
        }
        this.requestOrderPath(e, u, order);
        u.repathTimer = 0.6;
      }
    }

    if (
      (order.kind === 'load' || order.kind === 'unload') &&
      u.pathIndex >= u.path.length &&
      !u.awaitingPath &&
      u.repathTimer <= 0
    ) {
      this.requestOrderPath(e, u, order);
      u.repathTimer = 0.6;
    }
    if (u.awaitingPath || u.toCell >= 0) return;
    if (u.waitTimer > 0) return;
    if (u.pathIndex >= u.path.length) return;
    const next = u.path[u.pathIndex];
    if (next === undefined) return;
    if (next === u.cell) {
      u.pathIndex++;
      return;
    }
    if (this.isOwnBodyInterior(u, next)) {
      u.path = EMPTY_PATH;
      u.pathIndex = 0;
      u.stuckTime = 0;
      this.failPath(u, order);
      return;
    }
    if (!this.cellFreeForMove(next, DOMAIN_AIR, e)) {
      u.waitTimer = 0.08;
      u.stuckTime += dt;
      if (u.stuckTime > 0.4 && !u.awaitingPath) {
        u.path = EMPTY_PATH;
        u.pathIndex = 0;
        u.repathTimer = 0;
        u.stuckTime = 0;
      }
      return;
    }
    const from = u.cell;
    const fromX = this.map.centerX(from);
    const fromZ = this.map.centerZ(from);
    const toX = this.map.centerX(next);
    const toZ = this.map.centerZ(next);
    const dx = toX - tr.x;
    const dz = toZ - tr.z;
    u.toCell = next;
    u.moveT = 0;
    u.moveFromX = fromX;
    u.moveFromZ = fromZ;
    u.moveToX = toX;
    u.moveToZ = toZ;
    const moveX = toX - fromX;
    const moveZ = toZ - fromZ;
    u.moveDistance = Math.sqrt(moveX * moveX + moveZ * moveZ) || 1;
    u.stuckTime = 0;
    this.reservedAir[next] = e;
    if (dx !== 0 || dz !== 0) tr.yaw = Math.atan2(dx, dz);
  }

  private inBuildRange(u: UnitComp, target: Entity, knownBuilding?: BuildingComp): boolean {
    const map = this.map;
    const aq = map.cellQ[u.cell];
    const ar = map.cellRow[u.cell];
    const b = knownBuilding ?? this.ecs.get(target, BuildingC);
    const targetCell = b ? b.anchor : this.ecs.get(target, UnitC)?.cell ?? -1;
    if (
      u.workRangeTarget === target &&
      u.workRangeTargetCell === targetCell &&
      u.workRangeSelfCell === u.cell
    ) {
      return u.workRangeResult;
    }
    let result = false;
    if (b) {
      for (const cell of b.cells) {
        const dq = aq! - map.cellQ[cell]!;
        const dr = ar! - map.cellRow[cell]!;
        if (((Math.abs(dq) + Math.abs(dr) + Math.abs(-dq - dr)) >> 1) <= BUILD_RANGE) {
          result = true;
          break;
        }
      }
    } else if (targetCell >= 0) {
      const dq = aq! - map.cellQ[targetCell]!;
      const dr = ar! - map.cellRow[targetCell]!;
      result = (Math.abs(dq) + Math.abs(dr) + Math.abs(-dq - dr)) >> 1 <= BUILD_RANGE;
    }
    u.workRangeTarget = target;
    u.workRangeTargetCell = targetCell;
    u.workRangeSelfCell = u.cell;
    u.workRangeResult = result;
    return result;
  }

  // ── Weapons & damage ─────────────────────────────────────────────────────

  private updateWeapons(
    owner: number,
    tr: Transform,
    target: Entity,
    weapons: WeaponDef[],
    cooldowns: number[],
    burstLeft: number[],
    burstTimer: number[],
    dt: number,
  ): void {
    for (let i = 0; i < cooldowns.length; i++) {
      if (cooldowns[i]! > 0) cooldowns[i] = Math.max(0, cooldowns[i]! - dt);
    }
    if (!target || !this.isAlive(target)) {
      const back = angleDelta(tr.turretYaw, 0);
      tr.turretYaw += clamp(back, -dt * 3, dt * 3);
      return;
    }
    const targetTr = this.ecs.get(target, TransformC);
    if (!targetTr) return;
    const dx = targetTr.x - tr.x;
    const dz = targetTr.z - tr.z;
    const desiredWorld = Math.atan2(dx, dz);
    const desiredRel = wrapAngle(desiredWorld - tr.yaw);
    const delta = angleDelta(tr.turretYaw, desiredRel);
    tr.turretYaw = wrapAngle(tr.turretYaw + clamp(delta, -dt * 6, dt * 6));
    const worldTurret = tr.yaw + tr.turretYaw;
    const aimError = Math.abs(angleDelta(worldTurret, desiredWorld));
    const dist2 = dx * dx + dz * dz;
    const targetUnit = this.ecs.get(target, UnitC);
    const targetBuilding = targetUnit ? undefined : this.ecs.get(target, BuildingC);
    const targetDomain = targetUnit
      ? targetUnit.domain
      : targetBuilding
        ? targetBuilding.terrain === 'water'
          ? DOMAIN_WATER
          : DOMAIN_GROUND
        : -1;
    if (targetDomain === -1) return;
    const targetDomainBit = 1 << targetDomain;
    let targetVisible: boolean | undefined;
    for (let i = 0; i < weapons.length; i++) {
      const w = weapons[i];
      if (!this.weaponReaches(w!, targetDomainBit, dist2)) continue;
      if (w!.turret && aimError > 0.22) continue;
      if (burstLeft[i]! > 0) {
        burstTimer[i]! -= dt;
        if (burstTimer[i]! > 0) continue;
      } else if (cooldowns[i]! > 0) {
        continue;
      }
      // Fog is checked only when a shot is actually ready. Locks may persist
      // briefly between scan pulses, but no weapon can damage an unseen unit.
      if (targetVisible === undefined) {
        const visible = this.players[owner]?.visible;
        let seen = false;
        if (visible) {
          if (targetUnit) {
            if (targetUnit.transport === 0) {
              for (const cell of targetUnit.cells) {
                if (visible[cell] === 1) {
                  seen = true;
                  break;
                }
              }
            }
          } else if (targetBuilding) {
            for (const cell of targetBuilding.cells) {
              if (visible[cell] === 1) {
                seen = true;
                break;
              }
            }
          }
        }
        targetVisible = seen;
      }
      if (!targetVisible) continue;
      if (burstLeft[i]! > 0) {
        this.fireWeapon(owner, tr, target, targetTr, w!);
        burstLeft[i]!--;
        if (burstLeft[i]! > 0) burstTimer[i]! += w!.burstInterval;
        else cooldowns[i] = w!.cooldown;
      } else {
        this.fireWeapon(owner, tr, target, targetTr, w!);
        burstLeft[i] = w!.burst - 1;
        if (burstLeft[i]! > 0) burstTimer[i] = w!.burstInterval;
        else cooldowns[i] = w!.cooldown;
      }
    }
  }

  private fireWeapon(
    owner: number,
    tr: Transform,
    target: Entity,
    targetTr: Transform,
    weapon: WeaponDef,
  ): void {
    const muzzleY = weapon.muzzleY ?? 1.5;
    const sx = tr.x;
    const sy = tr.y + muzzleY;
    const sz = tr.z;
    let ex = targetTr.x;
    let ey = targetTr.y + 1.2;
    let ez = targetTr.z;
    // Direct-fire bullets and shells lead their target deterministically.
    // Artillery (weapons with a minimum range) deliberately does not,
    // preserving the established moving-target weakness without a hit/miss roll.
    if (
      (weapon.projectile === 'shell' || weapon.projectile === 'bullet') &&
      !(weapon.minRange && weapon.minRange > 0)
    ) {
      const vx = (targetTr.x - targetTr.px) / TICK_DT;
      const vz = (targetTr.z - targetTr.pz) / TICK_DT;
      const lx = targetTr.x - sx;
      const ly = targetTr.y - sy;
      const lz = targetTr.z - sz;
      const travel = Math.min(2, Math.sqrt(lx * lx + ly * ly + lz * lz) / (weapon.speed || 80));
      ex += vx * travel;
      ez += vz * travel;
      ey = targetTr.y + (targetTr.y - targetTr.py) * travel + 1.2;
    }
    const damage = weapon.damage;
    const shot = this.shotEvent;
    shot.kind = weapon.projectile;
    shot.player = owner;
    shot.x = sx;
    shot.y = sy;
    shot.z = sz;
    shot.ex = ex;
    shot.ey = ey;
    shot.ez = ez;
    this.emit(shot);
    if (weapon.projectile === 'beam') {
      this.applyDamage(target, damage, owner);
      return;
    }
    const dx = ex - sx;
    const dy = ey - sy;
    const dz = ez - sz;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const speed = weapon.speed || 80;
    const entity = this.acquireProjectile();
    const startTransform = this.ecs.getUnchecked(entity, TransformC)!;
    startTransform.x = sx;
    startTransform.y = sy;
    startTransform.z = sz;
    startTransform.px = sx;
    startTransform.py = sy;
    startTransform.pz = sz;
    startTransform.yaw = tr.yaw;
    startTransform.pyaw = tr.yaw;
    startTransform.turretYaw = 0;
    startTransform.pturretYaw = 0;
    startTransform.scaleY = 1;
    const projectile = this.ecs.getUnchecked(entity, ProjectileC)!;
    projectile.kind = weapon.projectile;
    projectile.owner = owner;
    projectile.target = target;
    projectile.x = sx;
    projectile.y = sy;
    projectile.z = sz;
    projectile.tx = ex;
    projectile.ty = ey;
    projectile.tz = ez;
    projectile.sx = sx;
    projectile.sy = sy;
    projectile.sz = sz;
    projectile.speed = speed;
    projectile.damage = damage;
    projectile.splash = weapon.splash ?? 0;
    projectile.ttl = Math.max(0.6, dist / speed + 1.5);
    projectile.arcHeight =
      weapon.projectile === 'shell' ? Math.min(40, dist * 0.18 * (weapon.arcScale ?? 1)) : 0;
    projectile.targetMask = weapon.targetMask ?? 0;
    this.projectiles.push(entity);
  }

  private acquireProjectile(): Entity {
    const reused = this.projectilePool.pop();
    if (reused !== undefined) return reused;
    const entity = this.ecs.create();
    this.ecs.add(entity, TransformC, {
      x: 0,
      y: 0,
      z: 0,
      px: 0,
      py: 0,
      pz: 0,
      yaw: 0,
      pyaw: 0,
      turretYaw: 0,
      pturretYaw: 0,
      scaleY: 1,
    });
    this.ecs.add(entity, ProjectileC, {
      kind: 'bullet',
      owner: -1,
      target: 0,
      x: 0,
      y: 0,
      z: 0,
      tx: 0,
      ty: 0,
      tz: 0,
      sx: 0,
      sy: 0,
      sz: 0,
      speed: 1,
      damage: 0,
      splash: 0,
      ttl: 0,
      arcHeight: 0,
      targetMask: 0,
    });
    return entity;
  }

  private updateProjectiles(dt: number): void {
    const projectiles = this.projectiles;
    let write = 0;
    for (let i = 0; i < projectiles.length; i++) {
      const e = projectiles[i]!;
      const p = this.ecs.getUnchecked(e, ProjectileC);
      const tr = this.ecs.getUnchecked(e, TransformC);
      if (!p || !tr) {
        this.ecs.destroy(e);
        continue;
      }
      // A pooled round never stays in this list; if a future path leaves a
      // spent round behind, the impact branch below recycles it exactly once.
      p.ttl -= dt;
      tr.px = tr.x;
      tr.py = tr.y;
      tr.pz = tr.z;
      if (p.kind === 'missile' && this.isAlive(p.target)) {
        const targetTr = this.ecs.get(p.target, TransformC);
        if (targetTr) {
          p.tx = targetTr.x;
          p.ty = targetTr.y + 1.2;
          p.tz = targetTr.z;
        }
      }
      const dx = p.tx - p.x;
      const dy = p.ty - p.y;
      const dz = p.tz - p.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const step = p.speed * dt;
      if (dist <= Math.max(step, 0.75) || p.ttl <= 0) {
        // A 30 Hz tick can advance far faster than the remaining distance.
        // Snap the round onto the endpoint so high-velocity ammunition does
        // not detonate one full step short of the target.
        p.x = p.tx;
        p.y = p.ty;
        p.z = p.tz;
        tr.x = p.x;
        tr.y = p.y;
        tr.z = p.z;
        this.impactProjectile(p);
        p.owner = -1;
        p.target = 0;
        this.projectilePool.push(e);
        continue;
      }
      p.x += (dx / dist) * step;
      p.z += (dz / dist) * step;
      if (p.kind === 'shell') {
        const totalX = p.tx - p.sx;
        const totalZ = p.tz - p.sz;
        const total = Math.sqrt(totalX * totalX + totalZ * totalZ) || 1;
        const travelledX = p.x - p.sx;
        const travelledZ = p.z - p.sz;
        const travelled = Math.sqrt(travelledX * travelledX + travelledZ * travelledZ);
        const t = clamp(travelled / total, 0, 1);
        const base = p.sy + (p.ty - p.sy) * t;
        p.y = base + Math.sin(Math.PI * t) * p.arcHeight;
      } else {
        p.y += (dy / dist) * step;
      }
      tr.x = p.x;
      tr.y = p.y;
      tr.z = p.z;
      projectiles[write++] = e;
    }
    projectiles.length = write;
  }

  private impactProjectile(p: ProjectileComp): void {
    p.ttl = -1;
    const impactX = p.x;
    const impactZ = p.z;
    const cell = this.map.worldToCell(impactX, impactZ);
    const event = this.impactEvent;
    event.x = impactX;
    event.y = p.y;
    event.z = impactZ;
    event.radius = p.splash || 2;
    event.water = cell >= 0 && this.map.isWater(cell);
    event.player = p.owner;
    event.entity = p.target;
    this.emit(event);
    if (p.splash > 0) {
      this.applySplash(impactX, impactZ, p.splash, p.damage, p.owner, p.targetMask);
    } else if (this.isAlive(p.target)) {
      this.applyDamage(p.target, p.damage, p.owner);
    }
  }

  private applySplash(
    x: number,
    z: number,
    radius: number,
    damage: number,
    owner: number,
    targetMask: number,
  ): void {
    const r2 = radius * radius;
    const applied = this.splashApplied;
    applied.begin();
    const applyCells = (target: Entity, cells: readonly number[]): void => {
      if (applied.has(target) || !this.isAlive(target) || cells.length === 0) return;
      const other = this.getOwner(target);
      if (other < 0 || !this.isEnemy(owner, other) || this.players[other]!.defeated) return;
      let d2 = Infinity;
      for (const cell of cells) {
        const dx = this.map.cellX[cell]! - x;
        const dz = this.map.cellZ[cell]! - z;
        const distance = dx * dx + dz * dz;
        if (distance < d2) d2 = distance;
      }
      if (d2 > r2) return;
      applied.add(target);
      const falloff = 1 - 0.55 * Math.sqrt(d2 / r2);
      this.applyDamage(target, damage * falloff, owner);
    };
    const cell = this.map.worldToCell(x, z);
    const areaMask = targetMask & ((1 << DOMAIN_GROUND) | (1 << DOMAIN_WATER));
    if (cell >= 0 && areaMask !== 0) {
      const hexRadius = metersToHexes(radius) + 2;
      this.map.forEachInRangeCells(cell, hexRadius, (other) => {
        if (targetMask & (1 << DOMAIN_GROUND)) {
          const ground = this.groundAt[other];
          const u = ground ? this.ecs.get(ground, UnitC) : undefined;
          if (u) applyCells(ground!, u.cells);
        }
        if (targetMask & (1 << DOMAIN_WATER)) {
          const water = this.waterAt[other];
          const u = water ? this.ecs.get(water, UnitC) : undefined;
          if (u) applyCells(water!, u.cells);
        }
        const building = this.buildingAt[other];
        if (building) {
          const b = this.ecs.get(building, BuildingC);
          if (b?.started) {
            const mask = b.terrain === 'water' ? 1 << DOMAIN_WATER : 1 << DOMAIN_GROUND;
            if (targetMask & mask) applyCells(building, b.cells);
          }
        }
      });
    }
    if (targetMask & (1 << DOMAIN_AIR)) {
      for (const air of this.airUnits) {
        const u = this.ecs.get(air, UnitC);
        if (u) applyCells(air, u.cells);
      }
    }
  }

  private applyDamage(target: Entity, amount: number, attacker: number): void {
    const h = this.ecs.get(target, HealthC);
    if (!h || h.hp <= 0 || amount <= 0) return;
    const unit = this.ecs.get(target, UnitC);
    if (unit?.transport) return;
    if (unit?.def.passiveRegen && unit.def.weapons.length === 0) {
      this.activeSupport.add(target);
    }
    let remaining = amount;
    if (h.shield > 0) {
      const absorbed = Math.min(h.shield, remaining);
      h.shield -= absorbed;
      remaining -= absorbed;
    }
    h.hp = Math.max(0, h.hp - remaining);
    if (h.hp <= 0) this.deadCleanupNeeded = true;
    h.lastHitTick = this.tick;
    h.lastAttacker = attacker;
    this.notifyUnderAttack(this.getOwner(target), target);
  }

  private notifyUnderAttack(victim: number, target: Entity): void {
    if (victim < 0 || this.gameOver) return;
    const p = this.players[victim];
    if (!p || this.tick - p.lastUnderAttack < 90) return;
    p.lastUnderAttack = this.tick;
    const tr = this.ecs.get(target, TransformC);
    if (!tr) return;
    const event = this.underAttackEvent;
    event.player = victim;
    event.x = tr.x;
    event.z = tr.z;
    this.emit(event);
  }

  // ── Buildings ────────────────────────────────────────────────────────────

  /**
   * Resolve the work a builder is currently doing so another builder can assist
   * it. Following an idle builder has no productive meaning; such an order is a
   * no-op rather than a move/follow order.
   */
  private resolveBuilderWork(
    builder: Entity,
    seen: EntityStampSet,
    depth = 0,
  ): { kind: 'assist' | 'repair'; target: Entity } | null {
    // Assist chains are player-shaped and can be arbitrarily long; cap the
    // recursion so a pathological chain cannot overflow the JS stack.
    if (depth >= 16 || seen.has(builder)) return null;
    seen.add(builder);
    const u = this.ecs.get(builder, UnitC);
    if (!u?.canBuild) return null;
    const order = u.orders[0];
    if (!order) return null;
    if (order.kind === 'build') {
      const b = this.ecs.get(order.target, BuildingC);
      if (b && !b.active) return { kind: 'assist', target: order.target };
      return null;
    }
    if (order.kind === 'repair') {
      if (!this.isAlive(order.target)) return null;
      const b = this.ecs.get(order.target, BuildingC);
      if (b && !b.active) return { kind: 'assist', target: order.target };
      const h = this.ecs.get(order.target, HealthC);
      if (h && h.hp < h.maxHp) return { kind: 'repair', target: order.target };
      return null;
    }
    if (order.kind === 'assist') {
      const target = order.target;
      if (!this.isAlive(target)) return null;
      const b = this.ecs.get(target, BuildingC);
      if (b) return { kind: 'assist', target };
      const other = this.ecs.get(target, UnitC);
      if (other?.canBuild) return this.resolveBuilderWork(target, seen, depth + 1);
    }
    return null;
  }

  private builderCanWorkOnBuilding(builder: Entity, target: Entity): boolean {
    const u = this.ecs.get(builder, UnitC);
    const b = this.ecs.get(target, BuildingC);
    if (!u?.canBuild || !b) return false;
    const def = b.def;
    return !!def && builderCanConstruct(def, u.builderTier, u.def.domain);
  }

  private prepareAssists(): void {
    const unitStore = this.ecs.store(UnitC) ?? [];
    const buildingStore = this.ecs.store(BuildingC) ?? [];
    for (const e of this.assistedBuildings) {
      const b = buildingStore[e & ENTITY_INDEX_MASK];
      if (b) b.assistPower = 0;
    }
    this.assistedBuildings.length = 0;
    this.repairWorkers.length = 0;
    if (this.activeWorkers.size === 0) return;
    const assisted = this.assistedMark;
    assisted.begin();
    for (const e of this.activeWorkers) {
      const u = unitStore[e & ENTITY_INDEX_MASK];
      if (!u || u.workPaused) continue;
      const order = u.orders[0];
      if (order?.kind === 'repair') {
        this.repairWorkers.push(e);
        continue;
      }
      if (!order || (order.kind !== 'build' && order.kind !== 'assist')) continue;
      const target = order.target;
      if (!this.isAlive(target)) continue;
      const b = buildingStore[target & ENTITY_INDEX_MASK];
      if (!b) continue;
      if (u.player !== b.player) continue;
      if (!u.canBuild) continue;
      if (u.workCanTarget !== target) {
        u.workCanTarget = target;
        u.workCanResult = builderCanConstruct(b.def, u.builderTier, u.def.domain);
      }
      if (!u.workCanResult) continue;
      if (!this.inBuildRange(u, target, b)) continue;
      // A paused plan must not become a started/blocking asset just because a
      // builder walked into range. Unpausing starts it on the next pass.
      if (b.paused) continue;
      // Replacement sites stay unstarted while merely in range. Their T1 stays
      // alive until applyWork confirms real construction progress below.
      if (!b.started && b.replaces === 0 && !this.markBuildingStarted(target, b, b.player)) {
        const blockedSince = this.unstartedBlockedSince.get(target);
        if (blockedSince === undefined) {
          this.unstartedBlockedSince.set(target, this.tick);
        } else if (this.tick - blockedSince >= UNSTARTED_SITE_BLOCK_TIMEOUT_TICKS) {
          this.unstartedBlockedSince.delete(target);
          this.discardUnstartedSite(target, b);
        }
        continue;
      }
      this.unstartedBlockedSince.delete(target);
      b.assistPower += u.buildPower;
      if (!assisted.has(target)) {
        assisted.add(target);
        this.assistedBuildings.push(target);
      }
    }
  }

  /**
   * One shared spending pass for every continuous consumer. If available
   * resources are below demand, all construction, production and repair
   * intents advance by the same affordable fraction. No consumer can starve
   * another merely because it was visited first in an entity array.
   */
  private applyWork(dt: number): void {
    const playerCount = this.players.length;
    this.workQueue.begin();
    this.economy.resetWorkDemand();
    if (
      this.constructionSites.size === 0 &&
      this.productionBuildings.size === 0 &&
      this.repairWorkers.length === 0
    ) {
      this.economy.resetWorkFractions(this.players);
      return;
    }

    const unitStore = this.ecs.store(UnitC) ?? [];
    const buildingStore = this.ecs.store(BuildingC) ?? [];
    const healthStore = this.ecs.store(HealthC) ?? [];

    for (const e of this.constructionSites) {
      const index = e & ENTITY_INDEX_MASK;
      const b = buildingStore[index];
      const h = healthStore[index];
      if (!b || !h || h.hp <= 0 || b.active) {
        this.constructionSites.delete(e);
        continue;
      }
      if (b.paused || b.assistPower <= 0) continue;
      const owner = b.player;
      if (owner < 0 || this.players[owner]?.defeated) continue;
      const def = b.def;
      if (!def) continue;
      const amount = Math.min(
        1 - b.progress,
        (b.assistPower / Math.max(1, def.buildTime)) * dt,
      );
      if (amount <= 0) continue;
      this.workQueue.push(
        'construct',
        e,
        e,
        owner,
        amount,
        def.cost.mass * amount,
        def.cost.energy * amount,
        b,
        h,
      );
    }

    for (const e of this.productionBuildings) {
      const index = e & ENTITY_INDEX_MASK;
      const b = buildingStore[index];
      const h = healthStore[index];
      if (!b || !h || h.hp <= 0 || !b.active || b.queue.length === 0) {
        this.productionBuildings.delete(e);
        continue;
      }
      if (b.paused) continue;
      const owner = b.player;
      if (owner < 0 || this.players[owner]?.defeated) continue;
      const def = b.def;
      if (!def?.production) {
        this.productionBuildings.delete(e);
        continue;
      }
      const item = b.queue[0];
      const unitDef = UNIT_DEFS[item!.defId];
      if (!unitDef) {
        b.queue.shift();
        this.syncProductionBuilding(e, b);
        continue;
      }
      if (item!.progress >= 1) {
        // A completed item can be blocked on spawn-cell availability. Retry it
        // instead of stranding the queue at 100%.
        this.finishProduction(e, b, owner);
        continue;
      }
      const amount = Math.min(
        1 - item!.progress,
        ((def.production.buildPower + b.assistPower) / Math.max(1, unitDef.buildTime)) * dt,
      );
      if (amount <= 0) continue;
      this.workQueue.push(
        'produce',
        e,
        e,
        owner,
        amount,
        unitDef.cost.mass * amount,
        unitDef.cost.energy * amount,
        b,
        h,
      );
    }

    for (const e of this.repairWorkers) {
      const u = unitStore[e & ENTITY_INDEX_MASK];
      if (!u || u.workPaused) continue;
      const order = u.orders[0];
      if (order?.kind !== 'repair') continue;
      const target = order.target;
      if (!this.isAlive(target)) continue;
      const targetBuilding = buildingStore[target & ENTITY_INDEX_MASK];
      if (targetBuilding && !targetBuilding.active) continue;
      const h = healthStore[target & ENTITY_INDEX_MASK];
      if (!h || h.hp >= h.maxHp) continue;
      if (!this.inBuildRange(u, target, targetBuilding)) continue;
      const targetUnit = targetBuilding ? undefined : this.ecs.get(target, UnitC);
      const owner = targetBuilding ? targetBuilding.player : targetUnit?.player ?? -1;
      if (owner < 0 || this.players[owner]?.defeated) continue;
      if (targetUnit?.transport) continue;
      const amount = Math.min(55 * u.buildPower * dt, h.maxHp - h.hp);
      if (amount <= 0) continue;
      const baseDef = targetBuilding ? targetBuilding.def : targetUnit?.def;
      if (!baseDef) continue;
      this.workQueue.push(
        'repair',
        e,
        target,
        owner,
        amount,
        (baseDef.cost.mass / Math.max(1, h.maxHp)) * amount * 0.5,
        (baseDef.cost.energy / Math.max(1, h.maxHp)) * amount * 0.5,
        targetBuilding,
        h,
      );
    }

    if (this.workQueue.size === 0) {
      this.economy.resetWorkFractions(this.players);
      return;
    }

    this.economy.allocateWork(this.players);

    for (let ii = 0; ii < this.workQueue.size; ii++) {
      const intent = this.workQueue.at(ii);
      const share = this.economy.fractionAt(intent.owner);
      if (share <= 0) continue;
      if (intent.kind === 'repair') {
        const h = intent.health;
        if (!h) {
          this.economy.removeWorkDemand(intent.owner, intent.mass, intent.energy);
          continue;
        }
        const requested = intent.amount * share;
        const healed = Math.min(requested, h.maxHp - h.hp);
        if (requested > healed && intent.amount > 0) {
          // The budget is charged as `remainingDemand * share`; remove only
          // enough demand that the healed portion is billed at its full cost.
          const usedFraction = healed / (intent.amount * share);
          const unusedMass = intent.mass * (1 - usedFraction);
          const unusedEnergy = intent.energy * (1 - usedFraction);
          if (unusedMass > 0 || unusedEnergy > 0) {
            this.economy.removeWorkDemand(intent.owner, unusedMass, unusedEnergy);
          }
        }
        h.hp = Math.min(h.maxHp, h.hp + healed);
        continue;
      }
      const b = intent.building;
      const h = intent.health;
      if (!b || !h) {
        this.economy.removeWorkDemand(intent.owner, intent.mass, intent.energy);
        continue;
      }
      const def = b.def;
      if (!def) {
        this.economy.removeWorkDemand(intent.owner, intent.mass, intent.energy);
        continue;
      }
      if (intent.kind === 'construct') {
        const delta = intent.amount * share;
        if (delta <= 0 || !this.markBuildingStarted(intent.target, b, intent.owner)) {
          // A blocked replacement/start must not charge for work it did not do.
          this.economy.removeWorkDemand(intent.owner, intent.mass, intent.energy);
          continue;
        }
        b.progress = Math.min(1, b.progress + delta);
        h.hp = Math.min(h.maxHp, h.hp + h.maxHp * 0.88 * delta);
        if (b.progress >= 1 - 1e-9) {
          b.progress = 1;
          b.active = true;
          this.applyVision(intent.target);
          h.hp = h.maxHp;
          this.constructionSites.delete(intent.target);
          const owner = intent.owner;
          this.economy.adjustBuilding(owner, def, 1);
          if (def.radar) {
            this.radarBuildingsByPlayer[owner]?.add(intent.target);
            this.markRadarDirtyForOwner(owner);
          }
          this.players[owner]!.stats.buildingsBuilt++;
          const pos = this.buildingCenter(b);
          const event = this.buildCompleteEvent;
          event.x = pos.x;
          event.y = pos.y;
          event.z = pos.z;
          event.defId = def.id;
          event.player = owner;
          event.entity = intent.target;
          this.emit(event);
        }
      } else {
        const item = b.queue[0];
        if (!item) {
          this.economy.removeWorkDemand(intent.owner, intent.mass, intent.energy);
          continue;
        }
        item.progress = Math.min(1, item.progress + intent.amount * share);
        if (item.progress >= 1 - 1e-9) this.finishProduction(intent.entity, b, intent.owner);
      }
    }

    for (let id = 0; id < playerCount; id++) {
      const p = this.players[id];
      const fraction = this.economy.fractionAt(id);
      if (!p || p.defeated || fraction <= 0) continue;
      const mass = this.economy.demandMassAt(id) * fraction;
      const energy = this.economy.demandEnergyAt(id) * fraction;
      p.mass = Math.max(0, p.mass - mass);
      p.energy = Math.max(0, p.energy - energy);
      p.massSpentTick += mass;
      p.energySpentTick += energy;
    }
  }

  private finishProduction(e: Entity, b: BuildingComp, owner: number): void {
    const item = b.queue[0];
    if (!item) return;
    const def = b.def;
    const p = this.players[owner];
    if (!def || !p) return;
    const spawnCell = this.findSpawnCell(b, item.defId);
    if (spawnCell < 0) return;
    const spawned = this.createUnit(owner, item.defId, spawnCell);
    if (!spawned) return;
    b.queue.shift();
    if (b.repeat && def.production) {
      if (b.repeatCycle.length < MAX_REPEAT_CYCLE) b.repeatCycle.push(item.defId);
      if (b.queue.length === 0) {
        const cycle = b.repeatCycle.slice();
        b.repeatCycle.length = 0;
        for (const id of cycle) {
          const cycleDef = UNIT_DEFS[id];
          if (!cycleDef || !def.production.units.includes(id)) continue;
          b.queue.push({ defId: id, progress: 0 });
        }
      }
    }
    p.stats.unitsBuilt++;
    if (b.rally >= 0) {
      const u = this.ecs.get(spawned, UnitC);
      if (u) {
        let rallyCell = b.rally;
        if (u.domain !== DOMAIN_AIR && !this.cellFreeForMove(rallyCell, u.domain, spawned)) {
          const free = this.findFreeCellNear(rallyCell, u.domain, spawned, 8);
          if (free >= 0) rallyCell = free;
        }
        this.setOrder(
          spawned,
          u,
          {
            kind: 'move',
            cell: rallyCell,
            target: 0,
            origin: u.cell,
          },
          false,
        );
      }
    }
    this.syncProductionBuilding(e, b);
  }

  private updateBuildings(dt: number): void {
    const unitStore = this.ecs.store(UnitC) ?? [];
    const buildingStore = this.ecs.store(BuildingC) ?? [];
    const transformStore = this.ecs.store(TransformC) ?? [];
    const healthStore = this.ecs.store(HealthC) ?? [];
    for (const e of this.repairBuildings) {
      const index = e & ENTITY_INDEX_MASK;
      const b = buildingStore[index];
      const tr = transformStore[index];
      const def = b ? b.def : undefined;
      if (!b?.active || !tr || !def?.repairAura) continue;
      const owner = b.player;
      const ownerState = this.players[owner];
      const members = ownerState ? this.teamMembers.get(ownerState.team) : undefined;
      if (!members) continue;
      const radiusSq = def.repairAura.radius * def.repairAura.radius;
      const amount = def.repairAura.hpPerSecond * dt;
      for (const member of members) {
        for (const unitEntity of this.waterUnitsByPlayer[member.id] ?? EMPTY_ENTITIES) {
          if (!this.isAlive(unitEntity)) continue;
          const unitIndex = unitEntity & ENTITY_INDEX_MASK;
          const u = unitStore[unitIndex];
          const h = healthStore[unitIndex];
          const utr = transformStore[unitIndex];
          if (!u || !h || !utr || u.transport) continue;
          if (h.hp >= h.maxHp) continue;
          const dx = utr.x - tr.x;
          const dz = utr.z - tr.z;
          if (dx * dx + dz * dz > radiusSq) continue;
          h.hp = Math.min(h.maxHp, h.hp + amount);
        }
      }
    }
    for (const e of this.armedBuildings) {
      const index = e & ENTITY_INDEX_MASK;
      const b = buildingStore[index];
      const h = healthStore[index];
      const tr = transformStore[index];
      if (!b || !h || !tr || h.hp <= 0 || !b.active) continue;
      const owner = b.player;
      if (owner < 0 || this.players[owner]!.defeated) continue;
      const def = b.def;

      if (def.weapons.length > 0) {
        if (b.target === 0 && b.scanTimer > dt && Math.abs(angleDelta(tr.turretYaw, 0)) <= 1e-6) {
          let busy = false;
          for (const cooldown of b.weaponCooldowns) {
            if (cooldown > 0) {
              busy = true;
              break;
            }
          }
          if (!busy) {
            for (const left of b.burstLeft) {
              if (left > 0) {
                busy = true;
                break;
              }
            }
          }
          if (!busy) {
            b.scanTimer -= dt;
            continue;
          }
        }
        b.scanTimer -= dt;
        if (b.target && !this.isAlive(b.target)) b.target = 0;
        if (b.scanTimer <= 0) {
          b.scanTimer = BUILDING_SCAN_INTERVAL * TICK_DT + ((e & 7) * TICK_DT) / 8;
          if (!b.target) b.target = this.findTargetForBuilding(e, b, tr, owner);
          else if (!this.buildingCanAttack(b, b.target, tr, owner)) {
            b.target = 0;
          }
        }
        this.updateWeapons(
          owner,
          tr,
          b.target,
          def.weapons,
          b.weaponCooldowns,
          b.burstLeft,
          b.burstTimer,
          dt,
        );
      }
    }
  }

  private findTargetForBuilding(
    self: Entity,
    b: BuildingComp,
    tr: Transform,
    owner: number,
  ): Entity {
    const def = b.def;
    this.beginTargetScan(owner, self, tr, def.weapons);
    this.forEachTargetCandidate(
      owner,
      tr,
      b.anchor,
      (def.maxWeaponRange ?? 0) * 1.2,
      def.targetMask ?? 0,
    );
    return this.targetScan.result;
  }

  private buildingCanAttack(
    b: BuildingComp,
    target: Entity,
    tr: Transform,
    owner: number,
  ): boolean {
    const targetTr = this.ecs.get(target, TransformC);
    if (!targetTr) return false;
    const targetUnit = this.ecs.get(target, UnitC);
    const targetBuilding = targetUnit ? undefined : this.ecs.get(target, BuildingC);
    if (!targetUnit && !targetBuilding) return false;
    const visible = this.players[owner]?.visible;
    if (!visible) return false;
    if (targetUnit) {
      if (targetUnit.transport !== 0) return false;
      let seen = false;
      for (const cell of targetUnit.cells) {
        if (visible[cell] === 1) {
          seen = true;
          break;
        }
      }
      if (!seen) return false;
    } else {
      let seen = false;
      for (const cell of targetBuilding!.cells) {
        if (visible[cell] === 1) {
          seen = true;
          break;
        }
      }
      if (!seen) return false;
    }
    const targetDomain = targetUnit
      ? targetUnit.domain
      : targetBuilding!.terrain === 'water'
        ? DOMAIN_WATER
        : DOMAIN_GROUND;
    const dx = targetTr.x - tr.x;
    const dz = targetTr.z - tr.z;
    const dist2 = dx * dx + dz * dz;
    const domainBit = 1 << targetDomain;
    for (const w of b.def.weapons) {
      if (this.weaponReaches(w, domainBit, dist2)) return true;
    }
    return false;
  }

  private findSpawnCell(b: BuildingComp, unitDefId: string): number {
    const unitDef = UNIT_DEFS[unitDefId];
    const domain =
      unitDef?.domain === 'air'
        ? DOMAIN_AIR
        : unitDef?.domain === 'water'
          ? DOMAIN_WATER
          : unitDef?.domain === 'ground'
            ? DOMAIN_GROUND
            : b.def?.terrain === 'water'
              ? DOMAIN_WATER
              : DOMAIN_GROUND;
    if (domain === DOMAIN_AIR) {
      if (this.cellFreeForMove(b.anchor, DOMAIN_AIR, 0)) return b.anchor;
      return this.findFreeCellNear(b.anchor, DOMAIN_AIR, 0, 16);
    }
    return findSpawnCellNear(this.map, b.anchor, domain, {
      ground: this.groundAt,
      water: this.waterAt,
      reservedGround: this.reservedGround,
      reservedWater: this.reservedWater,
      buildings: this.buildingAt,
    });
  }

  private buildingCenter(b: BuildingComp): { x: number; y: number; z: number } {
    return {
      x: this.map.centerX(b.anchor),
      y: b.terrain === 'water' ? WATER_Y : this.map.cellY(b.anchor),
      z: this.map.centerZ(b.anchor),
    };
  }

  // ── Projectiles / shields / visibility ───────────────────────────────────

  private updateShields(dt: number): void {
    if (this.tick % SHIELD_INTERVAL === 0) {
      const unitStore = this.ecs.store(UnitC) ?? [];
      const buildingStore = this.ecs.store(BuildingC) ?? [];
      const transformStore = this.ecs.store(TransformC) ?? [];
      const healthStore = this.ecs.store(HealthC) ?? [];
      this.previousShielded.length = 0;
      for (const e of this.shieldedEntities) {
        if (this.isAlive(e)) this.previousShielded.push(e);
        const h = healthStore[e & ENTITY_INDEX_MASK];
        if (h) {
          h.maxShield = 0;
          h.shieldRegen = 0;
        }
      }
      this.shieldedEntities.clear();
      for (const e of this.shieldProjectors) {
        const index = e & ENTITY_INDEX_MASK;
        const b = buildingStore[index];
        const tr = transformStore[index];
        if (!b || !tr || !b.active) continue;
        const owner = b.player;
        const def = b.def;
        if (!def.shield) continue;
        const p = this.players[owner];
        if (!p || p.defeated || p.lowPower) continue;
        const radius = def.shield.radius;
        const strength = def.shield.strength;
        const regen = def.shield.regen;
        const r2 = radius * radius;
        const apply = (other: Entity): void => {
          if (!other || !this.ecs.isAlive(other)) return;
          const otherIndex = other & ENTITY_INDEX_MASK;
          const oh = healthStore[otherIndex];
          const otr = transformStore[otherIndex];
          const otherUnit = unitStore[otherIndex];
          const otherOwner =
            otherUnit?.player ??
            (otherUnit ? -1 : buildingStore[otherIndex]?.player ?? -1);
          const ownerTeam = this.players[owner]?.team;
          const otherTeam = this.players[otherOwner]?.team;
          if (!oh || !otr || ownerTeam === undefined || otherTeam !== ownerTeam) return;
          const dx = otr.x - tr.x;
          const dz = otr.z - tr.z;
          if (dx * dx + dz * dz > r2) return;
          if (strength > oh.maxShield) {
            oh.maxShield = strength;
            oh.shieldRegen = regen;
            oh.shield = Math.min(oh.shield, oh.maxShield);
          }
          this.shieldedEntities.add(other);
        };
        // Coverage is spatially local. Walking occupied cells avoids a full
        // entity scan for every projector, most of which are on other teams.
        this.map.forEachInRangeCells(b.anchor, metersToHexes(radius) + 3, (cell) => {
          const ground = this.groundAt[cell];
          if (ground) apply(ground);
          const water = this.waterAt[cell];
          if (water) apply(water);
          const air = this.airAt[cell];
          if (air) apply(air);
          const building = this.buildingAt[cell];
          if (building) apply(building);
        });
      }
      for (const e of this.previousShielded) {
        if (this.shieldedEntities.has(e)) continue;
        const h = healthStore[e & ENTITY_INDEX_MASK];
        if (h) h.shield = 0;
      }
      for (const e of this.shieldedEntities) {
        const h = healthStore[e & ENTITY_INDEX_MASK];
        if (h && h.shield > h.maxShield) h.shield = h.maxShield;
      }
    }
    for (const e of this.shieldedEntities) {
      const h = this.ecs.get(e, HealthC);
      if (h && h.maxShield > 0 && h.shield < h.maxShield && this.tick - h.lastHitTick > 90) {
        h.shield = Math.min(h.maxShield, h.shield + h.shieldRegen * dt);
      }
    }
  }

  /**
   * Vision is maintained as a team-coverage difference field. Each unit or
   * active building contributes one disk; spawns, moves, deaths and building
   * state changes retract the old disk and insert the new one. A visibility
   * refresh only resolves the field, instead of rescanning every entity.
   */
  private cellsInMask(cells: readonly number[], mask: Uint8Array): boolean {
    for (let i = 0; i < cells.length; i++) {
      if (mask[cells[i]!] === 1) return true;
    }
    return false;
  }

  private retractVision(e: Entity): void {
    const contribution = this.visionContributions.get(e);
    if (!contribution) return;
    const diff = this.teamVisionDiff.get(contribution.team);
    if (diff) {
      this.map.addRangeSpans(
        contribution.cell,
        contribution.radius,
        diff,
        -1,
        this.teamVisionRows.get(contribution.team),
        this.teamVisionRowMax.get(contribution.team),
        this.teamVisionRowList.get(contribution.team),
        this.teamVisionRowMin.get(contribution.team),
      );
      this.teamVisionDirty.add(contribution.team);
    }
    this.visionContributions.delete(e);
  }

  private applyVision(e: Entity): void {
    this.retractVision(e);
    const u = this.ecs.get(e, UnitC);
    if (u?.transport) return;
    const b = u ? undefined : this.ecs.get(e, BuildingC);
    const owner = u?.player ?? b?.player ?? -1;
    if (owner < 0) return;
    const p = this.players[owner];
    if (!p || p.defeated) return;
    const diff = this.teamVisionDiff.get(p.team);
    if (!diff) return;
    let cell: number;
    let radius: number;
    if (u) {
      cell = u.cell;
      radius = metersToHexes(u.vision);
    } else {
      if (!b?.active) return;
      const def = b.def;
      if (def.radar && p.lowPower) return;
      cell = b.anchor;
      radius = metersToHexes(def.vision);
    }
    this.map.addRangeSpans(
      cell,
      radius,
      diff,
      1,
      this.teamVisionRows.get(p.team),
      this.teamVisionRowMax.get(p.team),
      this.teamVisionRowList.get(p.team),
      this.teamVisionRowMin.get(p.team),
    );
    this.teamVisionDirty.add(p.team);
    this.visionContributions.set(e, { team: p.team, cell, radius });
  }

  private refreshVision(e: Entity): void {
    this.applyVision(e);
  }

  /** Radar vision toggles with player power, so refresh only that player's radars. */
  private refreshPlayerRadarVision(owner: number): void {
    const radars = this.radarBuildingsByPlayer[owner];
    if (!radars) return;
    for (const e of radars) {
      const b = this.ecs.get(e, BuildingC);
      if (b?.active) this.refreshVision(e);
    }
  }

  private retractPlayerVision(p: PlayerState): void {
    for (const e of this.unitsByPlayer[p.id] ?? EMPTY_ENTITIES) this.retractVision(e);
    for (const e of this.buildingsByPlayer[p.id] ?? EMPTY_ENTITIES) this.retractVision(e);
  }

  /** Rebuild one team's shared enemy snapshot from its visible mask. */
  private rebuildEnemyLists(team: number, visible: Uint8Array): void {
    const visibleUnits = this.teamEnemyUnits.get(team);
    const visibleBuildings = this.teamEnemyBuildings.get(team);
    const summary = this.teamEnemySummary.get(team);
    if (!visibleUnits || !visibleBuildings || !summary) return;
    const unitStore = this.ecs.store(UnitC)!;
    const buildingStore = this.ecs.store(BuildingC)!;
    const healthStore = this.ecs.store(HealthC)!;
    visibleUnits.length = 0;
    visibleBuildings.length = 0;
    summary.armedUnits.length = 0;
    summary.air = 0;
    summary.ground = 0;
    summary.navy = 0;
    summary.defense = 0;
    summary.sawEnemy = false;
    summary.sawUnits = false;
    summary.sawBuildings = false;
    for (const p of this.teamEnemyPlayers.get(team)!) {
      if (p.defeated) continue;
      for (const e of this.unitsByPlayer[p.id]!) {
        const index = e & ENTITY_INDEX_MASK;
        const u = unitStore[index];
        const h = healthStore[index];
        if (!u || !h || h.hp <= 0 || u.transport !== 0) continue;
        if (!this.cellsInMask(u.cells, visible)) continue;
        visibleUnits.push(e);
        summary.sawEnemy = true;
        summary.sawUnits = true;
        if (u.def.domain === 'air') summary.air++;
        else if (u.def.domain === 'water') summary.navy++;
        else summary.ground++;
        if (u.def.weapons.length > 0) summary.armedUnits.push(e);
      }
      for (const e of this.buildingsByPlayer[p.id]!) {
        const index = e & ENTITY_INDEX_MASK;
        const b = buildingStore[index];
        const h = healthStore[index];
        if (!b?.started || !h || h.hp <= 0) continue;
        if (!this.cellsInMask(b.cells, visible)) continue;
        visibleBuildings.push(e);
        summary.sawEnemy = true;
        summary.sawBuildings = true;
        if (b.def?.weapons.length) summary.defense++;
      }
    }
    for (const p of this.teamMembers.get(team)!) p.sawEnemy = summary.sawEnemy;
  }

  /** Cheap early-exit liveness probe used only for the per-player targetWork flag. */
  private teamSawEnemy(team: number, visible: Uint8Array): boolean {
    const unitStore = this.ecs.store(UnitC)!;
    const buildingStore = this.ecs.store(BuildingC)!;
    const healthStore = this.ecs.store(HealthC)!;
    for (const p of this.teamEnemyPlayers.get(team)!) {
      if (p.defeated) continue;
      for (const e of this.unitsByPlayer[p.id]!) {
        const index = e & ENTITY_INDEX_MASK;
        const u = unitStore[index];
        const h = healthStore[index];
        if (!u || !h || h.hp <= 0 || u.transport !== 0) continue;
        if (this.cellsInMask(u.cells, visible)) return true;
      }
      for (const e of this.buildingsByPlayer[p.id]!) {
        const index = e & ENTITY_INDEX_MASK;
        const b = buildingStore[index];
        const h = healthStore[index];
        if (!b?.started || !h || h.hp <= 0) continue;
        if (this.cellsInMask(b.cells, visible)) return true;
      }
    }
    return false;
  }

  private updateVisibility(): void {
    // Resolve spans straight into the shared visible/explored buffers.
    for (const [team, diff] of this.teamVisionDiff) {
      if (!this.teamVisionDirty.delete(team)) continue;
      const visible = this.teamVisible.get(team)!;
      const explored = this.teamExplored.get(team)!;
      if (
        this.map.resolveRangeDiff(
          diff,
          visible,
          explored,
          this.teamVisionRows.get(team),
          this.teamVisionRowMax.get(team),
          this.teamVisionVisibleMax.get(team),
          this.teamVisionRowList.get(team),
          this.teamVisionRowMin.get(team),
          this.teamVisionVisibleMin.get(team),
        )
      ) {
        for (const p of this.teamMembers.get(team)!) p.visVersion++;
      }
    }

    // Shared team perception lists are rebuilt only for teams whose snapshots
    // are consumed by bots or explicit callers. Other teams still update the
    // single per-player sawEnemy flag with an early-exit probe.
    for (const [team, visible] of this.teamVisible) {
      if (this.teamEnemyListsActive.has(team)) {
        this.rebuildEnemyLists(team, visible);
      } else {
        const saw = this.teamSawEnemy(team, visible);
        for (const p of this.teamMembers.get(team)!) p.sawEnemy = saw;
      }
    }
  }

  /**
   * Radar intelligence is separate from line of sight: contacts are blips with
   * a last-known position, not visible/targetable entities. Radar coverage is
   * rasterized once per team, then every enemy entity is tested once against
   * that team cover. This avoids scanning the full entity list once per radar
   * building, which dominated late-game radar updates.
   */
  private updateRadar(): void {
    if (this.teamRadarDirty.size > 0) {
      for (const team of this.teamRadarDirty) this.teamRadarDiff.get(team)!.fill(0);
      const active = new Set<number>();
      for (const e of this.buildings) {
        const b = this.ecs.get(e, BuildingC);
        if (!b?.active || b.player < 0) continue;
        const owner = b.player;
        const def = b.def;
        if (!def?.radar) continue;
        const p = this.players[owner];
        if (!p || p.defeated || p.lowPower || !this.teamRadarDirty.has(p.team)) continue;
        this.map.addRangeSpans(
          b.anchor,
          metersToHexes(def.radar.range) + 1,
          this.teamRadarDiff.get(p.team)!,
        );
        active.add(p.team);
      }
      for (const team of this.teamRadarDirty) {
        const coverage = this.teamRadarCoverage.get(team);
        if (coverage) this.map.resolveRangeMask(this.teamRadarDiff.get(team)!, coverage);
        if (active.has(team)) this.teamRadarActive.add(team);
        else this.teamRadarActive.delete(team);
      }
      this.teamRadarDirty.clear();
    }

    for (const [team, coverage] of this.teamRadarCoverage) {
      if (!this.teamRadarActive.has(team)) continue;
      const contacts = this.teamRadarContacts.get(team);
      if (!contacts) continue;
      const record = (
        target: Entity,
        x: number,
        y: number,
        z: number,
        building: boolean,
      ): void => {
        // The caller iterates enemy players and already rejected defeated or
        // same-team players, so no owner/component lookup is needed here.
        const existing = contacts.get(target);
        if (existing) {
          existing.x = x;
          existing.y = y;
          existing.z = z;
          existing.building = building;
          existing.lastSeen = this.tick;
        } else {
          contacts.set(target, {
            entity: target,
            x,
            y,
            z,
            building,
            lastSeen: this.tick,
          });
        }
      };
      for (const p of this.teamEnemyPlayers.get(team)!) {
        if (p.defeated) continue;
        for (const e of this.unitsByPlayer[p.id]!) {
          const u = this.ecs.get(e, UnitC);
          const h = this.ecs.get(e, HealthC);
          if (!u || !h || h.hp <= 0 || u.transport !== 0) continue;
          if (!this.cellsInMask(u.cells, coverage)) continue;
          const tr = this.ecs.get(e, TransformC);
          if (tr) record(e, tr.x, tr.y, tr.z, false);
        }
        for (const e of this.buildingsByPlayer[p.id]!) {
          const b = this.ecs.get(e, BuildingC);
          const h = this.ecs.get(e, HealthC);
          if (!b || !h || h.hp <= 0) continue;
          if (!b.active && !b.started) continue;
          if (!this.cellsInMask(b.cells, coverage)) continue;
          const tr = this.ecs.get(e, TransformC);
          if (tr) record(e, tr.x, tr.y, tr.z, true);
        }
      }
    }

    for (const contacts of this.teamRadarContacts.values()) {
      for (const [entity, contact] of contacts) {
        if (!this.isAlive(entity) || this.tick - contact.lastSeen > RADAR_MEMORY) {
          contacts.delete(entity);
        }
      }
    }
  }

  /**
   * Radar contacts are derived intelligence, not simulation input. The sweep
   * runs lazily at `RADAR_CONTACT_INTERVAL` when a UI asks for blips, so
   * headless lockstep peers never pay for radar scans. Callers must consume
   * the returned scratch array before requesting contacts again.
   */
  getRadarContacts(player: number): readonly RadarContact[] {
    const contacts = this.radarContactScratch;
    contacts.length = 0;
    const p = this.players[player];
    if (!p) return contacts;
    if (
      this.lastRadarUpdateTick < 0 ||
      this.tick - this.lastRadarUpdateTick >= RADAR_CONTACT_INTERVAL
    ) {
      this.lastRadarUpdateTick = this.tick;
      this.updateRadar();
    }
    const entries = this.teamRadarContacts.get(p.team);
    if (entries) for (const contact of entries.values()) contacts.push(contact);
    return contacts;
  }

  // ── Cleanup / defeat / checksums ─────────────────────────────────────────

  private cleanupDead(): void {
    while (this.deadCleanupNeeded) {
      this.deadCleanupNeeded = false;
      let write = 0;
      for (const e of this.units) {
        const h = this.ecs.get(e, HealthC);
        if (!h || h.hp <= 0) {
          this.removeUnit(e);
        } else {
          this.units[write++] = e;
        }
      }
      this.units.length = write;

      write = 0;
      for (const e of this.buildings) {
        const h = this.ecs.get(e, HealthC);
        if (!h || h.hp <= 0) {
          this.removeBuilding(e, false);
        } else {
          this.buildings[write++] = e;
        }
      }
      this.buildings.length = write;
    }
    this.flushDeadTargetCleanup();

    // Projectiles are recycled by their update pass; pooled entities keep
    // their components so firing never allocates or touches the free list.
  }

  /** Clear every order/target lock pointing at handles removed this tick. */
  private flushDeadTargetCleanup(): void {
    const dead = this.pendingDeadTargets;
    if (dead.size === 0) return;
    const unitStore = this.ecs.store(UnitC);
    if (unitStore) {
      for (const e of this.units) {
        const u = unitStore[e & ENTITY_INDEX_MASK];
        if (!u) continue;
        for (let i = u.orders.length - 1; i >= 1; i--) {
          const order = u.orders[i];
          if (order && dead.has(order.target)) u.orders.splice(i, 1);
        }
        while (u.orders[0] && dead.has(u.orders[0].target)) this.finishOrder(u);
        this.refreshWorkerActivity(e, u);
        if (u.target && dead.has(u.target)) {
          u.target = 0;
          u.scanTimer = 0;
        }
      }
    }
    const buildingStore = this.ecs.store(BuildingC);
    if (buildingStore) {
      for (const e of this.buildings) {
        const b = buildingStore[e & ENTITY_INDEX_MASK];
        if (!b || !b.target || !dead.has(b.target)) continue;
        b.target = 0;
        b.scanTimer = 0;
      }
    }
    dead.clear();
  }

  private removeUnit(e: Entity): void {
    this.retractVision(e);
    this.releaseFormationClaimsFor(e);
    const u = this.ecs.get(e, UnitC);
    const tr = this.ecs.get(e, TransformC);
    const h = this.ecs.get(e, HealthC);
    if (!u || !tr) {
      this.ecs.destroy(e);
      return;
    }
    if (u.transport) {
      const carrier = this.ecs.get(u.transport, UnitC);
      const index = carrier?.cargo.indexOf(e) ?? -1;
      if (carrier && index >= 0) carrier.cargo.splice(index, 1);
      u.transport = 0;
    }
    if (u.cargo.length) {
      for (const cargoEntity of u.cargo) {
        const cargo = this.ecs.get(cargoEntity, UnitC);
        const cargoHealth = this.ecs.get(cargoEntity, HealthC);
        if (cargo) {
          cargo.transport = 0;
          cargo.visualRevision++;
        }
        if (cargoHealth) {
          cargoHealth.hp = 0;
          // Cargo dies with the carrier. Replace any stale attacker from
          // before boarding so kill credit follows the actual carrier kill.
          cargoHealth.lastAttacker = h?.lastAttacker ?? -1;
        }
        this.deadCleanupNeeded = true;
      }
      u.cargo.length = 0;
    }
    if (u.def.weapons.length > 0) {
      const scheduledIndex = this.combatUnits.indexOf(e);
      if (scheduledIndex >= 0) this.combatUnits.splice(scheduledIndex, 1);
    }
    u.sleeping = false;
    this.activeSupport.delete(e);
    this.activeWorkers.delete(e);
    // Other units/buildings may still lock this handle or queue orders against
    // it; batch the scans so a splash wipe does not become O(deaths × army).
    this.pendingDeadTargets.add(e);
    this.releaseUnitCells(e, u);
    if (u.domain === DOMAIN_AIR) {
      const air = this.airUnits.indexOf(e);
      if (air >= 0) this.airUnits.splice(air, 1);
    }
    if (u.canBuild) this.plansDirty = true;
    const owner = u.player;
    if (owner >= 0) {
      const list = this.unitsByPlayer[owner];
      if (list) {
        const idx = list.indexOf(e);
        if (idx >= 0) list.splice(idx, 1);
      }
      if (u.domain === DOMAIN_WATER) {
        const waterList = this.waterUnitsByPlayer[owner];
        if (waterList) {
          const idx = waterList.indexOf(e);
          if (idx >= 0) waterList.splice(idx, 1);
        }
      }
      const ownerState = this.players[owner];
      if (ownerState) {
        ownerState.assets = Math.max(0, ownerState.assets - 1);
        ownerState.unitCount = Math.max(0, ownerState.unitCount - 1);
      }
      this.economy.adjustUnit(owner, u.def, -1);
      const killer = h?.lastAttacker ?? -1;
      if (killer >= 0 && killer !== owner && this.players[killer]) this.players[killer].stats.kills++;
      const event = this.deathEvent;
      event.x = tr.x;
      event.y = tr.y;
      event.z = tr.z;
      event.defId = u.def.id;
      event.building = false;
      event.player = owner;
      event.killer = killer;
      event.entity = e;
      this.emit(event);
    }
    this.ecs.destroy(e);
  }

  private removeBuilding(e: Entity, removeFromList = true): void {
    if (removeFromList) {
      const index = this.buildings.indexOf(e);
      if (index >= 0) this.buildings.splice(index, 1);
    }
    this.retractVision(e);
    this.unstartedSites.delete(e);
    this.unstartedBlockedSince.delete(e);
    this.constructionSites.delete(e);
    this.productionBuildings.delete(e);
    this.armedBuildings.delete(e);
    this.repairBuildings.delete(e);
    this.shieldProjectors.delete(e);
    const b = this.ecs.get(e, BuildingC);
    const tr = this.ecs.get(e, TransformC);
    const h = this.ecs.get(e, HealthC);
    if (!b) {
      this.ecs.destroy(e);
      return;
    }
    if (b.started && this.map.setBlocked(b.cells, b.terrain, false)) {
      // A started building owns the blocking bits. Unstarted replacement plans
      // share cells with their host and must not clear the host's block.
      this.invalidateFailedPaths();
    }
    for (const cell of b.cells) {
      if (this.buildingAt[cell] === e) this.buildingAt[cell] = 0;
      this.refreshSurfaceTargetCell(cell);
    }
    const owner = b.player;
    if (owner >= 0) {
      const list = this.buildingsByPlayer[owner];
      if (list) {
        const idx = list.indexOf(e);
        if (idx >= 0) list.splice(idx, 1);
      }
      const ownerState = this.players[owner];
      if (ownerState && b.started) {
        ownerState.assets = Math.max(0, ownerState.assets - 1);
        ownerState.buildingCount = Math.max(0, ownerState.buildingCount - 1);
      }
      if (b.active) {
        const def = b.def;
        this.economy.adjustBuilding(owner, def, -1);
        if (def.radar) {
          this.radarBuildingsByPlayer[owner]?.delete(e);
          this.markRadarDirtyForOwner(owner);
        }
      }
      const killer = h?.lastAttacker ?? -1;
      if (killer >= 0 && killer !== owner && this.players[killer]) this.players[killer].stats.kills++;
      if (tr) {
        const event = this.deathEvent;
        event.x = tr.x;
        event.y = tr.y;
        event.z = tr.z;
        event.defId = b.defId;
        event.building = true;
        event.player = owner;
        event.killer = killer;
        event.entity = e;
        this.emit(event);
      }
    }
    this.clearOrdersTargeting(e);
    this.clearTargetLocks(e);
    this.ecs.destroy(e);
  }

  private checkDefeat(): void {
    if (this.gameOver) return;
    for (const p of this.players) {
      if (p.defeated) continue;
      if (p.assets <= 0) {
        p.defeated = true;
        this.retractPlayerVision(p);
        this.playerDefeatedEvent.player = p.id;
        this.emit(this.playerDefeatedEvent);
      }
    }
    let teamMask = 0;
    let teamCount = 0;
    let lastTeam = -1;
    for (const p of this.players) {
      if (p.defeated) continue;
      const bit = 1 << p.team;
      if (teamMask & bit) continue;
      teamMask |= bit;
      teamCount++;
      lastTeam = p.team;
    }
    if (teamCount <= 1) {
      this.gameOver = true;
      this.winnerTeam = teamCount === 1 ? lastTeam : -1;
      this.gameOverEvent.winnerTeam = this.winnerTeam;
      this.emit(this.gameOverEvent);
    }
  }

  checksum(): number {
    let h = 0x811c9dc5;
    h = fnv1a(h, this.tick);
    h = fnv1a(h, this.seed);
    for (const p of this.players) {
      h = fnv1a(h, p.id);
      h = fnv1a(h, Math.round(p.mass * 16));
      h = fnv1a(h, Math.round(p.energy * 16));
      h = fnv1a(h, p.defeated ? 1 : 0);
      h = fnv1a(h, p.lowPower ? 1 : 0);
      h = fnv1a(h, Math.round(p.workFraction * 1000));
      if (p.bot) h = fnv1a(h, p.bot.rngState());
    }
    const units = this.ecs.store(UnitC)!;
    const transforms = this.ecs.store(TransformC)!;
    const healths = this.ecs.store(HealthC)!;
    const buildings = this.ecs.store(BuildingC)!;
    const projectiles = this.ecs.store(ProjectileC)!;
    const unitIds = this.units;
    const groundAt = this.groundAt;
    const waterAt = this.waterAt;
    const airAt = this.airAt;
    const reservedGround = this.reservedGround;
    const reservedWater = this.reservedWater;
    const reservedAir = this.reservedAir;
    for (const e of unitIds) {
      const index = e & ENTITY_INDEX_MASK;
      const u = units[index];
      const t = transforms[index];
      const hh = healths[index];
      if (!u || !t || !hh) continue;
      h = fnv1a(h, e);
      h = fnv1a(h, u.player);
      h = fnv1a(h, u.cell);
      h = fnv1a(h, u.cells.length);
      const domain = u.domain;
      const occupancy = domain === DOMAIN_GROUND ? groundAt : domain === DOMAIN_WATER ? waterAt : airAt;
      for (const cell of u.cells) {
        h = fnv1a(h, cell);
        h = fnv1a(h, occupancy[cell] ?? 0);
      }
      h = fnv1a(h, u.toCell);
      if (u.toCell >= 0) {
        const reservations =
          domain === DOMAIN_GROUND
            ? reservedGround
            : domain === DOMAIN_WATER
              ? reservedWater
              : reservedAir;
        h = fnv1a(h, reservations[u.toCell] ?? 0);
      }
      h = fnv1a(h, u.path.length);
      h = fnv1a(h, pathChecksum(u.path));
      h = fnv1a(h, u.pathIndex);
      h = fnv1a(h, u.awaitingPath ? 1 : 0);
      h = fnv1a(h, u.pathFailures);
      h = fnv1a(h, Math.round(u.moveT * 1000));
      h = fnv1a(h, Math.round(u.waitTimer * 1000));
      h = fnv1a(h, Math.round(u.stuckTime * 1000));
      h = fnv1a(h, Math.round(u.scanTimer * 1000));
      h = fnv1a(h, Math.round(u.repathTimer * 1000));
      h = fnv1a(h, u.moveAdvance);
      h = fnv1a(h, u.sleeping ? 1 : 0);
      h = fnv1a(h, hh.lastHitTick);
      for (const cooldown of u.weaponCooldowns) h = fnv1a(h, Math.round(cooldown * 1000));
      for (const left of u.burstLeft) h = fnv1a(h, left);
      for (const timer of u.burstTimer) h = fnv1a(h, Math.round(timer * 1000));
      h = fnv1a(h, u.target);
      h = fnv1a(h, u.orders.length);
      for (const order of u.orders) {
        h = hashString(h, order.kind);
        h = fnv1a(h, order.cell);
        h = fnv1a(h, order.target);
        h = fnv1a(h, order.origin);
        h = fnv1a(h, order.follow ?? 0);
      }
      h = fnv1a(h, Math.round(t.x * 128));
      h = fnv1a(h, Math.round(t.z * 128));
      h = fnv1a(h, Math.round(t.yaw * 64));
      h = fnv1a(h, Math.round(hh.hp * 16));
      h = fnv1a(h, Math.round(hh.shield * 16));
      h = fnv1a(h, u.workPaused ? 1 : 0);
      h = fnv1a(h, u.transport);
      h = fnv1a(h, u.cargo.length);
      for (const cargo of u.cargo) h = fnv1a(h, cargo);
    }
    const buildingIds = this.buildings;
    for (const e of buildingIds) {
      const index = e & ENTITY_INDEX_MASK;
      const b = buildings[index];
      const hh = healths[index];
      if (!b || !hh) continue;
      h = fnv1a(h, e);
      h = hashString(h, b.defId);
      h = fnv1a(h, b.started ? 1 : 0);
      h = fnv1a(h, b.active ? 1 : 0);
      h = fnv1a(h, b.replaces);
      h = fnv1a(h, b.anchor);
      h = fnv1a(h, b.cells.length);
      for (const cell of b.cells) h = fnv1a(h, cell);
      const bt = transforms[index];
      if (bt) {
        h = fnv1a(h, Math.round(bt.x * 128));
        h = fnv1a(h, Math.round(bt.z * 128));
        h = fnv1a(h, Math.round(bt.yaw * 64));
      }
      h = fnv1a(h, Math.round(b.assistPower * 100));
      h = fnv1a(h, b.rally);
      h = fnv1a(h, Math.round(b.progress * 1000));
      h = fnv1a(h, b.queue.length);
      for (const item of b.queue) {
        h = hashString(h, item.defId);
        h = fnv1a(h, Math.round(item.progress * 1000));
      }
      h = fnv1a(h, b.repeat ? 1 : 0);
      h = fnv1a(h, b.paused ? 1 : 0);
      h = fnv1a(h, b.repeatCycle.length);
      for (const id of b.repeatCycle) h = hashString(h, id);
      h = fnv1a(h, b.target);
      h = fnv1a(h, Math.round(b.scanTimer * 1000));
      for (const cooldown of b.weaponCooldowns) h = fnv1a(h, Math.round(cooldown * 1000));
      for (const left of b.burstLeft) h = fnv1a(h, left);
      for (const timer of b.burstTimer) h = fnv1a(h, Math.round(timer * 1000));
      h = fnv1a(h, Math.round(hh.hp * 16));
      h = fnv1a(h, Math.round(hh.shield * 16));
      h = fnv1a(h, hh.lastHitTick);
    }
    const projectileIds = this.projectiles;
    for (const e of projectileIds) {
      const index = e & ENTITY_INDEX_MASK;
      const p = projectiles[index];
      const t = transforms[index];
      if (!p || !t) continue;
      h = fnv1a(h, e);
      h = fnv1a(h, Math.round(t.x * 64));
      h = fnv1a(h, Math.round(t.z * 64));
      h = fnv1a(h, p.target);
      h = fnv1a(h, p.owner);
      h = hashString(h, p.kind);
      h = fnv1a(h, Math.round(p.damage * 16));
      h = fnv1a(h, Math.round(p.splash * 16));
      h = fnv1a(h, Math.round(p.speed * 16));
      h = fnv1a(h, p.targetMask);
      h = fnv1a(h, Math.round(p.ttl * 30));
    }
    return h >>> 0;
  }

  // ── Unit footprints ──────────────────────────────────────────────────────

  private unitOccupancy(domain: DomainId): Uint32Array {
    return domain === DOMAIN_GROUND
      ? this.groundAt
      : domain === DOMAIN_WATER
        ? this.waterAt
        : this.airAt;
  }

  private unitReservations(domain: DomainId): Uint32Array {
    return domain === DOMAIN_GROUND
      ? this.reservedGround
      : domain === DOMAIN_WATER
        ? this.reservedWater
        : this.reservedAir;
  }

  private unitFootprintSize(def: UnitDef): number {
    return Math.max(1, Math.min(4, def.hexFootprint ?? 1));
  }

  /** Interior body cells cannot be entered without breaking the chain. */
  private isOwnBodyInterior(u: UnitComp, cell: number): boolean {
    const cells = u.cells;
    for (let i = 1; i < cells.length - 1; i++) {
      if (cells[i] === cell) return true;
    }
    return false;
  }

  private cellFreeForUnitFootprint(cell: number, domain: DomainId, self: Entity): boolean {
    if (cell < 0 || cell >= this.map.cellCount) return false;
    if (domain === DOMAIN_GROUND) {
      if (!this.map.isGroundPassable(cell)) return false;
    } else if (domain === DOMAIN_WATER) {
      if (!this.map.isWaterPassable(cell)) return false;
    }
    if (domain !== DOMAIN_AIR && this.buildingAt[cell] !== 0) return false;
    const occupancy = this.unitOccupancy(domain);
    const reserved = this.unitReservations(domain);
    const occupant = occupancy[cell];
    const reservation = reserved[cell];
    return (
      (occupant === 0 || occupant === self) &&
      (reservation === 0 || reservation === self)
    );
  }

  /** Find a deterministic contiguous head-to-tail run of free cells. */
  private findContiguousUnitCells(
    domain: DomainId,
    head: number,
    count: number,
    self: Entity,
    avoid?: ReadonlySet<number>,
    requireComponent?: number,
  ): number[] | null {
    const componentOk = (cell: number): boolean =>
      requireComponent === undefined ||
      domain === DOMAIN_AIR ||
      this.map.componentOf(domain, cell) === requireComponent;
    if (!this.cellFreeForUnitFootprint(head, domain, self) || !componentOk(head)) return null;
    if (avoid?.has(head)) return null;
    if (count <= 1) return [head];
    const cells = [head];
    const visited = new Set<number>([head]);
    const search = (cell: number): boolean => {
      if (cells.length === count) return true;
      const neighbors: number[] = [];
      const n = this.map.neighborsOf(cell, neighbors);
      for (let i = 0; i < n; i++) {
        const next = neighbors[i];
        if (visited.has(next!) || avoid?.has(next!) || !componentOk(next!)) continue;
        if (!this.cellFreeForUnitFootprint(next!, domain, self)) continue;
        visited.add(next!);
        cells.push(next!);
        if (search(next!)) return true;
        cells.pop();
        visited.delete(next!);
      }
      return false;
    };
    return search(head) ? cells : null;
  }

  /**
   * Find a footprint near a requested head cell. Search radius is in cells and
   * only used when the exact requested anchor cannot fit the tail.
   */
  private findUnitFootprint(
    domain: DomainId,
    center: number,
    count: number,
    self: Entity,
    maxRadius: number,
    avoid?: ReadonlySet<number>,
    requireComponent?: number,
  ): number[] | null {
    for (let radius = 0; radius <= maxRadius; radius++) {
      let found: number[] | null = null;
      this.map.forEachInRingCells(center, radius, (cell) => {
        if (found) return;
        const line = this.findContiguousUnitCells(
          domain,
          cell,
          count,
          self,
          avoid,
          requireComponent,
        );
        if (line) found = line;
      });
      if (found) return found;
    }
    return null;
  }

  /**
   * Replace a unit's occupied cells. Used for spawn, movement completion,
   * transport unload and building-footprint displacement.
   */
  private applyUnitCells(
    entity: Entity,
    u: UnitComp,
    nextCells: number[],
  ): void {
    if (!nextCells.length) return;
    const previous = u.cells;
    const occupancy = this.unitOccupancy(u.domain);
    const reserved = this.unitReservations(u.domain);
    for (const cell of previous) {
      if (!nextCells.includes(cell) && occupancy[cell] === entity) occupancy[cell] = 0;
    }
    for (const cell of nextCells) {
      const occupant = occupancy[cell];
      if (occupant === 0 || occupant === entity) {
        occupancy[cell] = entity;
        continue;
      }
      // A simultaneous single-cell swap/pass can complete in the same tick.
      // The other mover has already vacated (or will vacate) this cell; claim
      // it now so the authoritative occupancy cannot lose a unit. Multi-cell
      // movers are never admitted as pass-through blockers.
      const other = this.ecs.get(occupant!, UnitC);
      if (other && other.domain === u.domain && other.toCell >= 0 && other.toCell !== cell) {
        occupancy[cell] = entity;
      }
    }
    if (u.toCell >= 0 && reserved[u.toCell] === entity) reserved[u.toCell] = 0;
    for (const cell of previous) {
      if (u.domain === DOMAIN_AIR) this.refreshAirTargetCell(cell);
      else this.refreshSurfaceTargetCell(cell);
    }
    for (const cell of nextCells) {
      if (previous.includes(cell)) continue;
      if (u.domain === DOMAIN_AIR) this.refreshAirTargetCell(cell);
      else this.refreshSurfaceTargetCell(cell);
    }
    u.cells = nextCells;
    u.cell = nextCells[0]!;
  }

  /** Release every occupied/reserved cell, e.g. on death or transport load. */
  private releaseUnitCells(entity: Entity, u: UnitComp): void {
    const occupancy = this.unitOccupancy(u.domain);
    const reserved = this.unitReservations(u.domain);
    for (const cell of u.cells) {
      if (occupancy[cell] === entity) occupancy[cell] = 0;
      if (reserved[cell] === entity) reserved[cell] = 0;
      if (u.domain === DOMAIN_AIR) this.refreshAirTargetCell(cell);
      else this.refreshSurfaceTargetCell(cell);
    }
    if (u.cell >= 0 && !u.cells.includes(u.cell)) {
      if (occupancy[u.cell] === entity) occupancy[u.cell] = 0;
      if (reserved[u.cell] === entity) reserved[u.cell] = 0;
      if (u.domain === DOMAIN_AIR) this.refreshAirTargetCell(u.cell);
      else this.refreshSurfaceTargetCell(u.cell);
    }
    if (u.toCell >= 0 && reserved[u.toCell] === entity) reserved[u.toCell] = 0;
    u.cells = [];
  }

  // ── Spawning ─────────────────────────────────────────────────────────────

  private createUnit(player: number, defId: string, cell: number): Entity {
    const def = UNIT_DEFS[defId];
    if (!def) return 0;
    const domain = domainForUnit(def);
    if (cell < 0 || cell >= this.map.cellCount) return 0;
    const footprint = this.unitFootprintSize(def);
    const component = domain === DOMAIN_AIR ? undefined : this.map.componentOf(domain, cell);
    const cells = this.findUnitFootprint(
      domain,
      cell,
      footprint,
      0,
      footprint > 1 ? Math.max(16, footprint * 2) : 0,
      undefined,
      component,
    );
    if (!cells) return 0;
    const head = cells[0]!;
    const tail = cells[cells.length - 1]!;
    const yaw =
      cells.length > 1
        ? Math.atan2(
            this.map.centerX(head) - this.map.centerX(tail),
            this.map.centerZ(head) - this.map.centerZ(tail),
          )
        : 0;
    const e = this.ecs.create();
    const x = this.map.centerX(head);
    const z = this.map.centerZ(head);
    const y = domain === DOMAIN_AIR ? (def.altitude ?? 18) : this.map.standY(head, domain);
    this.ecs.add(e, TransformC, {
      x,
      y,
      z,
      px: x,
      py: y,
      pz: z,
      yaw,
      pyaw: yaw,
      turretYaw: 0,
      pturretYaw: 0,
      scaleY: 1,
    });
    this.ecs.add(e, HealthC, {
      hp: def.hp,
      maxHp: def.hp,
      shield: 0,
      maxShield: 0,
      shieldRegen: 0,
      lastHitTick: -9999,
      lastAttacker: -1,
    });
    this.ecs.add(e, UnitC, {
      def,
      entity: e,
      player,
      domain,
      speed: def.speed,
      vision: def.vision,
      cell: head,
      cells,
      cellsScratch: [],
      toCell: -1,
      moveT: 0,
      moveAdvance: 1,
      moveFromX: x,
      moveFromY: y,
      moveFromZ: z,
      moveToX: x,
      moveToY: y,
      moveToZ: z,
      moveDistance: HEX_SPACING,
      moveSlopeSpeed: def.speed,
      target: 0,
      orders: [],
      path: [],
      pathIndex: 0,
      awaitingPath: false,
      pathRequest: 0,
      pathFailures: 0,
      weaponCooldowns: def.weapons.map(() => 0),
      burstLeft: def.weapons.map(() => 0),
      burstTimer: def.weapons.map(() => 0),
      scanTimer: (e & 7) * TICK_DT * 0.5,
      sleeping: false,
      stuckTime: 0,
      repathTimer: 0,
      buildPower: def.buildPower ?? 0,
      workCanTarget: 0,
      workCanResult: false,
      workRangeTarget: 0,
      workRangeTargetCell: -1,
      workRangeSelfCell: -1,
      workRangeResult: false,
      canBuild: !!def.canBuild,
      builderTier: def.builderTier ?? 1,
      waitTimer: 0,
      workPaused: false,
      visualRevision: 0,
      cargo: [],
      transport: 0,
    });
    const occupancy = this.unitOccupancy(domain);
    for (const footprintCell of cells) {
      occupancy[footprintCell] = e;
      if (domain === DOMAIN_AIR) this.refreshAirTargetCell(footprintCell);
      else this.refreshSurfaceTargetCell(footprintCell);
    }
    this.applyVision(e);
    this.units.push(e);
    if (def.weapons.length > 0) this.combatUnits.push(e);
    this.unitsByPlayer[player]?.push(e);
    if (domain === DOMAIN_WATER) this.waterUnitsByPlayer[player]?.push(e);
    const p = this.players[player];
    if (p) {
      p.assets++;
      p.unitCount++;
    }
    this.economy.adjustUnit(player, def, 1);
    if (domain === DOMAIN_AIR) this.airUnits.push(e);
    return e;
  }

  private createBuilding(
    player: number,
    defId: string,
    anchor: number,
    complete: boolean,
    ignoreUnits = false,
  ): Entity {
    const def = BUILDING_DEFS[defId];
    if (!def) return 0;
    const placement = this.placement.check(defId, anchor, player, ignoreUnits);
    if (!placement.ok) return 0;
    const cells = placement.cells;
    const replaces = placement.replace ?? 0;
    if (!complete) {
      // Unstarted plans are not in buildingAt, so placement alone cannot see
      // them. Reject a second plan whose footprint overlaps an existing plan
      // from the same player instead of creating a site that will be cancelled
      // as soon as either plan starts.
      for (const site of this.unstartedSites) {
        const plan = this.ecs.get(site, BuildingC);
        if (!plan || plan.started || plan.player !== player) continue;
        for (const occupied of plan.cells) {
          if (cells.includes(occupied)) return 0;
        }
      }
    }
    const e = this.ecs.create();
    if (complete) {
      this.map.setBlocked(cells, def.terrain, true);
      for (const cell of cells) this.buildingAt[cell] = e;
    }
    // The command hex is the model origin. Averaging occupied cell centers
    // put even-width plots on a hex vertex, leaving models between tiles.
    const x = this.map.centerX(anchor);
    const z = this.map.centerZ(anchor);
    const y = def.terrain === 'water' ? WATER_Y : this.map.cellY(anchor);
    this.ecs.add(e, TransformC, {
      x,
      y,
      z,
      px: x,
      py: y,
      pz: z,
      yaw: BUILDING_YAW,
      pyaw: BUILDING_YAW,
      turretYaw: 0,
      pturretYaw: 0,
      scaleY: complete ? 1 : 0.15,
    });
    const maxHp = def.hp;
    this.ecs.add(e, HealthC, {
      hp: complete ? maxHp : Math.max(1, maxHp * 0.12),
      maxHp,
      shield: 0,
      maxShield: 0,
      shieldRegen: 0,
      lastHitTick: -9999,
      lastAttacker: -1,
    });
    this.ecs.add(e, BuildingC, {
      defId: def.id,
      def,
      player,
      anchor,
      cells,
      terrain: def.terrain,
      active: complete,
      started: complete,
      replaces: complete ? 0 : replaces,
      progress: complete ? 1 : 0,
      queue: [],
      repeat: false,
      repeatCycle: [],
      paused: false,
      assistPower: 0,
      rally: -1,
      target: 0,
      scanTimer: (e & 7) * TICK_DT * 0.5,
      weaponCooldowns: def.weapons.map(() => 0),
      burstLeft: def.weapons.map(() => 0),
      burstTimer: def.weapons.map(() => 0),
    });
    this.buildings.push(e);
    this.buildingsByPlayer[player]?.push(e);
    if (!complete) {
      this.unstartedSites.add(e);
      this.constructionSites.add(e);
    }
    if (def.weapons.length > 0) this.armedBuildings.add(e);
    if (def.repairAura) this.repairBuildings.add(e);
    if (def.shield) this.shieldProjectors.add(e);
    const p = this.players[player];
    if (p && complete) {
      p.assets++;
      p.buildingCount++;
      this.economy.adjustBuilding(player, def, 1);
      if (def.radar) {
        this.radarBuildingsByPlayer[player]?.add(e);
        this.markRadarDirtyForOwner(player);
      }
    }
    if (complete) {
      for (const cell of cells) this.refreshSurfaceTargetCell(cell);
      this.applyVision(e);
    }
    return e;
  }

  /**
   * Remote build plans are invisible reservations until a builder starts them.
   * If their builders are stopped, reassigned or killed, clear the reservation
   * so it cannot permanently block future placement.
   */
  private pruneUnstartedSites(): void {
    if (this.unstartedSites.size === 0) return;
    const assigned = this.assignedSites;
    assigned.begin();
    // Only units with construction/repair/assist orders are maintained in
    // activeWorkers, so this avoids scanning the whole army every 30 ticks.
    for (const e of this.activeWorkers) {
      const u = this.ecs.get(e, UnitC);
      if (!u) continue;
      for (const order of u.orders) {
        if (order.kind !== 'build' && order.kind !== 'assist' && order.kind !== 'repair') continue;
        if (!order.target) continue;
        assigned.add(order.target);
      }
    }
    // The set already holds the only candidates. Scanning every building was
    // O(all structures) per prune even though unstarted plans are rare.
    for (const e of this.unstartedSites) {
      const b = this.ecs.get(e, BuildingC);
      if (!b || b.started) {
        this.unstartedSites.delete(e);
        continue;
      }
      if (assigned.has(e)) continue;
      this.discardUnstartedSite(e, b);
    }
  }

  private markBuildingStarted(e: Entity, b: BuildingComp, owner: number): boolean {
    if (b.started) return true;
    let replaces = b.replaces;
    if (replaces !== 0) {
      const previous = this.ecs.get(replaces, BuildingC);
      const previousHealth = this.ecs.get(replaces, HealthC);
      const canReplace =
        !!previous &&
        !!previousHealth &&
        previousHealth.hp > 0 &&
        previous.active &&
        previous.player === owner &&
        previous.defId === b.def.replaces;
      if (!canReplace) {
        // If the T1 was destroyed, there is nothing left to replace; continue
        // as an ordinary site. If it still occupies its cell, stay deferred.
        if (previous) return false;
        b.replaces = 0;
        replaces = 0;
      }
    }
    for (const cell of b.cells) {
      const occupant = this.buildingAt[cell];
      if (occupant !== 0 && occupant !== e && occupant !== replaces) return false;
    }
    // Reject non-evictable units and all reservations before moving anyone.
    const ownerTeam = this.players[owner]?.team;
    if (ownerTeam === undefined) return false;
    for (const cell of b.cells) {
      for (const occupancy of [this.groundAt, this.waterAt]) {
        const occupant = occupancy[cell] ?? 0;
        if (occupant === 0 || occupant === e) continue;
        const u = this.ecs.get(occupant, UnitC);
        const evictable =
          !!u &&
          this.players[u.player]?.team === ownerTeam &&
          ((occupancy === this.groundAt && u.domain === DOMAIN_GROUND) ||
            (occupancy === this.waterAt && u.domain === DOMAIN_WATER));
        if (!evictable) return false;
      }
      if (this.reservedGround[cell] !== 0 || this.reservedWater[cell] !== 0) return false;
    }
    if (!this.evictFriendlyUnitsFromFootprint(b, owner)) return false;
    for (const cell of b.cells) {
      if (
        this.groundAt[cell] !== 0 ||
        this.waterAt[cell] !== 0 ||
        this.reservedGround[cell] !== 0 ||
        this.reservedWater[cell] !== 0
      ) {
        return false;
      }
    }
    if (replaces !== 0) {
      const replacedHealth = this.ecs.get(replaces, HealthC);
      if (replacedHealth) replacedHealth.lastAttacker = -1;
      this.removeBuilding(replaces);
    }
    b.replaces = 0;
    b.started = true;
    this.unstartedSites.delete(e);
    this.unstartedBlockedSince.delete(e);
    if (b.def?.repairAura) this.repairBuildings.add(e);
    for (const cell of b.cells) this.buildingAt[cell] = e;
    this.map.setBlocked(b.cells, b.terrain, true);
    for (const cell of b.cells) this.refreshSurfaceTargetCell(cell);
    const p = this.players[owner];
    if (p) {
      p.assets++;
      p.buildingCount++;
    }
    this.cancelOverlappingTeamPlans(e, b, owner);
    return true;
  }

  /**
   * When a site is ready to start, friendly units standing in its footprint are
   * displaced to the nearest free hex of the same domain outside the footprint.
   * Enemy occupants are never displaced; they remain a real obstruction.
   */
  private evictFriendlyUnitsFromFootprint(b: BuildingComp, owner: number): boolean {
    const team = this.players[owner]?.team;
    if (team === undefined) return true;
    const water = b.terrain === 'water';
    const occupancy = water ? this.waterAt : this.groundAt;
    const footprint = new Set(b.cells);
    const planned = new Set(footprint);
    const seen = new Set<Entity>();
    const moves: Array<{ entity: Entity; cells: number[] }> = [];
    for (const cell of b.cells) {
      const occupant = occupancy[cell]!;
      if (occupant === 0 || seen.has(occupant)) continue;
      seen.add(occupant);
      const u = this.ecs.get(occupant, UnitC);
      if (!u || (water ? u.domain !== DOMAIN_WATER : u.domain !== DOMAIN_GROUND)) continue;
      if (this.players[u.player]?.team !== team) continue;
      const cells = this.findUnitFootprint(
        u.domain,
        u.cell,
        this.unitFootprintSize(u.def),
        occupant,
        80,
        planned,
        this.map.componentOf(u.domain, u.cell),
      );
      if (!cells) return false;
      for (const next of cells) planned.add(next);
      moves.push({ entity: occupant, cells });
    }
    for (const move of moves) {
      if (!this.relocateUnitOutsideFootprint(move.entity, footprint, move.cells)) return false;
    }
    return true;
  }

  private relocateUnitOutsideFootprint(
    entity: Entity,
    footprint: ReadonlySet<number>,
    targetCells?: readonly number[],
  ): boolean {
    const u = this.ecs.get(entity, UnitC);
    const tr = this.ecs.get(entity, TransformC);
    const h = this.ecs.get(entity, HealthC);
    if (!u || !tr || !h || h.hp <= 0) return false;
    const from = u.cell;
    const cells =
      targetCells ??
      this.findUnitFootprint(
        u.domain,
        from,
        this.unitFootprintSize(u.def),
        entity,
        80,
        footprint,
        this.map.componentOf(u.domain, from),
      );
    if (!cells?.length) return false;
    const to = cells[0]!;
    this.applyUnitCells(entity, u, [...cells]);
    u.toCell = -1;
    u.moveT = 0;
    u.moveAdvance = 1;
    u.path = EMPTY_PATH;
    u.pathIndex = 0;
    u.awaitingPath = false;
    u.repathTimer = 0;
    u.waitTimer = 0;
    u.stuckTime = 0;
    const x = this.map.centerX(to);
    const z = this.map.centerZ(to);
    const y = this.map.standY(to, u.domain);
    tr.x = x;
    tr.z = z;
    tr.y = y;
    tr.px = x;
    tr.pz = z;
    tr.py = y;
    u.visualRevision++;
    this.refreshVision(entity);
    return true;
  }

  /** A started site wins over any teammate plans sharing its footprint. */
  private cancelOverlappingTeamPlans(started: Entity, b: BuildingComp, owner: number): void {
    const team = this.players[owner]?.team;
    if (team === undefined) return;
    const occupied = new Set(b.cells);
    for (const other of [...this.unstartedSites]) {
      if (other === started) continue;
      const ob = this.ecs.get(other, BuildingC);
      if (!ob || ob.started) continue;
      const otherOwner = ob.player;
      if (this.players[otherOwner]?.team !== team) continue;
      if (!ob.cells.some((cell) => occupied.has(cell))) continue;
      this.discardUnstartedSite(other, ob);
    }
  }

  /** Plans have no map reservation, so this only removes their entity/indexes. */
  private discardUnstartedSite(e: Entity, b: BuildingComp): void {
    this.unstartedSites.delete(e);
    this.unstartedBlockedSince.delete(e);
    this.constructionSites.delete(e);
    this.armedBuildings.delete(e);
    this.repairBuildings.delete(e);
    this.shieldProjectors.delete(e);
    const owner = b.player;
    if (owner >= 0) {
      const list = this.buildingsByPlayer[owner];
      const idx = list?.indexOf(e) ?? -1;
      if (idx >= 0) list!.splice(idx, 1);
    }
    for (const cell of b.cells) {
      if (this.buildingAt[cell] === e) this.buildingAt[cell] = 0;
    }
    this.refreshSurfaceTargetCell(b.anchor);
    this.pendingDeadTargets.add(e);
    this.ecs.destroy(e);
    const idx = this.buildings.indexOf(e);
    if (idx >= 0) this.buildings.splice(idx, 1);
  }

  private planBlockedByStartedSite(e: Entity, b: BuildingComp): boolean {
    for (const cell of b.cells) {
      const occupant = this.buildingAt[cell];
      // A queued replacement is allowed to coexist with the T1 it will replace.
      if (occupant !== 0 && occupant !== e && occupant !== b.replaces) return true;
    }
    return false;
  }

}

function wrapAngle(a: number): number {
  if (a <= Math.PI && a >= -Math.PI) return a;
  a %= Math.PI * 2;
  if (a > Math.PI) a -= Math.PI * 2;
  else if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function metersToHexes(meters: number): number {
  return Math.max(1, Math.ceil(meters / HEX_SPACING));
}

const PATH_CHECKSUM_CACHE = new WeakMap<readonly number[], number>();

/**
 * Path arrays are immutable once assigned: movement advances an index and
 * stale routes are replaced rather than truncated. Hash each route once per
 * process and reuse it across every unit and checksum cycle. Cached group
 * routes are shared by many units, so this removes long FNV passes from the
 * 30-tick network checksum.
 */
function pathChecksum(path: readonly number[]): number {
  const cached = PATH_CHECKSUM_CACHE.get(path);
  if (cached !== undefined) return cached;
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) h = fnv1a(h, path[i]!);
  PATH_CHECKSUM_CACHE.set(path, h);
  return h;
}

/** Content hashes are reused for every checksum; the string set is bounded. */
const STRING_HASH_CACHE = new Map<string, number>();

function hashString(hash: number, value: string): number {
  let content = STRING_HASH_CACHE.get(value);
  if (content === undefined) {
    content = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) content = fnv1a(content, value.charCodeAt(i));
    STRING_HASH_CACHE.set(value, content);
  }
  return fnv1a(hash, content);
}
