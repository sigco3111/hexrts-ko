/**
 * Content definitions. Authored tables are normalized by import-time pricing
 * passes, and bot planning caches a few derived fields on shared definitions.
 * No per-match simulation state lives here. Values are intentionally close to
 * Supreme Commander / Beyond All Reason: continuous economy, build power,
 * explicit T1/T2 structures and T3 experimentals.
 */

import type { FootprintKind } from './footprints';

export type Domain = 'ground' | 'air' | 'water';
export type ProjectileKind = 'bullet' | 'shell' | 'missile' | 'beam';
export type BuildingCategory = 'economy' | 'production' | 'defence' | 'intel' | 'utility';

export interface Cost {
  mass: number;
  energy: number;
}

export interface WeaponDef {
  name: string;
  damage: number;
  range: number;
  minRange?: number;
  cooldown: number;
  burst: number;
  burstInterval: number;
  projectile: ProjectileKind;
  speed: number;
  targets: Domain[];
  /** Precomputed DomainId bit mask. Ground=1, Air=2, Water=4. */
  targetMask?: number;
  splash?: number;
  turret?: boolean;
  /** Extra y offset used by renderer for muzzle flash. */
  muzzleY?: number;
  /** Multiplier for shell arc height; higher = slower-looking lofted trajectory. */
  arcScale?: number;
  /** Precomputed fixed squared range. */
  rangeSq?: number;
}

export interface UnitDef {
  id: string;
  name: string;
  role: string;
  desc: string;
  domain: Domain;
  tier: 1 | 2 | 3;
  cost: Cost;
  buildTime: number;
  hp: number;
  speed: number;
  vision: number;
  /** Contiguous hexes occupied by the unit, including its anchor cell. */
  hexFootprint?: number;
  weapons: WeaponDef[];
  /** Precomputed union of weapon target masks. */
  targetMask?: number;
  /** Longest raw weapon range. */
  maxWeaponRange?: number;
  buildPower?: number;
  canBuild?: boolean;
  /** Builder tech level; gates advanced structures. */
  builderTier?: 1 | 2;
  /** Cargo slots carried by an air transport. */
  transportCapacity?: number;
  /** Cargo slots this unit occupies when loaded. */
  transportSlots?: number;
  /** Explicitly excludes oversized or command units from airlift. */
  transportable?: boolean;
  /** Vehicles may be traversed by rifle squads without sharing their hex. */
  vehicle?: boolean;
  /** Rifle squads may pass through friendly vehicle hexes but cannot stop there. */
  passThroughVehicles?: boolean;
  /** Passive income for commander-like units. */
  massIncome?: number;
  energyIncome?: number;
  /** Passive hp/s regeneration. */
  passiveRegen?: number;
  /** Cached combat-power rating used by bot planning. */
  power?: number;
  icon: string;
  hotkey?: string;
  altitude?: number;
}

export interface BuildingDef {
  id: string;
  name: string;
  role: string;
  desc: string;
  category: BuildingCategory;
  /** Roster tier: T1/T2 are separate structures, T3 is the experimental gantry. */
  tier: 1 | 2 | 3;
  cost: Cost;
  buildTime: number;
  hp: number;
  vision: number;
  footprint: FootprintKind;
  terrain: 'land' | 'water';
  weapons: WeaponDef[];
  /** Precomputed union of weapon target masks. */
  targetMask?: number;
  /** Longest raw weapon range. */
  maxWeaponRange?: number;
  /** Requires and extracts a mass deposit (T1/T2 extractor). */
  extractor?: boolean;
  massIncome?: number;
  energyIncome?: number;
  energyUse?: number;
  storage?: number;
  production?: {
    units: string[];
    buildPower: number;
  };
  shield?: {
    radius: number;
    strength: number;
    regen: number;
  };
  icon: string;
  hotkey?: string;
  /** This structure can replace a completed structure of the named type. */
  replaces?: string;
  /** May also be placed directly when the replaced structure was never built. */
  allowsDirectPlacement?: boolean;
  /** Radar intelligence range; does not grant normal LOS. */
  radar?: {
    range: number;
  };
  /** Continuous energy-to-mass conversion for fabricators. */
  energyToMass?: {
    energyPerSecond: number;
    massPerSecond: number;
  };
  /** Overrides the default tier gate on builders. */
  requiredBuilderTier?: 1 | 2;
  /**
   * Water-only structures need a naval constructor, even if land builders are
   * selected. The first naval yard is intentionally exempt so a land builder
   * can establish the naval production chain from shore.
   */
  requiredBuilderDomain?: 'water';
  /** Repairs friendly naval units in radius while active. */
  repairAura?: { radius: number; hpPerSecond: number };
}

/** True when a builder's tier and domain satisfy a structure's requirements. */
export function builderCanConstruct(
  def: BuildingDef,
  tier: number,
  domain: 'ground' | 'air' | 'water',
): boolean {
  if (def.requiredBuilderDomain && def.requiredBuilderDomain !== domain) return false;
  return tier >= requiredBuilderTier(def);
}

/** Builder level required for a structure; T2 factories override the tier gate. */
export function requiredBuilderTier(def: BuildingDef): 1 | 2 {
  return def.requiredBuilderTier ?? (def.tier >= 2 ? 2 : 1);
}

/**
 * Structures are authored with their front along local +Z. Rotating by 30°
 * points that axis at a neighbouring pointy-top hex face instead of a vertex.
 */
export const BUILDING_YAW = Math.PI / 6;

export const TEAM_COLORS = [0x4ea1ff, 0xff5a4e, 0x56d99a, 0xffb84d];

