import { BUILD_RANGE } from '../sim/types';

/** Shared field-manual body. Loaded on demand from both the menu and HUD. */
export const MANUAL_HTML = `
        <section><h3>카메라 및 선택</h3>
          <div class="key-row"><span class="keycaps"><kbd>WASD</kbd></span><span class="key-desc">카메라 이동</span></div>
          <div class="key-row"><span class="keycaps"><kbd>Q</kbd><kbd>E</kbd></span><span class="key-desc">시점 회전</span></div>
          <div class="key-row"><span class="keycaps"><kbd>휠</kbd></span><span class="key-desc">확대/축소</span></div>
          <div class="key-row"><span class="keycaps"><kbd>휠클릭 드래그</kbd></span><span class="key-desc">잡고 이동</span></div>
          <div class="key-row"><span class="keycaps"><kbd>HOME</kbd></span><span class="key-desc">본진으로 이동</span></div>
          <div class="key-row"><span class="keycaps"><kbd>좌클릭</kbd></span><span class="key-desc">선택 / 상자 선택</span></div>
          <div class="key-row"><span class="keycaps"><kbd>SHIFT</kbd></span><span class="key-desc">선택에 추가 / 명령 예약</span></div>
          <div class="key-row"><span class="keycaps"><kbd>CTRL+A</kbd></span><span class="key-desc">모든 유닛 선택</span></div>
          <div class="key-row"><span class="keycaps"><kbd>CTRL+SHIFT+A</kbd></span><span class="key-desc">전투 유닛만 선택</span></div>
          <div class="key-row"><span class="keycaps"><kbd>CTRL+SHIFT+B</kbd></span><span class="key-desc">화면 내 건설 유닛 선택</span></div>
          <div class="key-row"><span class="keycaps"><kbd>CTRL+SHIFT+1–9</kbd></span><span class="key-desc">선택을 부대에 추가</span></div>
          <div class="key-row"><span class="keycaps"><kbd>CTRL 1-9</kbd></span><span class="key-desc">부대 지정</span></div>
          <div class="key-row"><span class="keycaps"><kbd>1-9</kbd></span><span class="key-desc">부대 호출</span></div>
          <div class="key-row"><span class="keycaps"><kbd>SHIFT+1–9</kbd></span><span class="key-desc">부대를 추가로 호출</span></div>
          <div class="key-row"><span class="keycaps"><kbd>SPACE</kbd></span><span class="key-desc">지휘 메카 또는 본진으로 이동</span></div>
          <div class="key-row"><span class="keycaps"><kbd>F</kbd></span><span class="key-desc">선택 대상으로 이동</span></div>
        </section>
        <section><h3>명령</h3>
          <div class="key-row"><span class="keycaps"><kbd>우클릭</kbd></span><span class="key-desc">상황 명령 / 집결</span></div>
          <div class="key-row"><span class="keycaps"><kbd>T</kbd></span><span class="key-desc">공격 이동</span></div>
          <div class="key-row"><span class="keycaps"><kbd>P</kbd></span><span class="key-desc">순찰</span></div>
          <div class="key-row"><span class="keycaps"><kbd>X</kbd></span><span class="key-desc">정지</span></div>
          <div class="key-row"><span class="keycaps"><kbd>B</kbd></span><span class="key-desc">건설 메뉴</span></div>
          <div class="key-row"><span class="keycaps"><kbd>TAB</kbd><kbd>SHIFT+TAB</kbd></span><span class="key-desc">건설 분류 순환</span></div>
          <div class="key-row"><span class="keycaps"><kbd>R</kbd></span><span class="key-desc">수리 모드</span></div>
          <div class="key-row"><span class="keycaps"><kbd>G</kbd></span><span class="key-desc">지원 모드</span></div>
          <div class="key-row"><span class="keycaps"><kbd>Y</kbd></span><span class="key-desc">집결 모드</span></div>
          <div class="key-row"><span class="keycaps"><kbd>L</kbd></span><span class="key-desc">선택한 공중 수송기에 유닛 탑승</span></div>
          <div class="key-row"><span class="keycaps"><kbd>U</kbd></span><span class="key-desc">착륙 헥스를 골라 화물 하차</span></div>
          <div class="key-row"><span class="keycaps"><kbd>H</kbd></span><span class="key-desc">건설 또는 생산 일시정지/재개</span></div>
          <div class="key-row"><span class="keycaps"><kbd>ENTER</kbd></span><span class="key-desc">릴레이 채팅 입력 (온라인 대전)</span></div>
          <div class="key-row"><span class="keycaps"><kbd>.</kbd></span><span class="key-desc">대기 중인 건설 유닛 모두 선택</span></div>
          <div class="key-row"><span class="keycaps"><kbd>/</kbd></span><span class="key-desc">대기 중인 공장 순환</span></div>
          <div class="key-row"><span class="keycaps"><kbd>Shift+우클릭 드래그</kbd></span><span class="key-desc">영역을 구조물 예약으로 채우기</span></div>
          <div class="key-row"><span class="keycaps"><kbd>DEL</kbd></span><span class="key-desc">선택한 구조물 자폭 (확인 필요)</span></div>
          <div class="key-row"><span class="keycaps"><kbd>Z</kbd></span><span class="key-desc">반복 생산 켜기/끄기</span></div>
          <div class="key-row"><span class="keycaps"><kbd>ALT+KEY</kbd></span><span class="key-desc">건설 / 예약 카드 실행</span></div>
          <div class="key-row"><span class="keycaps"><kbd>F1</kbd><kbd>?</kbd></span><span class="key-desc">야전 교범 열기/닫기</span></div>
          <div class="key-row"><span class="keycaps"><kbd>F3</kbd></span><span class="key-desc">렌더러 / 시뮬레이션 디버그 표시</span></div>
        </section>
        <section><h3>경제</h3>
          <p>질량은 수정 지대에 세운 추출기에서 나오고, 에너지는 핵융합 발전기에서 나옵니다. 제조기는 전력망의 순 잉여 전력만 질량으로 바꾸며, 가만히 있을 때는 전력을 쓰지 않고 비축 에너지도 쓰지 않습니다. 비축 전력이 10% 이하가 되면 완전히 멈추므로 변환 때문에 비축량이 바닥나지 않습니다. 건설과 생산은 두 자원을 계속 소모하며, 한쪽이라도 0이 되면 진행 중인 작업은 대기열을 유지한 채 함께 멈춥니다.</p>
          <p>지휘 메카는 초당 질량 2, 에너지 20을 만듭니다. T1 추출기는 모든 광맥에서 일정하게 초당 질량 2, T2 추출기는 8을 생산하며, 광맥의 풍부함은 수입에 곱해지지 않습니다. 발전기는 T1에서 초당 에너지 20, T2에서 750을 만들고, 제조기는 T1에서 초당 에너지 70당 질량 1, T2에서 초당 에너지 600당 질량 10을 변환합니다. T1 경제 구조물은 헥스 1칸을 차지합니다. T1 공장의 에너지 비용은 지상 2,000 E, 항공/해상 2,150 E입니다. 제조기는 추출기 장악의 대체 수단일 뿐 대신할 수는 없습니다.</p><p>저장 금고는 T1 구조물이며 두 자원의 상한을 모두 올립니다. T2 추출기는 광맥에 바로 지을 수도, 완성된 T1 추출기를 교체할 수도 있습니다. 교체는 안전하게 예약됩니다. T2 계획이 예약되었거나 사거리 안에 있는 동안 T1은 계속 가동되고, 건설 유닛이 실제로 건설을 시작해야 제거됩니다. 사거리 안에 있거나, 일시정지되었거나, 자원이 없어 멈춘 것만으로는 제거되지 않으므로 수입을 바로 잃지 않고 지도 곳곳에 교체를 예약할 수 있습니다. 건설 유닛을 선택하고 수정을 우클릭하면 티어에 맞는 추출기가 자동으로 예약됩니다. T1 지상 공병은 고급 지상 공장과 고급 항공 공장을 지을 수 있고, 고급 조선소에는 해상 건설 유닛이 필요합니다. 호환되는 건설 유닛을 선택하면 세 가지 모두 티어 1 건설 목록에 나타납니다. T1 공장은 T1 유닛만 훈련합니다. 고급 지상 공장은 야전 공병을, 고급 조선소는 함대 공병을 훈련하며, 이 T2 공병이 나머지 T2와 T3 갠트리를 열어 줍니다. 항만 보급정은 T1 수상 구조물과 고급 조선소를 짓고, 함대 공병은 나머지 T2 수상 구조물을 더합니다. 둘 다 자기 건설 티어 안의 일반 구조물을 지을 수 있습니다. 여러 건설 유닛이 구조물이나 공장을 지원하면 더 빨라집니다. 공장 대기열은 최대 256개까지 담으며, 같은 유닛이 연속되면 3× 소총 분대처럼 하나의 묶음 줄로 합쳐지고 묶음 줄은 전체 대기열에서 한 번에 취소할 수 있습니다. 지휘 메카와 모든 공병은 ${BUILD_RANGE}헥스의 지원 범위를 공유하며, 이는 시야보다 의도적으로 짧습니다. 배치와 예약은 시야 밖에서도 가능하고, 아군 건설 계획은 안개 속에서도 보입니다. 선택한 건설 유닛과 공장에는 건설력과 자원 소모가 표시되며, H 키나 선택 패널로 작업을 일시정지/재개할 수 있습니다. 생산 항목을 취소하면 완료된 비율만큼 환급됩니다.</p>
        </section>
        <section><h3>전투</h3>
          <p>역할별 교전 거리: 소총 분대는 값싼 35 M의 밀집 전열로 17 m에서, 전차는 34 m, 기동 포병은 78 m, 중형 고정 포병은 94 m에서 싸웁니다. 시야 거리는 역할에 맞게 조정되어 있어, 정찰 유닛은 무장보다 훨씬 멀리 보고 포병과 박격포는 관측병이 필요합니다. 투사체 속도는 실제 포구 속도가 아니라 RTS에서 읽기 쉬운 비행 시간에 맞춰 조정했습니다. 무장 유닛과 고정 방어 시설에는 유효 건설력 비용이 적용되며, 모든 티어에 저렴한 선택과 비싼 선택이 함께 있습니다. 지상군은 물을 건널 수 없어 다리를 써야 합니다. 아군 지상/수상 유닛은 움직이는 아군 옆을 한 대씩 지나갈 수 있고, 좁은 길에서 정면으로 자리를 바꾸는 것도 가능합니다. 소총 분대는 정찰 자동포보다 사거리가 길고 아군 차량이 있는 헥스를 통과할 수 있지만, 차량 위에서 이동을 끝낼 수는 없습니다. 고지대는 오르막 이동만 늦추며 사거리나 시야는 바꾸지 않습니다. 항공기는 지형을 무시하지만 헥스를 차지하며, 서로 겹치지 않고 피해 다닙니다. 조선소는 물이 필요합니다. 대공 무기는 지상 목표를 맞힐 수 없고, 폭격기는 항공기를 맞힐 수 없습니다. 공격 이동은 사거리 안의 목표와 교전하는 동안 멈춥니다. 레이더는 135/169 m, 해상 소나는 118/169 m에서 신호를 탐지하지만 둘 다 조준 시야를 주지는 않습니다. 전용 대공 시야는 레이더 범위와 미사일 최대 사거리보다 의도적으로 짧아서, 장거리 대공 무기에는 관측병이 필요하거나 가까이 접근해야 합니다. 실드 투사기는 사거리를 와이어프레임 돔과 지면 링으로 표시합니다.</p><p>케스트럴 수송기는 지상 유닛 1기를, 아틀라스 수송기는 적재 칸 4개를 실을 수 있습니다. 수송기를 선택하고 L을 누른 뒤 아군 지상 유닛을 클릭하세요. U를 누르고 땅 헥스를 클릭하면 하차합니다. 수송기를 선택한 채 아군 지상 유닛을 우클릭해도 탑승합니다. 실린 유닛은 전장에서 보이지 않으며 수송기가 파괴되면 함께 파괴됩니다.</p>
          <p>소유한 모든 유닛과 구조물이 파괴되어야만 탈락합니다. 지휘 메카는 체력이 3,150이고 강력한 건설 유닛이자 전투 유닛이어서 잃으면 뼈아프지만 즉시 패배는 아닙니다.</p>
        </section>
        <section><h3>네트워크</h3>
          <p>멀티플레이어는 결정론적 락스텝입니다. 모든 플레이어가 같은 시뮬레이션을 돌리며 WebSocket 릴레이로 명령만 주고받습니다.</p>
        </section>
        <section><h3>UI 성능</h3>
          <p>패널은 DOM을 직접 갱신하고, 체력 바, 선택 상자, 미니맵은 하드웨어 배율 캔버스입니다. 월드는 WebGPU 인스턴싱을 쓰며 WebGL2로 대체됩니다.</p>
        </section>`;
