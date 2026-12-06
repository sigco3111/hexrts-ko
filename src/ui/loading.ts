const LOADING_TIPS = [
  '건설 유닛이 공장을 지원하면 대기열이 더 빨리 비워집니다.',
  '부대 1–9는 명령 도크 위의 새 리본에서 호출할 수 있습니다.',
  '건설 모드에서 Shift+우클릭 드래그로 구조물을 한 블록 가득 예약합니다.',
  '공장 집결지는 점선 배치 선으로 표시됩니다.',
  '저장 금고는 질량과 에너지 상한을 모두 올립니다.',
  '야전 공병은 T2 구조물을, 함대 공병은 해상 계열을 엽니다.',
];

/** Owns the match loading overlay and its startup-error action. */
export class LoadingView {
  private element: HTMLElement | null = null;
  private tipTimer = 0;
  private recoveryTimer = 0;
  private tipIndex = 0;
  private errored = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly onReturnToMenu: () => void,
  ) {
    window.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !this.element || event.isComposing) return;
      event.preventDefault();
      this.returnToMenu();
    });
  }

  private returnToMenu(): void {
    this.hide();
    this.onReturnToMenu();
  }

  show(status: string): void {
    // A retry must rebuild the overlay; patching only the status would leave
    // the red alert styling, removed progress bar and return button behind.
    if (this.errored) this.hide();
    if (!this.element) {
      const el = document.createElement('div');
      el.className = 'loading-screen';
      el.innerHTML = `<div class="loading-topline">
          <span class="loading-signal"><span class="signal-dot"></span>현장 측량 연결 활성</span>
          <span>시트 00 // 전장 동기화</span>
          <span>로컬 시뮬레이션</span>
        </div>
        <div class="loading-core">
          <div class="loading-plate-top"><span>지도 00 — 전장 동기화</span><span>축척 1:240</span></div>
          <div class="loading-hex"><i></i><i></i><i></i></div>
          <div class="loading-title">벡터 <span>헥스</span></div>
          <div class="loading-sub">가까운 미래 전장 측량</div>
          <div class="loading-status" role="status" aria-live="polite"></div>
          <div class="loading-bar"><i></i></div>
          <div class="loading-tip"><b>팁</b><span data-loading-tip>${LOADING_TIPS[0]}</span></div>
        </div>
        <div class="loading-footline">
          <span>30 Hz 결정론적 코어</span>
          <span>절차 지형 · 락스텝 · WebGPU</span>
        </div>`;
      const statusEl = el.querySelector<HTMLElement>('.loading-status');
      if (statusEl) statusEl.textContent = status;
      this.root.appendChild(el);
      this.element = el;
      this.tipIndex = 0;
      this.tipTimer = window.setInterval(() => {
        const tip = el.querySelector<HTMLElement>('[data-loading-tip]');
        if (!tip) return;
        this.tipIndex = (this.tipIndex + 1) % LOADING_TIPS.length;
        tip.textContent = LOADING_TIPS[this.tipIndex]!;
      }, 3200);
    } else {
      const statusEl = this.element.querySelector('.loading-status');
      if (statusEl) statusEl.textContent = status;
    }
    if (
      !this.recoveryTimer &&
      !this.errored &&
      !this.element.querySelector('.loading-recovery-action')
    ) {
      this.recoveryTimer = window.setTimeout(() => {
        this.recoveryTimer = 0;
        if (!this.element || this.errored) return;
        const status = this.element.querySelector<HTMLElement>('.loading-status');
        if (status) status.textContent = '시작이 예상보다 오래 걸리고 있습니다';
        const back = document.createElement('button');
        back.className = 'wide-btn loading-recovery-action';
        back.style.width = '240px';
        back.textContent = '메뉴로 돌아가기';
        back.addEventListener('click', () => this.returnToMenu());
        (this.element.querySelector<HTMLElement>('.loading-core') ?? this.element).appendChild(
          back,
        );
        back.focus({ preventScroll: true });
      }, 15_000);
    }
  }

  private clearRecovery(): void {
    if (this.recoveryTimer) {
      window.clearTimeout(this.recoveryTimer);
      this.recoveryTimer = 0;
    }
    this.element?.querySelector('.loading-recovery-action')?.remove();
  }

  hide(): void {
    if (this.tipTimer) {
      window.clearInterval(this.tipTimer);
      this.tipTimer = 0;
    }
    this.clearRecovery();
    this.element?.remove();
    this.element = null;
    this.errored = false;
  }

  showError(message: string): void {
    if (!this.element) this.show(message);
    const el = this.element;
    if (!el) return;
    this.errored = true;
    this.clearRecovery();
    const status = el.querySelector<HTMLElement>('.loading-status');
    if (status) {
      status.textContent = `시작 실패: ${message}`;
      status.style.color = 'var(--flag)';
      status.setAttribute('role', 'alert');
      status.setAttribute('aria-live', 'assertive');
    }
    if (this.tipTimer) {
      window.clearInterval(this.tipTimer);
      this.tipTimer = 0;
    }
    el.querySelector<HTMLElement>('.loading-bar')?.remove();
    el.querySelector<HTMLElement>('.loading-error-action')?.remove();
    const back = document.createElement('button');
    back.className = 'wide-btn danger loading-error-action';
    back.style.width = '240px';
    back.textContent = '메뉴로 돌아가기';
    back.addEventListener('click', () => this.returnToMenu());
    (el.querySelector<HTMLElement>('.loading-core') ?? el).appendChild(back);
    back.focus({ preventScroll: true });
  }
}