export const UNIT_DEFS: Record<string, UnitDef> = {
  commander: {
    id: 'commander',
    name: '지휘 메카',
    role: '지휘 메카 / 공병',
    desc: '중량급 지휘 워커. 건설, 전투, 기본 소규모 경제 공급을 맡는다. 파괴되어도 패배가 아니라 차질일 뿐이다.',
    domain: 'ground',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 3150,
    speed: 5.4,
    vision: 0,
    weapons: [
      {
        name: '아크 랜스',
        damage: 55,
        range: 0,
        cooldown: 1.8,
        burst: 1,
        burstInterval: 0,
        projectile: 'beam',
        speed: 0,
        targets: ['ground', 'water', 'air'],
        turret: true,
        muzzleY: 3.4,
      },
    ],
    buildPower: 2.2,
    canBuild: true,
    builderTier: 1,
    transportable: false,
    massIncome: 3.4,
    energyIncome: 52,
    passiveRegen: 17.5,
    icon: 'commander',
  },
  engineer: {
    id: 'engineer',
    name: '공병',
    role: '건설 유닛',
    desc: '구조물을 건설하고 수리한다. 다른 건설 유닛을 지원하면 건설이 빨라진다.',
    domain: 'ground',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 130,
    speed: 8.5,
    vision: 0,
    weapons: [],
    buildPower: 1.15,
    canBuild: true,
    vehicle: true,
    icon: 'engineer',
    hotkey: 'G',
  },

  engineer2: {
    id: 'engineer2',
    name: '야전 공병',
    role: '2티어 건설 유닛',
    desc: '고급 건설 유닛. 실드 방어 시설, 센서, 물류, 전력 변환 시설, 실험 갠트리를 건설한다.',
    domain: 'ground',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 240,
    speed: 7.2,
    vision: 0,
    weapons: [],
    buildPower: 5.7,
    canBuild: true,
    builderTier: 2,
    vehicle: true,
    icon: 'engineer2',
    hotkey: 'Z',
  },
  infantry: {
    id: 'infantry',
    name: '소총 분대',
    role: '일반 보병',
    desc: '싸고 수가 많다. 집중 사격에 강하지만 범위 피해에 취약하다.',
    domain: 'ground',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 95,
    speed: 6.4,
    vision: 0,
    weapons: [
      {
        name: '소총',
        damage: 5.0,
        range: 0,
        cooldown: 1.1,
        burst: 3,
        burstInterval: 0.09,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground'],
        muzzleY: 1.2,
      },
    ],
    passThroughVehicles: true,
    icon: 'infantry',
    hotkey: 'Q',
  },
  scout: {
    id: 'scout',
    name: '정찰 차량',
    role: '정찰 차량',
    desc: '빠르고 약하지만 시야가 길다. 빈틈을 찾는 데 탁월하다.',
    domain: 'ground',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 150,
    speed: 15,
    vision: 0,
    weapons: [
      {
        name: '기관포',
        damage: 6.5,
        range: 0,
        cooldown: 0.9,
        burst: 2,
        burstInterval: 0.1,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground'],
        turret: true,
        muzzleY: 1.4,
      },
    ],
    vehicle: true,
    icon: 'scout',
    hotkey: 'W',
  },
  apc: {
    id: 'apc',
    name: 'APC',
    role: '장갑 전열 차량',
    desc: '제압 사격포를 갖춘 튼튼한 경장갑 차체. 전열을 지키며 공중 수송이 가능하다.',
    domain: 'ground',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 340,
    speed: 10.5,
    vision: 0,
    weapons: [
      {
        name: '중기관총',
        damage: 6,
        range: 0,
        cooldown: 0.75,
        burst: 4,
        burstInterval: 0.08,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground'],
        turret: true,
        muzzleY: 1.8,
      },
    ],
    transportSlots: 2,
    vehicle: true,
    icon: 'apc',
    hotkey: 'E',
  },
  tank: {
    id: 'tank',
    name: 'MBT 뱅가드',
    role: '주력 전차',
    desc: '장갑 선봉. 120mm 주포가 차량과 구조물을 찢어 놓는다.',
    domain: 'ground',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 680,
    speed: 8.4,
    vision: 0,
    weapons: [
      {
        name: '120mm 주포',
        damage: 62,
        range: 0,
        cooldown: 2.1,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 3.5,
        turret: true,
        muzzleY: 2.0,
      },
      {
        name: '동축 기관총',
        damage: 3.5,
        range: 0,
        cooldown: 0.8,
        burst: 2,
        burstInterval: 0.08,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground'],
        turret: true,
        muzzleY: 2.2,
      },
    ],
    transportSlots: 2,
    vehicle: true,
    icon: 'tank',
    hotkey: 'Q',
  },
  artillery: {
    id: 'artillery',
    name: '롱보우 자주포',
    role: '기동 포병',
    desc: '느리고 높게 포물선을 그리는 장거리 간접 사격. 약하고 시야가 짧아 관측병과 호위가 필요하다.',
    domain: 'ground',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 260,
    speed: 6.2,
    vision: 0,
    weapons: [
      {
        name: '155mm 곡사포',
        damage: 90,
        range: 0,
        minRange: 0,
        cooldown: 7.0,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 6.5,
        turret: true,
        arcScale: 2.0,
        muzzleY: 2.1,
      },
    ],
    transportSlots: 2,
    vehicle: true,
    icon: 'artillery',
    hotkey: 'T',
  },
  aa: {
    id: 'aa',
    name: '이지스 대공차',
    role: '대공 차량',
    desc: '레이더 유도 지대공 미사일. 지상 목표는 공격할 수 없다.',
    domain: 'ground',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 230,
    speed: 11,
    vision: 0,
    weapons: [
      {
        name: '지대공 미사일 랙',
        damage: 60,
        range: 0,
        cooldown: 2.6,
        burst: 2,
        burstInterval: 0.35,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        turret: true,
        muzzleY: 2.3,
      },
    ],
    transportSlots: 2,
    vehicle: true,
    icon: 'aa',
    hotkey: 'Y',
  },
  heavy: {
    id: 'heavy',
    name: '공성 워커',
    role: '돌격 워커',
    desc: '3티어 2족 보행 돌격 플랫폼. 쌍포와 강화 차체를 갖췄다.',
    domain: 'ground',
    tier: 3,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1700,
    speed: 5.6,
    vision: 0,
    weapons: [
      {
        name: '쌍열 가우스',
        damage: 80,
        range: 0,
        cooldown: 2.4,
        burst: 2,
        burstInterval: 0.18,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 3,
        turret: true,
        muzzleY: 3.2,
      },
      {
        name: '대공 포드',
        damage: 25,
        range: 0,
        cooldown: 1.4,
        burst: 1,
        burstInterval: 0,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        muzzleY: 3.8,
      },
    ],
    transportable: false,
    icon: 'heavy',
    hotkey: 'U',
  },


  titan: {
    id: 'titan',
    name: '타이탄 공성 메카',
    role: '실험형 돌격 메카',
    desc: '갠트리에서 건조하는 공성 워커. 근접 방어 포대를 갖춘 거대한 직사 화력 플랫폼.',
    domain: 'ground',
    tier: 3,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 6500,
    speed: 5.0,
    vision: 0,
    weapons: [
      {
        name: '공성포',
        damage: 320,
        range: 0,
        cooldown: 5.0,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 6,
        turret: true,
        muzzleY: 4.0,
        arcScale: 1.4,
      },
      {
        name: '점 방어 어레이',
        damage: 15,
        range: 0,
        cooldown: 0.5,
        burst: 4,
        burstInterval: 0.06,
        projectile: 'bullet',
        speed: 0,
        targets: ['air'],
        turret: true,
        muzzleY: 4.2,
      },
    ],
    transportable: false,
    icon: 'titan',
    hotkey: 'X',
  },
  behemoth: {
    id: 'behemoth',
    name: '베히모스 요새',
    role: '실험형 이동 요새',
    desc: '거대 주포와 전략 VLS 포대를 갖춘 이동 요새. 극도로 비싸고 느리다.',
    domain: 'ground',
    tier: 3,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 11000,
    speed: 4.0,
    vision: 0,
    weapons: [
      {
        name: '매크로 캐논',
        damage: 600,
        range: 0,
        cooldown: 8.0,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 10,
        turret: true,
        muzzleY: 5.0,
        arcScale: 1.6,
      },
      {
        name: 'VLS 포대',
        damage: 75,
        range: 0,
        cooldown: 3.0,
        burst: 4,
        burstInterval: 0.3,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        muzzleY: 4.8,
      },
    ],
    transportable: false,
    icon: 'behemoth',
    hotkey: 'C',
  },

  // ── Air ────────────────────────────────────────────────────────────────
  drone: {
    id: 'drone',
    name: '고스트 드론',
    role: '정찰 무인기',
    desc: '싸고 빠르며 비무장이다. 센서 장비로 최전선 너머까지 멀리 본다.',
    domain: 'air',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 65,
    speed: 26,
    vision: 0,
    weapons: [],
    altitude: 17,
    icon: 'drone',
    hotkey: 'Q',
  },
  attackdrone: {
    id: 'attackdrone',
    name: '스트라이크 드론',
    role: '공격 무인기',
    desc: '저비용 공대지 미사일 플랫폼. 빠르고 소모용이다.',
    domain: 'air',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 140,
    speed: 20,
    vision: 0,
    weapons: [
      {
        name: '헬파이어 포드',
        damage: 34,
        range: 0,
        cooldown: 2.4,
        burst: 2,
        burstInterval: 0.25,
        projectile: 'missile',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 3,
        muzzleY: 0.4,
      },
    ],
    altitude: 15,
    icon: 'attackdrone',
    hotkey: 'W',
  },
  fighter: {
    id: 'fighter',
    name: '인터셉터',
    role: '공중 우세기',
    desc: '장거리 공대공 미사일을 단 고속 제트기. 공중 목표만 공격한다.',
    domain: 'air',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 280,
    speed: 42,
    vision: 0,
    weapons: [
      {
        name: '공대공 미사일 포대',
        damage: 62,
        range: 0,
        cooldown: 2.1,
        burst: 2,
        burstInterval: 0.4,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        muzzleY: 0.2,
      },
    ],
    altitude: 22,
    icon: 'fighter',
    hotkey: 'E',
  },
  bomber: {
    id: 'bomber',
    name: '해머 폭격기',
    role: '전략 폭격기',
    desc: '지상 및 해상 목표에 대한 대량 폭장. 전투기에는 속수무책이다.',
    domain: 'air',
    tier: 3,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 520,
    speed: 27,
    vision: 0,
    weapons: [
      {
        name: '폭탄창',
        damage: 240,
        range: 0,
        cooldown: 5,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 11,
        muzzleY: -0.5,
      },
    ],
    altitude: 26,
    icon: 'bomber',
    hotkey: 'R',
  },

  // ── Navy ───────────────────────────────────────────────────────────────
  gunboat: {
    id: 'gunboat',
    name: '순찰 쾌속정',
    role: '연안 순찰',
    desc: '빠른 경량 함선. 강과 해안을 싸게 장악하는 방법.',
    domain: 'water',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 340,
    speed: 13,
    vision: 0,
    weapons: [
      {
        name: '30mm 로터리포',
        damage: 8,
        range: 0,
        cooldown: 0.6,
        burst: 4,
        burstInterval: 0.07,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground', 'water'],
        turret: true,
        muzzleY: 1.8,
      },
      {
        name: '근접 방어 CIWS',
        damage: 8,
        range: 0,
        cooldown: 0.7,
        burst: 2,
        burstInterval: 0.08,
        projectile: 'bullet',
        speed: 0,
        targets: ['air'],
        muzzleY: 2.1,
      },
    ],
    icon: 'gunboat',
    hotkey: 'Q',
  },
  destroyer: {
    id: 'destroyer',
    name: '델루지 구축함',
    role: '함대 구축함',
    desc: '대공 포대를 갖춘 장거리 함포 플랫폼. 함대의 중추.',
    domain: 'water',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 950,
    speed: 10.5,
    vision: 0,
    weapons: [
      {
        name: '함포',
        damage: 90,
        range: 0,
        cooldown: 3.4,
        burst: 2,
        burstInterval: 0.5,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 5,
        turret: true,
        muzzleY: 2.4,
      },
      {
        name: 'CIWS',
        damage: 10,
        range: 0,
        cooldown: 0.5,
        burst: 3,
        burstInterval: 0.07,
        projectile: 'bullet',
        speed: 0,
        targets: ['air'],
        muzzleY: 3.0,
      },
    ],
    icon: 'destroyer',
    hotkey: 'W',
  },
  cruiser: {
    id: 'cruiser',
    name: '템페스트 순양함',
    role: '주력함',
    desc: '3티어 주력함. 파괴적인 해안 포격과 두꺼운 장갑을 자랑한다.',
    domain: 'water',
    tier: 3,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2600,
    speed: 7.5,
    vision: 0,
    weapons: [
      {
        name: '쌍열 레일건',
        damage: 210,
        range: 0,
        cooldown: 5.2,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 8,
        turret: true,
        muzzleY: 3.2,
      },
      {
        name: 'VLS',
        damage: 56,
        range: 0,
        cooldown: 2.8,
        burst: 4,
        burstInterval: 0.3,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        muzzleY: 2.8,
      },
    ],
    icon: 'cruiser',
    hotkey: 'E',
  },
  buggy: {
    id: 'buggy',
    name: '와스프 레이더',
    role: 'T1 고속 공격',
    desc: '견제와 정찰용의 싸고 빠른 기관포 차량.',
    domain: 'ground',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 170,
    speed: 13.5,
    vision: 0,
    weapons: [
      {
        name: '스톰 기관포',
        damage: 6,
        range: 0,
        cooldown: 0.6,
        burst: 2,
        burstInterval: 0.1,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground'],
        turret: true,
        muzzleY: 1.7,
      },
    ],
    vehicle: true,
    icon: 'buggy',
    hotkey: 'A',
  },
  mortar: {
    id: 'mortar',
    name: '몽구스 박격포',
    role: 'T1 경포병',
    desc: '느리고 눈에 보이는 포탄을 쏘는 싼 간접 사격. 고정 진지에 강하고, 움직이는 유닛은 폭발을 피한다.',
    domain: 'ground',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 160,
    speed: 4.8,
    vision: 0,
    weapons: [
      {
        name: '경박격포',
        damage: 55,
        range: 0,
        minRange: 0,
        cooldown: 5.5,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground'],
        splash: 5.5,
        turret: true,
        arcScale: 1.8,
        muzzleY: 1.8,
      },
    ],
    vehicle: true,
    icon: 'mortar',
    hotkey: 'S',
  },
  strafer: {
    id: 'strafer',
    name: '레이저 스트레이퍼',
    role: 'T1 대지 공격',
    desc: 'T1 공중 지원용 저비용 기총소사기.',
    domain: 'air',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 120,
    speed: 14,
    vision: 0,
    altitude: 14,
    weapons: [
      {
        name: '기총',
        damage: 10,
        range: 0,
        cooldown: 0.9,
        burst: 3,
        burstInterval: 0.08,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground'],
        turret: false,
        muzzleY: 1.2,
      },
    ],
    icon: 'strafer',
    hotkey: 'A',
  },
  frigate: {
    id: 'frigate',
    name: '코세어 프리깃',
    role: 'T1 호위',
    desc: '함포와 근접 대공 무장을 갖춘 경호위함.',
    domain: 'water',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 520,
    speed: 10,
    vision: 0,
    weapons: [
      {
        name: '갑판포',
        damage: 18,
        range: 0,
        cooldown: 1.4,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        turret: true,
        muzzleY: 2.1,
      },
      {
        name: 'CIWS',
        damage: 8,
        range: 0,
        cooldown: 0.3,
        burst: 2,
        burstInterval: 0,
        projectile: 'bullet',
        speed: 0,
        targets: ['air'],
        turret: true,
        muzzleY: 2.0,
      },
    ],
    icon: 'frigate',
    hotkey: 'W',
  },
  transport1: {
    id: 'transport1',
    name: '케스트럴',
    role: 'T1 공중 수송',
    desc: '1칸 틸트로터 수송기. 지상 유닛 하나를 싣고 물이나 지형을 넘어 날아간다.',
    domain: 'air',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 260,
    speed: 22,
    vision: 0,
    weapons: [],
    altitude: 17,
    transportCapacity: 1,
    icon: 'transport1',
    hotkey: 'N',
  },
  transport2: {
    id: 'transport2',
    name: '아틀라스',
    role: 'T2 중형 공중 수송',
    desc: '4칸 중형 수송기. 보병 여러 명 또는 차량 두 대를 싣고 목표 헥스에 내려놓는다.',
    domain: 'air',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 650,
    speed: 20,
    vision: 0,
    weapons: [],
    altitude: 20,
    transportCapacity: 4,
    icon: 'transport2',
    hotkey: 'M',
  },
  navalEngineer: {
    id: 'navalEngineer',
    name: '항만 보급정',
    role: 'T1 해상 건설 유닛',
    desc: '수상 T1 건설 유닛. T1 수상 구조물과 고급 조선소를 건설하며, 나머지 T2 해상 구조물은 함대 공병이 열어 준다.',
    domain: 'water',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 220,
    speed: 8.5,
    vision: 0,
    weapons: [],
    buildPower: 1.25,
    canBuild: true,
    builderTier: 1,
    icon: 'navalEngineer',
    hotkey: 'E',
  },
  navalEngineer2: {
    id: 'navalEngineer2',
    name: '함대 공병',
    role: 'T2 해상 건설 유닛',
    desc: '고급 수상 건설 유닛. T2 해상 기술을 포함해 모든 일반 구조물과 해상 전용 구조물을 건설한다.',
    domain: 'water',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 420,
    speed: 7.5,
    vision: 0,
    weapons: [],
    buildPower: 5.04,
    canBuild: true,
    builderTier: 2,
    icon: 'navalEngineer2',
    hotkey: 'R',
  },
};

