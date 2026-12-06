import { describe, expect, it } from 'vitest';
import { BattleMap, DomainId, TerrainType } from '../src/sim/map';
import { Pathfinder, formationSlots } from '../src/sim/path';
import { PathCostCache } from '../src/sim/pathPlanner';
import { axialDistance, offsetDistance, offsetToAxial } from '../src/core/hex';
import { MinHeap } from '../src/core/heap';
import { findAnchor, passiveGame } from './helpers';

function mirrored(map: BattleMap, cell: number): number {
  return map.index(map.width - 1 - map.colOf(cell), map.height - 1 - map.rowOf(cell));
}

function expectAdjacent(map: BattleMap, a: number, b: number): void {
  const aa = offsetToAxial(map.colOf(a), map.rowOf(a));
  const bb = offsetToAxial(map.colOf(b), map.rowOf(b));
  expect(axialDistance(aa.q, aa.r, bb.q, bb.r)).toBe(1);
}

describe('procedural hex map', () => {
  it('rejects maps larger than the path cache index capacity', () => {
    expect(() => BattleMap.generate(1, 2, 363, 363)).toThrow(/cells/);
  });

  it('rejects unsupported small and extreme dimensions', () => {
    expect(() => BattleMap.generate(1, 2, 10, 10)).toThrow(/between/);
    expect(() => BattleMap.generate(1, 2, 31, 64)).toThrow(/between/);
    expect(() => BattleMap.generate(1, 2, 4097, 32)).toThrow(/between/);
    for (const [w, h] of [[128, 128], [96, 96], [96, 64], [64, 96]] as const) {
      const map = BattleMap.generate(123, 4, w, h);
      expect(new Set(map.startSlots).size).toBe(map.startSlots.length);
      for (const start of map.startSlots) expect(start).toBeGreaterThanOrEqual(0);
      for (const start of map.startSlots) expect(start).toBeLessThan(map.cellCount);
    }
  });

  it('rejects invalid seeds and player counts', () => {
    expect(() => BattleMap.generate(Number.NaN, 4, 64, 64)).toThrow(/seed/);
    expect(() => BattleMap.generate(1, Number.NaN, 64, 64)).toThrow(/player count/);
    expect(() => BattleMap.generate(1, 1, 64, 64)).toThrow(/player count/);
    expect(() => BattleMap.generate(1, 25, 64, 64)).toThrow(/player count/);
  });

  it('rejects maps too small for all requested starts', () => {
    expect(() => BattleMap.generate(123, 12, 32, 32)).toThrow(/too small/);
    expect(() => BattleMap.generate(123, 24, 32, 32)).toThrow(/too small/);
  });

  it('rejects custom wide maps whose start pods are disconnected islands', () => {
    expect(() => BattleMap.generate(1, 24, 352, 56)).toThrow(/connected starts/);
  });

  it('keeps custom small-map start slots unique at high player counts', () => {
    const map = BattleMap.generate(123, 12, 224, 224);
    expect(map.startSlots).toHaveLength(12);
    expect(new Set(map.startSlots).size).toBe(12);
    expect(map.massSpots.length).toBeGreaterThanOrEqual(12);
    for (const slot of map.startSlots) {
      expect(slot).toBeGreaterThanOrEqual(0);
      expect(slot).toBeLessThan(map.cellCount);
    }
  });

  it('rejects out-of-range footprint anchors', () => {
    const map = BattleMap.generate(123, 2, 64, 64);
    const cells: number[] = [];
    expect(map.footprintCellsInto(-1, 'single', cells)).toBe(false);
    expect(cells).toHaveLength(0);
    expect(map.canPlaceInto(-1, 'single', 'land', false, false, cells)).toBe('범위 밖');
    expect(map.footprintCellsInto(Number.NaN, 'single', cells)).toBe(false);
    expect(map.canPlaceInto(map.cellCount, 'single', 'land', false, false, cells)).toBe(
      '범위 밖',
    );
  });

  it('returns null for out-of-range air goals and dedupes start goals', () => {
    const map = BattleMap.generate(5552, 4, 64, 64);
    const pathfinder = new Pathfinder(map);
    expect(pathfinder.find(map.startSlots[0]!, -1, DomainId.Air)).toBeNull();
    expect(pathfinder.find(map.startSlots[0]!, map.cellCount + 1, DomainId.Air)).toBeNull();
    const start = map.startSlots[0]!;
    const paths = pathfinder.findManyFromGoals([start], [start, start], DomainId.Ground, undefined, 1);
    expect(paths).toEqual([[]]);
    expect(pathfinder.budgetExhausted).toBe(false);
    expect(pathfinder.lastExpansions).toBe(0);
  });

  it('iterates the same disk with and without distance', () => {
    const map = BattleMap.generate(1234, 4, 64, 64);
    for (const center of [0, map.startSlots[0], map.startSlots[1], map.index(31, 17)]) {
      for (const radius of [0, 1, 3, 8]) {
        const withDistance: number[] = [];
        const withoutDistance: number[] = [];
        map.forEachInRange(center!, radius, (cell) => withDistance.push(cell));
        map.forEachInRangeCells(center!, radius, (cell) => withoutDistance.push(cell));
        expect(withoutDistance.sort((a, b) => a - b)).toEqual(withDistance.sort((a, b) => a - b));
      }
    }
  });

  it('only emits rock decorations on rock terrain', () => {
    const map = BattleMap.generate(1, 2, 128, 128);
    for (const decoration of map.decorations) {
      if (decoration.kind === 2) {
        expect(map.terrain[decoration.cell]).toBe(TerrainType.Rock);
      }
    }
  });

  it('keeps the start-pod radius clear of deposits and decorations', () => {
    const map = BattleMap.generate(1, 2, 128, 128);
    const near = (cell: number): boolean =>
      map.startSlots.some(
        (start) =>
          offsetDistance(
            map.colOf(start),
            map.rowOf(start),
            map.colOf(cell),
            map.rowOf(cell),
          ) < 8,
      );
    expect(map.massSpots.filter(near)).toEqual([]);
    expect(map.decorations.filter((decoration) => near(decoration.cell))).toEqual([]);
  });

  it('keeps bridgehead deposits outside every start pod on small maps', () => {
    const map = BattleMap.generate(1, 12, 224, 224);
    const near = new Uint8Array(map.cellCount);
    for (const start of map.startSlots) {
      map.forEachInRange(start, 8, (cell) => {
        near[cell] = 1;
      });
    }
    for (const spot of map.massSpots) expect(near[spot], `spot ${spot}`).toBe(0);
  });

  it('does not expose stale cost values before a cache pass begins', () => {
    const cache = new PathCostCache(4);
    expect(cache.lookup(0)).toBe(-1);
    cache.begin();
    expect(cache.lookup(0)).toBe(-1);
    cache.set(0, 1);
    expect(cache.lookup(0)).toBe(1);
    cache.begin();
    expect(cache.lookup(0)).toBe(-1);
    (cache as unknown as { stamp: number }).stamp = 0xffffffff;
    cache.begin();
    cache.set(0, 2);
    expect(cache.lookup(0)).toBe(2);
  });

  it('generates deterministically for a seed', () => {
    const a = BattleMap.generate(12345, 4, 64, 64);
    const b = BattleMap.generate(12345, 4, 64, 64);
    expect(a.massSpots).toEqual(b.massSpots);
    expect(a.startSlots).toEqual(b.startSlots);
    expect(a.bridgeCells).toEqual(b.bridgeCells);
    expect(Array.from(a.level)).toEqual(Array.from(b.level));
  });

  it('has symmetric terrain/water and mirrored resource deposits', () => {
    const map = BattleMap.generate(7788, 4, 64, 64);
    for (let cell = 0; cell < map.cellCount; cell++) {
      const m = mirrored(map, cell);
      expect(map.level[m]).toBe(map.level[cell]);
      expect(map.isWater(m)).toBe(map.isWater(cell));
      expect(map.mass[m]).toBe(map.mass[cell]);
      if (map.terrain[cell] === TerrainType.Rock) {
        expect(map.terrain[m]).toBe(TerrainType.Rock);
      }
    }
    for (const spot of map.massSpots) {
      expect(map.mass[spot]).toBeGreaterThan(0);
      expect(map.isWater(spot)).toBe(false);
      expect(map.massSpots).toContain(mirrored(map, spot));
    }
  });

  it('places four flat land starts and a usable factory footprint', () => {
    const map = BattleMap.generate(9191, 4, 64, 64);
    expect(map.startSlots).toHaveLength(4);
    for (const start of map.startSlots) {
      expect(map.isLand(start)).toBe(true);
      expect(map.level[start]).toBe(2);
    }
    const game = passiveGame(9191, 64, 64);
    let factory = -1;
    for (const start of map.startSlots) {
      const anchor = findAnchor(game, 'factory', start, 12);
      if (anchor >= 0) {
        factory = anchor;
        break;
      }
    }
    expect(factory).toBeGreaterThanOrEqual(0);
    expect(game.checkPlacement('factory', factory).ok).toBe(true);
  });

  it('connects both landmasses over bridges for ground pathing', () => {
    const map = BattleMap.generate(1212, 4, 64, 64);
    expect(map.bridgeCells.length).toBeGreaterThan(0);
    for (const cell of map.bridgeCells) {
      expect(map.terrain[cell]).toBe(TerrainType.Bridge);
      expect(map.level[cell]).toBe(2);
    }
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const enemy = map.startSlots[1]!;
    const path = pathfinder.find(start, enemy, DomainId.Ground);
    expect(path).not.toBeNull();
    if (path) {
      let current = start;
      for (const next of path) {
        const a = offsetToAxial(map.colOf(current!), map.rowOf(current!));
        const b = offsetToAxial(map.colOf(next), map.rowOf(next));
        expect(axialDistance(a.q, a.r, b.q, b.r)).toBe(1);
        expect(map.level[next]).toBeGreaterThanOrEqual(2);
        expect(map.isWater(next)).toBe(false);
        current = next;
      }
      expect(path.some((cell) => map.terrain[cell] === TerrainType.Bridge)).toBe(true);
    }
  });

  it('finds sea routes for naval units', () => {
    const map = BattleMap.generate(3434, 4, 64, 64);
    // Water can form separate seas/lakes; pick two cells from the largest
    // connected component rather than assuming all water is one ocean.
    const seen = new Uint8Array(map.cellCount);
    let largest: number[] = [];
    const buf: number[] = [];
    for (let start = 0; start < map.cellCount; start++) {
      if (!map.isWater(start) || seen[start]) continue;
      const component: number[] = [];
      const queue = [start];
      seen[start] = 1;
      while (queue.length) {
        const cell = queue.pop()!;
        component.push(cell);
        const count = map.neighborsOf(cell, buf);
        for (let i = 0; i < count; i++) {
          const next = buf[i];
          if (!map.isWater(next!) || seen[next!]) continue;
          seen[next!] = 1;
          queue.push(next!);
        }
      }
      if (component.length > largest.length) largest = component;
    }
    expect(largest.length).toBeGreaterThan(10);
    const a = largest[0]!;
    const b = largest[Math.floor(largest.length / 2)]!;
    const pathfinder = new Pathfinder(map);
    const path = pathfinder.find(a, b, DomainId.Water);
    expect(path).not.toBeNull();
    if (path) {
      for (const next of path) expect(map.isWater(next)).toBe(true);
      expect(path[path.length - 1]).toBe(b);
    }
  });

  it('returns a direct adjacent ground route without an A* search', () => {
    const map = BattleMap.generate(5552, 4, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0];
    const neighbors: number[] = [];
    map.neighborsOf(start!, neighbors);
    const goal = neighbors.find(
      (cell) => map.isGroundPassable(cell) && map.groundStepAllowed(start!, cell),
    );
    expect(goal).toBeDefined();
    const path = pathfinder.find(start!, goal!, DomainId.Ground);
    expect(path).toEqual([goal]);
    expect(pathfinder.lastExpansions).toBe(0);
  });

  it('reports exhausted group searches at a caller-provided cap', () => {
    const map = BattleMap.generate(8801, 4, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    const paths = pathfinder.findManyFromGoals(
      [start],
      [goal],
      DomainId.Ground,
      undefined,
      1,
    );
    expect(pathfinder.budgetExhausted).toBe(true);
    expect(paths[0]).toBeNull();
  });

  it('rejects disconnected water components before starting A*', () => {
    const map = BattleMap.generate(5552, 4, 64, 64);
    let a = -1;
    let b = -1;
    let firstComponent = -1;
    for (let cell = 0; cell < map.cellCount; cell++) {
      if (!map.isWaterPassable(cell)) continue;
      const component = map.componentOf(DomainId.Water, cell);
      if (a < 0) {
        a = cell;
        firstComponent = component;
      } else if (component !== firstComponent) {
        b = cell;
        break;
      }
    }
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThanOrEqual(0);
    const pathfinder = new Pathfinder(map);
    expect(pathfinder.find(a, b, DomainId.Water)).toBeNull();
    expect(pathfinder.lastExpansions).toBe(0);
  });

  it('finds long reachable routes on a maximum-cell theater', () => {
    const map = BattleMap.generate(6, 2, 32, 4096);
    expect(map.cellCount).toBe(0x20000);
    const pathfinder = new Pathfinder(map);
    const start = 22213;
    const goal = 93246;
    expect(map.componentOf(DomainId.Ground, start)).toBe(
      map.componentOf(DomainId.Ground, goal),
    );
    const path = pathfinder.find(start, goal, DomainId.Ground);
    expect(path).not.toBeNull();
    expect(pathfinder.budgetExhausted).toBe(false);
  });

  it('returns a direct optimal air route without an A* search', () => {
    const map = BattleMap.generate(5551, 4, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    const a = offsetToAxial(map.colOf(start), map.rowOf(start));
    const b = offsetToAxial(map.colOf(goal), map.rowOf(goal));
    const path = pathfinder.find(start, goal, DomainId.Air);
    expect(path).not.toBeNull();
    expect(pathfinder.lastExpansions).toBe(0);
    expect(path).toHaveLength(axialDistance(a.q, a.r, b.q, b.r));
    let previous = start;
    for (const cell of path!) {
      const previousAxial = offsetToAxial(map.colOf(previous!), map.rowOf(previous!));
      const nextAxial = offsetToAxial(map.colOf(cell), map.rowOf(cell));
      expect(axialDistance(previousAxial.q, previousAxial.r, nextAxial.q, nextAxial.r)).toBe(1);
      previous = cell;
    }
    expect(path![path!.length - 1]).toBe(goal);
  });

  it('returns optimal adjacent flow paths for a group', () => {
    const map = BattleMap.generate(7777, 4, 64, 64);
    const starts = formationSlots(map, map.startSlots[0]!, 8, DomainId.Ground, () => true);
    const goals = formationSlots(map, map.startSlots[1]!, 8, DomainId.Ground, () => true);
    const pathfinder = new Pathfinder(map);
    const paths = pathfinder.findManyFromGoals(starts, goals, DomainId.Ground);
    expect(paths).toHaveLength(starts.length);
    const goalSet = new Set(goals);
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      expect(path).not.toBeNull();
      if (!path) continue;
      let prev = starts[i];
      for (const cell of path) {
        expect(map.isGroundPassable(cell)).toBe(true);
        expectAdjacent(map, prev!, cell);
        prev = cell;
      }
      if (path.length) expect(goalSet.has(path[path.length - 1]!)).toBe(true);
    }
  });

  it('matches individual optimal A* costs with the shared flow field', () => {
    const map = BattleMap.generate(4444, 4, 64, 64);
    const starts = formationSlots(map, map.startSlots[0]!, 6, DomainId.Ground, () => true);
    const goal = map.startSlots[1]!;
    const pathfinder = new Pathfinder(map);
    const shared = pathfinder.findManyFromGoals(starts, [goal], DomainId.Ground);
    const cost = (start: number, path: number[]): number => {
      let total = 0;
      let prev = start;
      for (const cell of path) {
        total += map.groundCost(cell);
        expectAdjacent(map, prev, cell);
        prev = cell;
      }
      return total;
    };
    for (let i = 0; i < starts.length; i++) {
      const individual = pathfinder.find(starts[i]!, goal, DomainId.Ground);
      expect(individual).not.toBeNull();
      expect(shared[i]).not.toBeNull();
      if (!individual || !shared[i]) continue;
      expect(cost(starts[i]!, shared[i]!)).toBeCloseTo(cost(starts[i]!, individual), 5);
    }
  });

  it('prefers a cheaper adjacent dynamic-cost goal over source-cell weighting', () => {
    const map = BattleMap.generate(1357, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const neighbors: number[] = [];
    map.neighborsOf(start, neighbors);
    const candidates = neighbors
      .filter((cell) => map.isGroundPassable(cell) && !map.groundBlocked[cell])
      .sort((a, b) => a - b);
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    const first = candidates[0]!;
    const second = candidates[1]!;
    const extra = (cell: number): number => (cell === first ? 9 : cell === second ? 0 : 0);
    const path = pathfinder.findManyFromGoals(
      [start],
      [first, second],
      DomainId.Ground,
      extra,
    )[0];
    expect(path).not.toBeNull();
    expect(path![path!.length - 1]).toBe(second);
  });

  it('matches the cheapest forward goal in a multi-goal dynamic-cost field', () => {
    const map = BattleMap.generate(2468, 4, 64, 64);
    const pathfinder = new Pathfinder(map);
    const extra = (cell: number): number => ((cell * 13) % 11) * 0.3;
    const start = map.startSlots[0]!;
    const goals = [map.startSlots[1]!, map.startSlots[2]!];
    const routeCost = (path: number[]): number => {
      let total = 0;
      for (const cell of path) total += map.groundCost(cell) + extra(cell);
      return total;
    };
    const shared = pathfinder.findManyFromGoals(
      [start],
      goals,
      DomainId.Ground,
      extra,
    )[0];
    const first = pathfinder.find(start, goals[0]!, DomainId.Ground, extra);
    const second = pathfinder.find(start, goals[1]!, DomainId.Ground, extra);
    expect(shared).not.toBeNull();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    const best = Math.min(routeCost(first!), routeCost(second!));
    expect(routeCost(shared!)).toBeLessThanOrEqual(best + 1e-6);
  });

  it('keeps dynamic weighted routes valid and within the 1.3 bound', () => {
    const map = BattleMap.generate(8888, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    const extra = (cell: number): number => ((cell * 17) % 9) * 0.35;
    const optimal = pathfinder.findManyFromGoals(
      [start],
      [goal],
      DomainId.Ground,
      extra,
    )[0];
    const weighted = pathfinder.find(start, goal, DomainId.Ground, extra);
    expect(optimal).not.toBeNull();
    expect(weighted).not.toBeNull();
    const routeCost = (path: number[]): number => {
      let total = 0;
      let prev = start;
      for (const cell of path) {
        expectAdjacent(map, prev!, cell);
        total += map.groundCost(cell) + extra(cell);
        prev = cell;
      }
      return total;
    };
    const optimalCost = routeCost(optimal!);
    const weightedCost = routeCost(weighted!);
    expect(optimal![optimal!.length - 1]).toBe(goal);
    expect(weighted![weighted!.length - 1]).toBe(goal);
    expect(optimalCost).toBeGreaterThan(0);
    expect(weightedCost).toBeLessThanOrEqual(optimalCost * 1.3 + 1e-5);
  });

  it('matches an independent Dijkstra cost on mixed terrain with dynamic costs', () => {
    const map = BattleMap.generate(2469, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const extra = (cell: number): number => ((cell * 13) % 11) * 0.3;
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    const shared = pathfinder.findManyFromGoals([start], [goal], DomainId.Ground, extra)[0];
    expect(shared).not.toBeNull();
    if (!shared) return;

    const dist = new Float64Array(map.cellCount).fill(Infinity);
    dist[start] = 0;
    const heap = new MinHeap(Math.min(map.cellCount, 8192));
    heap.push(start, 0);
    while (heap.size > 0) {
      const current = heap.pop();
      const currentCost = dist[current]!;
      if (current === goal) break;
      if (!Number.isFinite(currentCost)) continue;
      const mask = map.groundStepMask[current]!;
      const base = current * 6;
      for (let i = 0; i < map.neighborCount[current]!; i++) {
        if (((mask >> i) & 1) === 0) continue;
        const next = map.neighborCells[base + i]!;
        const weight = map.groundCost(next) + extra(next);
        const candidate = currentCost + weight;
        if (candidate < dist[next]!) {
          dist[next] = candidate;
          heap.push(next, candidate);
        }
      }
    }
    let sharedCost = 0;
    let previous = start;
    for (const cell of shared) {
      expectAdjacent(map, previous, cell);
      sharedCost += map.groundCost(cell) + extra(cell);
      previous = cell;
    }
    expect(shared[shared.length - 1]).toBe(goal);
    expect(sharedCost).toBeCloseTo(dist[goal]!, 5);
  });

  it('rejects fractional cells, non-finite world picks, and path endpoints', () => {
    const map = BattleMap.generate(5554, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    expect(map.inBounds(0.5, 1)).toBe(false);
    expect(map.inBounds(1, 0.5)).toBe(false);
    expect(map.worldToCell(Number.NaN, 0)).toBe(-1);
    expect(map.worldToCell(0, Number.NaN)).toBe(-1);
    expect(pathfinder.find(start, Number.NaN, DomainId.Air)).toBeNull();
    expect(pathfinder.find(start, 1.5, DomainId.Air)).toBeNull();
    expect(pathfinder.find(1.5, start, DomainId.Ground)).toBeNull();
    expect(pathfinder.find(start, Number.NaN, DomainId.Ground)).toBeNull();
  });

  it('detours an aircraft around a dynamically penalized cell', () => {
    const map = BattleMap.generate(5553, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    const straight = pathfinder.find(start, goal, DomainId.Air);
    expect(straight).not.toBeNull();
    if (!straight) return;
    expect(straight.length).toBeGreaterThan(2);
    const blocked = straight[Math.floor(straight.length / 2)]!;
    const detour = pathfinder.find(
      start,
      goal,
      DomainId.Air,
      (cell) => (cell === blocked ? 1e6 : 0),
    );
    expect(detour).not.toBeNull();
    expect(detour).not.toContain(blocked);
    expect(detour!.at(-1)).toBe(goal);
  });

  it('detours an aircraft around a hard-excluded cell', () => {
    const map = BattleMap.generate(5553, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    const straight = pathfinder.find(start, goal, DomainId.Air);
    expect(straight).not.toBeNull();
    if (!straight) return;
    const blocked = straight[Math.floor(straight.length / 2)]!;
    const detour = pathfinder.find(
      start,
      goal,
      DomainId.Air,
      undefined,
      undefined,
      (cell) => cell === blocked,
    );
    expect(detour).not.toBeNull();
    expect(detour).not.toContain(blocked);
    expect(detour!.at(-1)).toBe(goal);
  });

  it('validates domain and passability for same-cell and mixed-start queries', () => {
    const map = BattleMap.generate(5555, 2, 64, 64);
    const pathfinder = new Pathfinder(map);
    const start = map.startSlots[0]!;
    const goal = map.startSlots[1]!;
    let blocked = -1;
    for (let cell = 0; cell < map.cellCount; cell++) {
      if (cell !== start && cell !== goal && map.isGroundPassable(cell)) {
        blocked = cell;
        break;
      }
    }
    expect(blocked).toBeGreaterThanOrEqual(0);
    expect(pathfinder.find(start, start, DomainId.Ground)).toEqual([]);
    expect(pathfinder.find(start, start, DomainId.Water)).toBeNull();
    map.setBlocked([blocked!], 'land', true);
    expect(pathfinder.find(blocked!, blocked!, DomainId.Ground)).toBeNull();
    const paths = pathfinder.findManyFromGoals([start, -1], [goal], DomainId.Ground);
    expect(paths[0]).not.toBeNull();
    expect(paths[1]).toBeNull();
  });

  it('returns a valid straight line for long air routes without A* fallback', () => {
    const map = BattleMap.generate(777, 24);
    const pathfinder = new Pathfinder(map);
    const path = pathfinder.find(19020, 116142, DomainId.Air);
    expect(path).not.toBeNull();
    expect(pathfinder.lastExpansions).toBe(0);
    expect(path!.at(-1)).toBe(116142);
    expect(path!.length).toBeGreaterThan(400);
    let previous = 19020;
    for (const cell of path!) {
      expectAdjacent(map, previous, cell);
      previous = cell;
    }
  });

  it('returns no formation slots when no slot is available', () => {
    const map = BattleMap.generate(5656, 4, 64, 64);
    const center = map.startSlots[0]!;
    expect(formationSlots(map, center, 0, DomainId.Ground, () => true)).toEqual([]);
    expect(formationSlots(map, center, 4, DomainId.Ground, () => false)).toEqual([]);
  });

  it('creates unique, passable formation slots', () => {
    const map = BattleMap.generate(5656, 4, 64, 64);
    const center = map.startSlots[0];
    const slots = formationSlots(map, center!, 24, DomainId.Ground, () => true);
    expect(new Set(slots).size).toBe(slots.length);
    expect(slots.length).toBeGreaterThanOrEqual(20);
    for (const cell of slots) {
      expect(map.isGroundPassableStatic(cell)).toBe(true);
      expect(map.isWater(cell)).toBe(false);
    }
  });
});
