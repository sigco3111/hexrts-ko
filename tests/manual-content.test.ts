import { describe, expect, it } from 'vitest';
import { BUILDING_DEFS, UNIT_DEFS } from '../src/sim/defs';
import { BUILD_RANGE } from '../src/sim/types';
import { MANUAL_HTML } from '../src/ui/manual';

describe('field manual content', () => {
  it('keeps the documented control sections and current limits', () => {
    for (const heading of [
      '카메라 및 선택',
      '명령',
      '경제',
      '전투',
      '네트워크',
      'UI 성능',
    ]) {
      expect(MANUAL_HTML).toContain(`<h3>${heading}</h3>`);
    }
    for (const key of ['WASD', 'Q', 'E', 'F1', 'T', 'P', 'L', 'U', 'H', 'DEL', 'ALT+KEY']) {
      expect(MANUAL_HTML).toContain(`<kbd>${key}</kbd>`);
    }
    expect(MANUAL_HTML).toContain('공장 대기열은 최대 256개');
    expect(MANUAL_HTML).toContain('항만 보급정은 T1 수상 구조물');
  });

  it('matches live economy, combat and support values', () => {
    const commander = UNIT_DEFS['commander']!;
    const infantry = UNIT_DEFS['infantry']!;
    const tank = UNIT_DEFS['tank']!;
    const artillery = UNIT_DEFS['artillery']!;
    const heavyArtillery = BUILDING_DEFS['artillery2']!;
    const radar = BUILDING_DEFS['radar']!;
    const radar2 = BUILDING_DEFS['radar2']!;
    const sonar = BUILDING_DEFS['sonar']!;
    const sonar2 = BUILDING_DEFS['sonar2']!;
    const converter = BUILDING_DEFS['converter']!;
    const converter2 = BUILDING_DEFS['converter2']!;
    expect(MANUAL_HTML).toContain(
      `초당 질량 ${commander.massIncome}, 에너지 ${commander.energyIncome}`,
    );
    expect(MANUAL_HTML).toContain(
      `초당 질량 ${BUILDING_DEFS['mex']!.massIncome}, T2 추출기는 ${BUILDING_DEFS['mex2']!.massIncome}`,
    );
    expect(MANUAL_HTML).toContain(
      `T1에서 초당 에너지 ${BUILDING_DEFS['power']!.energyIncome}, T2에서 ${BUILDING_DEFS['power2']!.energyIncome}`,
    );
    expect(MANUAL_HTML).toContain(
      `초당 에너지 ${converter.energyToMass!.energyPerSecond}당 질량 ${converter.energyToMass!.massPerSecond}`,
    );
    expect(MANUAL_HTML).toContain(
      `초당 에너지 ${converter2.energyToMass!.energyPerSecond}당 질량 ${converter2.energyToMass!.massPerSecond}`,
    );
    expect(MANUAL_HTML).toContain(
      `소총 분대는 값싼 ${infantry.cost.mass} M의 밀집 전열로 ${infantry.weapons[0]!.range} m에서, 전차는 ${tank.weapons[0]!.range} m, 기동 포병은 ${artillery.weapons[0]!.range} m, 중형 고정 포병은 ${heavyArtillery.weapons[0]!.range} m`,
    );
    expect(MANUAL_HTML).toContain(
      `${radar.radar!.range}/${radar2.radar!.range} m`,
    );
    expect(MANUAL_HTML).toContain(
      `${sonar.radar!.range}/${sonar2.radar!.range} m`,
    );
    expect(MANUAL_HTML).toContain(`${BUILD_RANGE}헥스의 지원 범위`);
    expect(MANUAL_HTML).toContain(`체력이 ${commander.hp.toLocaleString('en-US')}`);
    expect(MANUAL_HTML).toContain(
      BUILDING_DEFS['factory']!.cost.energy.toLocaleString('en-US'),
    );
    expect(MANUAL_HTML).toContain(
      BUILDING_DEFS['airpad']!.cost.energy.toLocaleString('en-US'),
    );
  });
});