/** Global pace pass: all mobile formations move at 65% of their old speed. */
const UNIT_SPEED_SCALE = 0.65;
for (const def of Object.values(UNIT_DEFS)) {
  def.speed = Math.round(def.speed * UNIT_SPEED_SCALE * 10) / 10;
}

/** Interceptors lose 40% of their current speed; every other aircraft is slower still. */
UNIT_DEFS['fighter']!.speed = Math.round(UNIT_DEFS['fighter']!.speed * 0.6 * 10) / 10;
UNIT_DEFS['drone']!.speed = 12;
UNIT_DEFS['attackdrone']!.speed = 10;
UNIT_DEFS['strafer']!.speed = 14;
UNIT_DEFS['bomber']!.speed = 12.5;

/**
 * Final surface-mobility pass. Ground and naval units lose 30% of current
 * speed; air units retain their speed and are therefore deliberately faster
 * relative to the battlefield. Aircraft already received their own airframe
 * tuning above, so no compatibility flags or duplicate movement paths exist.
 */
export const SURFACE_SPEED_SCALE = 0.7;
for (const def of Object.values(UNIT_DEFS)) {
  if (def.domain === 'air') continue;
  def.speed = Math.round(def.speed * SURFACE_SPEED_SCALE * 10) / 10;
}

/** Mobile artillery is deliberately slow after the surface pass. */
UNIT_DEFS['artillery']!.speed = 2;

/**
 * Rifle squads are the cheap massed line unit. Their final movement speed is
 * a deliberate post-scale bump, independent of the generic surface multiplier.
 */
UNIT_DEFS['infantry']!.speed = 3.3;

export const BUILDING_DEFS: Record<string, BuildingDef> = {
  mex: {
    id: 'mex',
    name: '질량 추출기',
    role: 'T1 질량 수입',
    desc: '질량 매장지 위에 건설한다. 고급 추출기로 교체할 수 있다.',
    category: 'economy',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 720,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    extractor: true,
    massIncome: 1.7,
    icon: 'mex',
    hotkey: 'M',
  },
  power: {
    id: 'power',
    name: '핵융합 발전기',
    role: 'T1 에너지 수입',
    desc: '믿을 만한 기본 전력. 고급 핵융합 어레이는 훨씬 더 많이 만든다.',
    category: 'economy',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 940,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    energyIncome: 60,
    icon: 'power',
    hotkey: 'P',
  },
  storage: {
    id: 'storage',
    name: '물류 창고',
    role: 'T1 자원 저장',
    desc: '1헥스 1티어 저장 확장. 지휘 메카와 T1 공병이 건설할 수 있다.',
    category: 'economy',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1000,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    storage: 1800,
    energyIncome: 2,
    icon: 'storage',
    hotkey: 'S',
  },
  converter: {
    id: 'converter',
    name: '질량 제조기',
    role: 'T1 에너지 → 질량',
    desc: '전력망의 순잉여 전력을 질량으로 바꾼다. 저장 에너지가 10% 이하이면 멈추며, 저장분은 절대 변환에 쓰지 않는다.',
    category: 'economy',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 950,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    energyToMass: { energyPerSecond: 70, massPerSecond: 1 },
    icon: 'converter',
    hotkey: 'C',
  },
  gantry: {
    id: 'gantry',
    name: '실험 갠트리',
    role: 'T3 실험 생산',
    desc: '7헥스 갠트리에서 타이탄 공성 메카와 베히모스 이동 요새를 건조한다. T2 건설 유닛이 필요하다.',
    category: 'production',
    tier: 3,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 5200,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    production: {
      buildPower: 0.55,
      units: ['titan', 'behemoth'],
    },
    icon: 'gantry',
    hotkey: 'K',
  },
  factory: {
    id: 'factory',
    name: '지상 공장',
    role: 'T1 지상 생산',
    desc: '중앙 정렬된 7헥스 부지에서 T1 지상 병력을 생산한다. T1 공병은 고급 지상 공장과 고급 항공 공장을 건설할 수 있다.',
    category: 'production',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2600,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    production: {
      buildPower: 1,
      units: ['engineer', 'infantry', 'scout', 'buggy', 'mortar'],
    },
    icon: 'factory',
    hotkey: 'F',
  },
  airpad: {
    id: 'airpad',
    name: '항공 공장',
    role: 'T1 항공 생산',
    desc: '7헥스 패드에서 T1 정찰기, 대지 공격기, 수송기를 생산한다.',
    category: 'production',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2200,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    production: {
      buildPower: 0.9,
      units: ['drone', 'attackdrone', 'strafer', 'transport1'],
    },
    icon: 'airpad',
    hotkey: 'H',
  },
  navalyard: {
    id: 'navalyard',
    name: '조선소',
    role: 'T1 해상 생산',
    desc: '물 위에 건설한다. 7헥스 부지에서 T1 순찰정과 호위함을 생산한다.',
    category: 'production',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2800,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [],
    production: {
      buildPower: 0.9,
      units: ['navalEngineer', 'gunboat', 'frigate'],
    },
    icon: 'navalyard',
    hotkey: 'V',
  },
  radar: {
    id: 'radar',
    name: '센서 어레이',
    role: 'T1 레이더 정보',
    desc: '1헥스 레이더. 적의 움직임을 점으로 탐지하지만 조준 시야는 주지 않는다. 에너지를 소비한다.',
    category: 'intel',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 700,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    energyUse: 8,
    radar: { range: 0 },
    icon: 'radar',
    hotkey: 'R',
  },
  shield: {
    id: 'shield',
    name: '실드 투사기',
    role: 'T1 구역 방어',
    desc: '근처 아군 유닛을 보호하는 1헥스 투사기. 에너지를 소모한다.',
    category: 'defence',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1300,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    energyUse: 22,
    shield: { radius: 30, strength: 280, regen: 16 },
    icon: 'shield',
    hotkey: 'D',
  },
  turret: {
    id: 'turret',
    name: '가우스 포탑',
    role: 'T1 점 방어',
    desc: '1헥스 속사 운동 에너지 포탑. 경량 지상 유닛과 항공기에 효과적이다.',
    category: 'defence',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1050,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [
      {
        name: '가우스 연발포',
        damage: 10,
        range: 0,
        cooldown: 1.0,
        burst: 4,
        burstInterval: 0.08,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground', 'air'],
        turret: true,
        muzzleY: 2.0,
      },
    ],
    icon: 'turret',
    hotkey: 'T',
  },
  aa: {
    id: 'aa',
    name: '센티넬 SAM',
    role: 'T1 대공',
    desc: '1헥스 지대공 미사일 포대. 공중 목표만 공격한다.',
    category: 'defence',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 760,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [
      {
        name: '센티넬 SAM',
        damage: 81,
        range: 0,
        cooldown: 3.0,
        burst: 2,
        burstInterval: 0.4,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        turret: true,
        muzzleY: 2.6,
      },
    ],
    icon: 'aa',
    hotkey: 'A',
  },
  artillery: {
    id: 'artillery',
    name: '바스티온 포병',
    role: 'T1 고정 포병',
    desc: '7헥스 장거리 화력 지원. 포탄이 느리다. 보호와 관측이 필요하며, 이동하는 대형은 폭발을 벗어날 수 있다.',
    category: 'defence',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1200,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [
      {
        name: '레일 포대',
        damage: 120,
        range: 0,
        minRange: 0,
        cooldown: 9.0,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 7,
        turret: true,
        arcScale: 1.8,
        muzzleY: 2.6,
      },
    ],
    icon: 'artillery',
    hotkey: 'B',
  },
  wall: {
    id: 'wall',
    name: '바스티온 방벽',
    role: 'T1 방벽',
    desc: '싼 1헥스 장갑 방벽. 길목을 만들고 경제를 지킨다.',
    category: 'defence',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 900,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    icon: 'wall',
    hotkey: 'W',
  },
  mex2: {
    id: 'mex2',
    name: '고급 추출기',
    role: 'T2 질량 수입',
    desc: '질량 매장지에 직접 짓거나 완성된 T1 추출기를 교체할 수 있다. 매장지 한 헥스에서의 추출량이 4배가 된다.',
    category: 'economy',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1400,
    vision: 0,
    footprint: 'single',
    terrain: 'land',
    weapons: [],
    extractor: true,
    massIncome: 3.6,
    replaces: 'mex',
    allowsDirectPlacement: true,
    icon: 'mex',
  },
  power2: {
    id: 'power2',
    name: '핵융합 어레이',
    role: 'T2 에너지 수입',
    desc: '대형 고급 발전기. T1 발전기보다 출력이 훨씬 높다.',
    category: 'economy',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2500,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    energyIncome: 510,
    icon: 'power',
  },
  storage2: {
    id: 'storage2',
    name: '저장 금고',
    role: 'T2 자원 저장',
    desc: '7헥스 대용량 질량 및 에너지 저장고.',
    category: 'economy',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2200,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    storage: 4500,
    energyIncome: 4,
    icon: 'storage',
  },
  converter2: {
    id: 'converter2',
    name: '고급 제조기',
    role: 'T2 에너지 → 질량',
    desc: '효율적인 에너지-질량 변환. 저장 에너지가 10% 이하이면 멈추며, 변환에 비축분은 쓰지 않는다.',
    category: 'economy',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1800,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    energyToMass: { energyPerSecond: 140, massPerSecond: 2.2 },
    icon: 'converter',
  },
  factory2: {
    id: 'factory2',
    name: '고급 지상 공장',
    role: 'T2 지상 생산',
    desc: '7헥스 부지에서 T2 지상 병력, 야전 공병, T3 공성 워커를 생산한다.',
    category: 'production',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 4800,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    requiredBuilderTier: 1,
    production: {
      buildPower: 1.2,
      units: ['engineer2', 'apc', 'tank', 'artillery', 'aa', 'heavy'],
    },
    icon: 'factory',
  },
  airpad2: {
    id: 'airpad2',
    name: '고급 항공 공장',
    role: 'T2 항공 생산',
    desc: '7헥스 패드에서 전투기, 전략 폭격기, 중형 수송기, 스트라이크 드론을 생산한다.',
    category: 'production',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 4000,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    requiredBuilderTier: 1,
    production: {
      buildPower: 1.1,
      units: ['transport2', 'attackdrone', 'fighter', 'bomber'],
    },
    icon: 'airpad',
  },
  navalyard2: {
    id: 'navalyard2',
    name: '고급 조선소',
    role: 'T2 해상 생산',
    desc: '7헥스 부지에서 함대 공병, 구축함, 순양함을 생산한다.',
    category: 'production',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 4700,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [],
    requiredBuilderTier: 1,
    requiredBuilderDomain: 'water',
    production: {
      buildPower: 1.1,
      units: ['navalEngineer2', 'destroyer', 'cruiser'],
    },
    icon: 'navalyard',
  },
  radar2: {
    id: 'radar2',
    name: '고급 레이더',
    role: 'T2 레이더 정보',
    desc: '7헥스 장거리 레이더. 탐지된 점은 조준 시야를 주지 않는다. 에너지를 소비한다.',
    category: 'intel',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1600,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    energyUse: 15,
    radar: { range: 0 },
    icon: 'radar',
  },
  shield2: {
    id: 'shield2',
    name: '중형 실드 투사기',
    role: 'T2 구역 방어',
    desc: '재생하는 대형 실드 구체를 펼치는 7헥스 투사기. 에너지를 크게 소모한다.',
    category: 'defence',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2600,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [],
    energyUse: 32,
    shield: { radius: 34, strength: 380, regen: 22 },
    icon: 'shield',
  },
  turret2: {
    id: 'turret2',
    name: '가우스 캐논',
    role: 'T2 점 방어',
    desc: '사거리와 피해가 향상된 7헥스 중형 운동 에너지 캐논.',
    category: 'defence',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2200,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [
      {
        name: '쌍열 가우스',
        damage: 18,
        range: 0,
        cooldown: 0.9,
        burst: 4,
        burstInterval: 0.07,
        projectile: 'bullet',
        speed: 0,
        targets: ['ground', 'air'],
        turret: true,
        muzzleY: 2.4,
      },
    ],
    icon: 'turret',
  },
  aa2: {
    id: 'aa2',
    name: '중형 SAM 포대',
    role: 'T2 대공',
    desc: '7헥스 장거리 중형 대공 미사일 포대.',
    category: 'defence',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1800,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [
      {
        name: '중형 SAM',
        damage: 140,
        range: 0,
        cooldown: 3.0,
        burst: 2,
        burstInterval: 0.35,
        projectile: 'missile',
        speed: 0,
        targets: ['air'],
        turret: true,
        muzzleY: 3.0,
      },
    ],
    icon: 'aa',
  },
  artillery2: {
    id: 'artillery2',
    name: '중포병',
    role: 'T2 고정 포병',
    desc: '느리고 무거운 포탄과 넓은 최소 사거리를 가진 초장거리 공성 포대. 관측과 호위가 필요하다.',
    category: 'defence',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2600,
    vision: 0,
    footprint: 'compact',
    terrain: 'land',
    weapons: [
      {
        name: '중형 레일 포대',
        damage: 180,
        range: 0,
        minRange: 0,
        cooldown: 7.5,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 9,
        turret: true,
        arcScale: 1.6,
        muzzleY: 3.0,
      },
    ],
    icon: 'artillery',
  },
  tidal: {
    id: 'tidal',
    name: '조력 발전기',
    role: 'T1 해상 에너지',
    desc: '물 위에만 지을 수 있는 1헥스 발전기. 소형 핵융합 전지보다 에너지를 많이 만들지만 물 위에서만 가능하다.',
    category: 'economy',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 900,
    vision: 0,
    footprint: 'single',
    terrain: 'water',
    weapons: [],
    energyIncome: 40,
    requiredBuilderDomain: 'water',
    icon: 'tidal',
    hotkey: 'J',
  },
  tidal2: {
    id: 'tidal2',
    name: '조력 어레이',
    role: 'T2 해상 에너지',
    desc: '7헥스 조력 어레이. T1 조력 발전기의 20배 출력을 약 17배 가격에 얻는다.',
    category: 'economy',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2600,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [],
    energyIncome: 800,
    requiredBuilderDomain: 'water',
    icon: 'tidal',
  },
  sonar: {
    id: 'sonar',
    name: '소나 부표',
    role: 'T1 해상 정보',
    desc: '물 위에만 지을 수 있는 1헥스 센서 부표. 조준 시야 없이 장거리 수상 신호를 공개한다.',
    category: 'intel',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 400,
    vision: 0,
    footprint: 'single',
    terrain: 'water',
    weapons: [],
    energyUse: 2,
    requiredBuilderDomain: 'water',
    radar: { range: 0 },
    icon: 'sonar',
    hotkey: 'I',
  },
  sonar2: {
    id: 'sonar2',
    name: '소나 어레이',
    role: 'T2 해상 정보',
    desc: '해양 감시 범위를 넓힌 7헥스 수중 청음기 어레이.',
    category: 'intel',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1600,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [],
    energyUse: 5,
    requiredBuilderDomain: 'water',
    radar: { range: 0 },
    icon: 'sonar',
  },
  coastal: {
    id: 'coastal',
    name: '해안포',
    role: 'T1 해상 방어',
    desc: '물 위에만 지을 수 있는 7헥스 해안 포대. 중형 포탄으로 함선과 해안 목표를 공격하지만 항공기는 맞힐 수 없다.',
    category: 'defence',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 1000,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [
      {
        name: '해안 소총포',
        damage: 70,
        range: 0,
        cooldown: 2.6,
        burst: 1,
        burstInterval: 0,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 4,
        turret: true,
        muzzleY: 1.7,
      },
    ],
    requiredBuilderDomain: 'water',
    icon: 'coastal',
    hotkey: 'N',
  },
  coastal2: {
    id: 'coastal2',
    name: '중형 해안 캐논',
    role: 'T2 해상 방어',
    desc: '좁은 바다와 해안 접근로를 봉쇄하는 7헥스 쌍열 중형 해안포.',
    category: 'defence',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2800,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [
      {
        name: '쌍열 해안 캐논',
        damage: 150,
        range: 0,
        cooldown: 3.4,
        burst: 2,
        burstInterval: 0.22,
        projectile: 'shell',
        speed: 0,
        targets: ['ground', 'water'],
        splash: 6,
        turret: true,
        muzzleY: 2.3,
      },
    ],
    requiredBuilderDomain: 'water',
    icon: 'coastal',
  },
  repairBuoy: {
    id: 'repairBuoy',
    name: '수리 부표',
    role: 'T1 해상 지원',
    desc: '물 위에만 지을 수 있는 1헥스 수리 부표. 짧은 반경 안의 아군 함선 선체를 계속 수리한다.',
    category: 'utility',
    tier: 1,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 650,
    vision: 0,
    footprint: 'single',
    terrain: 'water',
    weapons: [],
    requiredBuilderDomain: 'water',
    repairAura: { radius: 22, hpPerSecond: 8 },
    icon: 'repairBuoy',
    hotkey: 'O',
  },
  repairDock: {
    id: 'repairDock',
    name: '함대 독',
    role: 'T2 해상 지원',
    desc: '7헥스 수상 수리 독. 근처 아군 함선을 빠른 속도로 수리한다.',
    category: 'utility',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 2200,
    vision: 0,
    footprint: 'compact',
    terrain: 'water',
    weapons: [],
    requiredBuilderDomain: 'water',
    repairAura: { radius: 44, hpPerSecond: 20 },
    icon: 'repairBuoy',
  },
  wall2: {
    id: 'wall2',
    name: '강화 방벽',
    role: 'T2 방벽',
    desc: '장갑이 높은 3헥스 중형 방벽 구간.',
    category: 'defence',
    tier: 2,
    cost: { mass: 0, energy: 0 },
    buildTime: 0,
    hp: 3400,
    vision: 0,
    footprint: 'triple',
    terrain: 'land',
    weapons: [],
    icon: 'wall',
  },
};

// Network messages carry definition IDs. Null prototypes keep names such as
// "constructor" or "toString" from resolving through Object.prototype.
Object.setPrototypeOf(UNIT_DEFS, null);
Object.setPrototypeOf(BUILDING_DEFS, null);

/**
 * Realistic ground, water and air footprints. Surface units use 1–4 cells by
 * size; aircraft use 1–3 air cells and follow the same head/tail occupancy
 * rules. 1 = soldier/light car, 2 = tank/APC/artillery, 3 = super-heavy,
 * 4 = behemoth.
 */
export const UNIT_HEX_FOOTPRINTS: Record<string, number> = {
  commander: 2,
  engineer: 1,
  engineer2: 2,
  infantry: 1,
  scout: 1,
  apc: 2,
  tank: 2,
  artillery: 2,
  aa: 2,
  heavy: 2,
  titan: 3,
  behemoth: 4,
  drone: 1,
  attackdrone: 1,
  fighter: 2,
  bomber: 3,
  gunboat: 2,
  destroyer: 3,
  cruiser: 4,
  buggy: 1,
  mortar: 2,
  strafer: 1,
  frigate: 2,
  transport1: 2,
  transport2: 3,
  navalEngineer: 2,
  navalEngineer2: 3,
};
for (const def of Object.values(UNIT_DEFS)) {
  def.hexFootprint = Math.max(1, Math.min(4, UNIT_HEX_FOOTPRINTS[def.id] ?? 1));
}

/** Central T2 energy-to-mass ratio: roughly the T1 economy's 9x baseline. */
export const T2_STANDARD_ENERGY_RATIO = 9;

/**
 * Constructor build power follows the full resource-cost ratio of its T1
 * predecessor. A Field Engineer costs about 4.96x an Engineer, so it builds at
 * 4.96x the rate; the Fleet Engineer follows the same rule on water.
 */
const round2 = (value: number): number => Math.round(value * 100) / 100;
function scaleConstructorPower(t1Id: string, t2Id: string): void {
  const t1 = UNIT_DEFS[t1Id];
  const t2 = UNIT_DEFS[t2Id];
  if (!t1?.buildPower || !t2?.buildPower) {
    throw new Error(`Missing constructor build power for ${t1Id}/${t2Id}`);
  }
  const t1Cost = t1.cost.mass + t1.cost.energy;
  const t2Cost = t2.cost.mass + t2.cost.energy;
  t2.buildPower = round2(t1.buildPower * (t2Cost / t1Cost));
}
/** Economy outputs and footprints are part of the price contract. */
BUILDING_DEFS['mex']!.massIncome = 2;
BUILDING_DEFS['mex2']!.massIncome = 8;
BUILDING_DEFS['power']!.energyIncome = 20;
BUILDING_DEFS['power2']!.energyIncome = 750;
BUILDING_DEFS['tidal']!.energyIncome = 57;
BUILDING_DEFS['tidal2']!.energyIncome = 1140;
BUILDING_DEFS['storage']!.storage = 1800;
BUILDING_DEFS['storage']!.energyIncome = 2;
BUILDING_DEFS['storage2']!.storage = 6000;
BUILDING_DEFS['storage2']!.energyIncome = 4;
BUILDING_DEFS['converter']!.energyToMass = { energyPerSecond: 70, massPerSecond: 1 };
BUILDING_DEFS['converter2']!.energyToMass = { energyPerSecond: 600, massPerSecond: 10 };

/**
 * Shield coverage and naval repair auras are support ranges, not weapon
 * ranges, but they need the same 30% scale to keep pace with the longer
 * engagement envelope. Their strength and regeneration are unchanged.
 */
export const SUPPORT_RANGE_SCALE = 1.3;
for (const def of Object.values(BUILDING_DEFS)) {
  if (def.shield) def.shield.radius = Math.round(def.shield.radius * SUPPORT_RANGE_SCALE);
  if (def.repairAura) {
    def.repairAura.radius = Math.round(def.repairAura.radius * SUPPORT_RANGE_SCALE);
  }
}

/** Every structure now uses the audited 1/3/7-cell footprint policy directly. */

interface FinalWeaponRange {
  range: number;
  minRange?: number;
}

/**
 * Tactical RTS range table. This is the 20%-scale engagement baseline lifted
 * by a uniform 30% pass, rounded to whole metres so the bands stay readable.
 * Every theater size, from the 192² duel to 352² 12v12, fights at roughly
 * 10–94 m. Array order matches the authored weapon slots; minimum ranges scale
 * with their weapon.
 */
export const UNIT_WEAPON_RANGES: Record<string, readonly FinalWeaponRange[]> = {
  commander: [{ range: 10 }],
  infantry: [{ range: 17 }],
  scout: [{ range: 14 }],
  apc: [{ range: 20 }],
  tank: [{ range: 34 }, { range: 18 }],
  artillery: [{ range: 78, minRange: 16 }],
  aa: [{ range: 57 }],
  heavy: [{ range: 42 }, { range: 26 }],
  titan: [{ range: 49 }, { range: 29 }],
  behemoth: [{ range: 60 }, { range: 49 }],
  attackdrone: [{ range: 39 }],
  fighter: [{ range: 68 }],
  bomber: [{ range: 47 }],
  gunboat: [{ range: 34 }, { range: 26 }],
  destroyer: [{ range: 68 }, { range: 36 }],
  cruiser: [{ range: 88 }, { range: 52 }],
  buggy: [{ range: 18 }],
  mortar: [{ range: 55, minRange: 13 }],
  strafer: [{ range: 31 }],
  frigate: [{ range: 44 }, { range: 31 }],
};

export const BUILDING_WEAPON_RANGES: Record<string, readonly FinalWeaponRange[]> = {
  turret: [{ range: 26 }],
  aa: [{ range: 49 }],
  artillery: [{ range: 73, minRange: 18 }],
  coastal: [{ range: 39 }],
  turret2: [{ range: 39 }],
  aa2: [{ range: 68 }],
  artillery2: [{ range: 94, minRange: 23 }],
  coastal2: [{ range: 62 }],
};

/**
 * Gameplay projectile velocities in metres per second, not real ballistic
 * velocities. Every entry is derived from a balance time-of-flight target at
 * its current range, then rounded for readable motion:
 *
 * - small arms / CIWS: 0.05–0.10 s
 * - tank, walker and naval direct fire: 0.11–0.25 s
 * - AA and air-to-air missiles: 0.17–0.25 s
 * - air-to-ground missiles: 0.17–0.25 s
 * - bombs: ~0.43 s
 * - artillery / mortars: 1.3–1.9 s
 *
 * Faster direct fire improves hit reliability against moving vehicles. Indirect
 * artillery is deliberately slow and lofted: at 42–50 m/s even a tank moving
 * during the flight leaves the centre of a 5.5–9 m blast, so the family trades
 * guaranteed alpha against moving armies for full damage against static
 * targets. Damage, cooldowns and splash remain role-tuned in the profiles.
 */
export const UNIT_WEAPON_SPEEDS: Record<string, readonly number[]> = {
  commander: [0],
  infantry: [300],
  scout: [280],
  apc: [280],
  tank: [260, 300],
  artillery: [48],
  aa: [240],
  heavy: [320, 260],
  titan: [280, 320],
  behemoth: [260, 280],
  attackdrone: [220],
  fighter: [280],
  bomber: [110],
  gunboat: [300, 320],
  destroyer: [280, 320],
  cruiser: [360, 280],
  buggy: [300],
  mortar: [42],
  strafer: [320],
  frigate: [280, 320],
};

export const BUILDING_WEAPON_SPEEDS: Record<string, readonly number[]> = {
  turret: [300],
  aa: [280],
  artillery: [45],
  coastal: [260],
  turret2: [320],
  aa2: [300],
  artillery2: [50],
  coastal2: [300],
};

/**
 * Tactical line-of-sight policy. Line units see a little beyond their weapons;
 * recon platforms see roughly twice their engagement range; fire-support units
 * deliberately see less than they shoot and depend on spotters. Dedicated AA
 * also sees less than its maximum missile envelope and is capped below radar
 * detection: radar provides warning, but targeting still needs a spotter.
 * Every unit and structure has an explicit entry so no sight is derived from a
 * stale weapon.
 */
export const UNIT_SIGHT: Record<string, number> = {
  commander: 18,
  engineer: 19,
  engineer2: 24,
  infantry: 22,
  scout: 34,
  apc: 26,
  tank: 43,
  artillery: 44,
  aa: 48,
  heavy: 52,
  titan: 60,
  behemoth: 68,
  drone: 95,
  attackdrone: 60,
  fighter: 64,
  bomber: 56,
  gunboat: 46,
  destroyer: 80,
  cruiser: 100,
  buggy: 25,
  mortar: 34,
  strafer: 47,
  frigate: 58,
  transport1: 53,
  transport2: 62,
  navalEngineer: 19,
  navalEngineer2: 24,
};

export const BUILDING_SIGHT: Record<string, number> = {
  mex: 10,
  power: 10,
  storage: 10,
  converter: 10,
  gantry: 18,
  factory: 15,
  airpad: 15,
  navalyard: 15,
  radar: 6,
  shield: 12,
  turret: 33,
  aa: 42,
  artillery: 45,
  wall: 4,
  mex2: 12,
  power2: 13,
  storage2: 13,
  converter2: 13,
  factory2: 17,
  airpad2: 17,
  navalyard2: 17,
  radar2: 7,
  shield2: 14,
  turret2: 48,
  aa2: 56,
  artillery2: 58,
  tidal: 10,
  tidal2: 13,
  sonar: 6,
  sonar2: 7,
  coastal: 50,
  coastal2: 72,
  repairBuoy: 12,
  repairDock: 16,
  wall2: 5,
};

/** Radar/sonar detection ranges, raised 30% from the previous intel pass. */
const RADAR_RANGES: Record<string, number> = {
  radar: 135,
  radar2: 169,
  sonar: 118,
  sonar2: 169,
};

/** Converters shut down at or below this fraction of stored energy. */
export const CONVERTER_MIN_POWER_FRACTION = 0.1;

/** Defensive and intel energy drains. */
BUILDING_DEFS['radar']!.energyUse = 3;
BUILDING_DEFS['radar2']!.energyUse = 7;
BUILDING_DEFS['shield']!.energyUse = 8;
BUILDING_DEFS['shield2']!.energyUse = 20;

UNIT_DEFS['commander']!.massIncome = 2;
UNIT_DEFS['commander']!.energyIncome = 20;

/**
 * Combat ranges, projectile speeds and sight are table-owned. Drop the authored
 * copies before applying the final tables so no stale value can leak through.
 */
for (const def of [...Object.values(UNIT_DEFS), ...Object.values(BUILDING_DEFS)]) {
  delete (def as Partial<typeof def>).vision;
  for (const weapon of def.weapons) {
    const draft = weapon as Partial<WeaponDef>;
    delete draft.range;
    delete draft.speed;
  }
}

function applyWeaponRanges(
  defs: Record<string, { id: string; weapons: WeaponDef[]; vision: number }>,
  ranges: Record<string, readonly FinalWeaponRange[]>,
): void {
  for (const def of Object.values(defs)) {
    if (def.weapons.length === 0) continue;
    const specs = ranges[def.id];
    if (!specs || specs.length !== def.weapons.length) {
      throw new Error(`Missing final combat ranges for ${def.id}`);
    }
    for (let i = 0; i < def.weapons.length; i++) {
      const weapon = def.weapons[i]!;
      const spec = specs[i]!;
      weapon.range = spec.range;
      if (spec.minRange === undefined) delete weapon.minRange;
      else weapon.minRange = spec.minRange;
    }
  }
}
applyWeaponRanges(UNIT_DEFS, UNIT_WEAPON_RANGES);
applyWeaponRanges(BUILDING_DEFS, BUILDING_WEAPON_RANGES);

function applySight(
  defs: Record<string, { id: string; vision: number }>,
  sight: Record<string, number>,
): void {
  for (const def of Object.values(defs)) {
    const value = sight[def.id];
    if (value === undefined) throw new Error(`Missing final sight for ${def.id}`);
    def.vision = value;
  }
}
applySight(UNIT_DEFS, UNIT_SIGHT);
applySight(BUILDING_DEFS, BUILDING_SIGHT);

function applyWeaponSpeeds(
  defs: Record<string, { id: string; weapons: WeaponDef[] }>,
  speeds: Record<string, readonly number[]>,
): void {
  for (const def of Object.values(defs)) {
    if (def.weapons.length === 0) continue;
    const specs = speeds[def.id];
    if (!specs || specs.length !== def.weapons.length) {
      throw new Error(`Missing final projectile speeds for ${def.id}`);
    }
    for (let i = 0; i < def.weapons.length; i++) {
      const speed = specs[i]!;
      if (!Number.isFinite(speed) || speed < 0) {
        throw new Error(`Invalid projectile speed for ${def.id} slot ${i}`);
      }
      def.weapons[i]!.speed = speed;
    }
  }
}
applyWeaponSpeeds(UNIT_DEFS, UNIT_WEAPON_SPEEDS);
applyWeaponSpeeds(BUILDING_DEFS, BUILDING_WEAPON_SPEEDS);

for (const def of Object.values(BUILDING_DEFS)) {
  if (!def.radar) continue;
  const range = RADAR_RANGES[def.id];
  if (range === undefined) throw new Error(`Missing final radar range for ${def.id}`);
  def.radar.range = range;
}

/**
 * Cache target-domain and range information once at content load. Target
 * acquisition runs every scan interval for hundreds of units; string-domain
 * `includes` checks and repeated max/range scans were a measurable hotspot.
 */
const DOMAIN_BITS: Record<Domain, number> = { ground: 1, air: 2, water: 4 };
function cacheWeaponTargets(weapons: WeaponDef[]): { mask: number; maxRange: number } {
  let mask = 0;
  let maxRange = 0;
  for (const weapon of weapons) {
    if (weapon.targetMask === undefined) {
      let weaponMask = 0;
      for (const target of weapon.targets) weaponMask |= DOMAIN_BITS[target];
      weapon.targetMask = weaponMask;
    }
    if (weapon.rangeSq === undefined) weapon.rangeSq = weapon.range * weapon.range;
    mask |= weapon.targetMask;
    if (weapon.range > maxRange) maxRange = weapon.range;
  }
  return { mask, maxRange };
}
for (const def of Object.values(UNIT_DEFS)) {
  const cached = cacheWeaponTargets(def.weapons);
  def.targetMask = cached.mask;
  def.maxWeaponRange = cached.maxRange;
}
for (const def of Object.values(BUILDING_DEFS)) {
  const cached = cacheWeaponTargets(def.weapons);
  def.targetMask = cached.mask;
  def.maxWeaponRange = cached.maxRange;
}

/**
 * Authoritative final economic values. These tables are applied once after all
 * definitions are assembled so content has one canonical price source.
 */
export const FINAL_UNIT_COSTS: Record<string, { mass: number; energy: number }> = {
  commander: { mass: 0, energy: 0 },
  engineer: { mass: 65, energy: 520 },
  engineer2: { mass: 290, energy: 2610 },
  infantry: { mass: 35, energy: 280 },
  scout: { mass: 65, energy: 585 },
  apc: { mass: 190, energy: 1710 },
  tank: { mass: 290, energy: 2610 },
  artillery: { mass: 350, energy: 3150 },
  aa: { mass: 230, energy: 2070 },
  heavy: { mass: 1150, energy: 10350 },
  titan: { mass: 2300, energy: 20700 },
  behemoth: { mass: 5600, energy: 50400 },
  drone: { mass: 80, energy: 640 },
  attackdrone: { mass: 100, energy: 1200 },
  fighter: { mass: 300, energy: 2700 },
  bomber: { mass: 450, energy: 4050 },
  gunboat: { mass: 135, energy: 1215 },
  destroyer: { mass: 420, energy: 3780 },
  cruiser: { mass: 900, energy: 8100 },
  buggy: { mass: 70, energy: 630 },
  mortar: { mass: 105, energy: 945 },
  strafer: { mass: 110, energy: 1100 },
  frigate: { mass: 200, energy: 2000 },
  transport1: { mass: 140, energy: 1120 },
  transport2: { mass: 535, energy: 4815 },
  navalEngineer: { mass: 95, energy: 760 },
  navalEngineer2: { mass: 345, energy: 3105 },
};

export const FINAL_BUILDING_COSTS: Record<string, { mass: number; energy: number }> = {
  mex: { mass: 100, energy: 900 },
  power: { mass: 100, energy: 900 },
  storage: { mass: 150, energy: 1200 },
  converter: { mass: 1, energy: 3000 },
  gantry: { mass: 3000, energy: 30000 },
  factory: { mass: 400, energy: 2000 },
  airpad: { mass: 430, energy: 2150 },
  navalyard: { mass: 430, energy: 2150 },
  radar: { mass: 185, energy: 1665 },
  shield: { mass: 575, energy: 6325 },
  turret: { mass: 280, energy: 2800 },
  aa: { mass: 320, energy: 3200 },
  artillery: { mass: 520, energy: 5720 },
  wall: { mass: 75, energy: 600 },
  mex2: { mass: 345, energy: 3105 },
  power2: { mass: 1735, energy: 15615 },
  storage2: { mass: 435, energy: 3480 },
  converter2: { mass: 780, energy: 7800 },
  factory2: { mass: 2400, energy: 21600 },
  airpad2: { mass: 2600, energy: 23400 },
  navalyard2: { mass: 2600, energy: 23400 },
  radar2: { mass: 965, energy: 8685 },
  shield2: { mass: 2050, energy: 18450 },
  turret2: { mass: 1200, energy: 10800 },
  aa2: { mass: 1400, energy: 12600 },
  artillery2: { mass: 2150, energy: 19350 },
  tidal: { mass: 130, energy: 1200 },
  tidal2: { mass: 2255, energy: 20800 },
  sonar: { mass: 160, energy: 1440 },
  sonar2: { mass: 800, energy: 7200 },
  coastal: { mass: 290, energy: 2900 },
  coastal2: { mass: 1300, energy: 11700 },
  repairBuoy: { mass: 220, energy: 1760 },
  repairDock: { mass: 1000, energy: 9000 },
  wall2: { mass: 620, energy: 5580 },
};

export const FINAL_UNIT_BUILD_TIMES: Record<string, number> = {
  commander: 1,
  engineer: 9,
  engineer2: 24.2,
  infantry: 6,
  scout: 7,
  apc: 12,
  tank: 18,
  artillery: 22,
  aa: 14,
  heavy: 31,
  titan: 46,
  behemoth: 72,
  drone: 8,
  attackdrone: 9,
  fighter: 17,
  bomber: 21,
  gunboat: 10.5,
  destroyer: 23,
  cruiser: 25,
  buggy: 8,
  mortar: 12,
  strafer: 10.5,
  frigate: 16,
  transport1: 14,
  transport2: 33.3,
  navalEngineer: 12,
  navalEngineer2: 26.5,
};

export const FINAL_BUILDING_BUILD_TIMES: Record<string, number> = {
  mex: 18,
  power: 18,
  storage: 24,
  converter: 36,
  gantry: 150,
  factory: 32,
  airpad: 34,
  navalyard: 34,
  radar: 17,
  shield: 35,
  turret: 35,
  aa: 39,
  artillery: 56,
  wall: 7,
  mex2: 54,
  power2: 180,
  storage2: 63,
  converter2: 72,
  factory2: 96,
  airpad2: 104,
  navalyard2: 104,
  radar2: 48.3,
  shield2: 79,
  turret2: 52,
  aa2: 60,
  artillery2: 84,
  tidal: 21,
  tidal2: 180,
  sonar: 15,
  sonar2: 45,
  coastal: 31,
  coastal2: 56,
  repairBuoy: 20,
  repairDock: 48,
  wall2: 35,
};

for (const [id, cost] of Object.entries(FINAL_UNIT_COSTS)) {
  const def = UNIT_DEFS[id];
  if (!def) throw new Error(`Missing unit balance entry for ${id}`);
  def.cost.mass = cost.mass;
  def.cost.energy = cost.energy;
  const buildTime = FINAL_UNIT_BUILD_TIMES[id];
  if (buildTime === undefined) throw new Error(`Missing unit build time for ${id}`);
  def.buildTime = buildTime;
}
for (const [id, cost] of Object.entries(FINAL_BUILDING_COSTS)) {
  const def = BUILDING_DEFS[id];
  if (!def) throw new Error(`Missing building balance entry for ${id}`);
  def.cost.mass = cost.mass;
  def.cost.energy = cost.energy;
  const buildTime = FINAL_BUILDING_BUILD_TIMES[id];
  if (buildTime === undefined) throw new Error(`Missing building build time for ${id}`);
  def.buildTime = buildTime;
}
// The table walks above catch cost rows that reference a missing definition.
// These reverse checks catch a definition that was added without a cost row,
// which would otherwise stay free and effectively instant.
for (const def of Object.values(UNIT_DEFS)) {
  if (!FINAL_UNIT_COSTS[def.id]) {
    throw new Error(`Missing final unit price for ${def.id}`);
  }
  if (FINAL_UNIT_BUILD_TIMES[def.id] === undefined) {
    throw new Error(`Missing final unit build time for ${def.id}`);
  }
}
for (const def of Object.values(BUILDING_DEFS)) {
  if (!FINAL_BUILDING_COSTS[def.id]) {
    throw new Error(`Missing final building price for ${def.id}`);
  }
  if (FINAL_BUILDING_BUILD_TIMES[def.id] === undefined) {
    throw new Error(`Missing final building build time for ${def.id}`);
  }
}

export const COMBAT_UNIT_PRICES: Record<
  string,
  { mass: number; energy: number; buildTime: number }
> = Object.fromEntries(
  Object.values(UNIT_DEFS)
    .filter((def) => def.id !== 'commander' && def.weapons.length > 0)
    .map((def) => [
      def.id,
      { mass: def.cost.mass, energy: def.cost.energy, buildTime: def.buildTime },
    ]),
);

export const DEFENCE_PRICES: Record<
  string,
  { mass: number; energy: number; buildTime: number }
> = Object.fromEntries(
  Object.values(BUILDING_DEFS)
    .filter((def) => def.category === 'defence')
    .map((def) => [
      def.id,
      { mass: def.cost.mass, energy: def.cost.energy, buildTime: def.buildTime },
    ]),
);

scaleConstructorPower('engineer', 'engineer2');
scaleConstructorPower('navalEngineer', 'navalEngineer2');

/**
 * Palette family order. The buildable set is derived from definitions, so a new
 * structure cannot be omitted; unknown families sort after the known roster.
 */
const BUILD_FAMILY_ORDER = [
  'factory',
  'airpad',
  'navalyard',
  'power',
  'mex',
  'converter',
  'storage',
  'radar',
  'turret',
  'aa',
  'artillery',
  'shield',
  'wall',
  'tidal',
  'sonar',
  'coastal',
  'repairBuoy',
  'repairDock',
  'gantry',
] as const;

function buildFamilyRank(defId: string): number {
  const family = defId.replace(/\d+$/, '');
  const rank = BUILD_FAMILY_ORDER.indexOf(family as (typeof BUILD_FAMILY_ORDER)[number]);
  return rank < 0 ? BUILD_FAMILY_ORDER.length : rank;
}

export const BUILDABLE_BUILDINGS: readonly string[] = Object.values(BUILDING_DEFS)
  .sort((a, b) => buildFamilyRank(a.id) - buildFamilyRank(b.id) || a.tier - b.tier)
  .map((def) => def.id);

export const BUILDING_CATEGORY_LABEL: Record<BuildingCategory, string> = {
  economy: 'ECONOMY',
  production: 'PRODUCTION',
  defence: 'DEFENCE',
  intel: 'INTEL',
  utility: 'UTILITY',
};

