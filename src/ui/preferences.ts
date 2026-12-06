type UiScale = 'compact' | 'auto' | 'large';
export type CameraSpeed = 'slow' | 'normal' | 'fast';

export interface Preferences {
  uiScale: UiScale;
  reducedMotion: boolean;
  highContrast: boolean;
  cameraSpeed: CameraSpeed;
  zoomSpeed: CameraSpeed;
  alwaysHealthBars: boolean;
}

const STORAGE_KEY = 'hexrts.preferences';
const DEFAULTS: Preferences = {
  uiScale: 'auto',
  reducedMotion: false,
  highContrast: false,
  cameraSpeed: 'normal',
  zoomSpeed: 'normal',
  alwaysHealthBars: false,
};
let current: Preferences = { ...DEFAULTS };

function validScale(value: unknown): value is UiScale {
  return value === 'compact' || value === 'auto' || value === 'large';
}

function validCameraSpeed(value: unknown): value is CameraSpeed {
  return value === 'slow' || value === 'normal' || value === 'fast';
}

export function loadPreferences(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Preferences>;
    current = {
      uiScale: validScale(raw.uiScale) ? raw.uiScale : DEFAULTS.uiScale,
      reducedMotion: raw.reducedMotion === true,
      highContrast: raw.highContrast === true,
      cameraSpeed: validCameraSpeed(raw.cameraSpeed) ? raw.cameraSpeed : DEFAULTS.cameraSpeed,
      zoomSpeed: validCameraSpeed(raw.zoomSpeed) ? raw.zoomSpeed : DEFAULTS.zoomSpeed,
      alwaysHealthBars: raw.alwaysHealthBars === true,
    };
  } catch {
    current = { ...DEFAULTS };
  }
  applyPreferences(current);
  if (typeof window.matchMedia === 'function') {
    window
      .matchMedia('(prefers-reduced-motion: reduce)')
      .addEventListener('change', () => applyPreferences(current));
  }
}

export function getPreferences(): Preferences {
  return current;
}

function savePreferences(prefs: Preferences): void {
  current = { ...prefs };
  applyPreferences(current);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Preferences are optional; the live UI still updates.
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function applyPreferences(prefs: Preferences): void {
  const root = document.documentElement;
  if (prefs.uiScale === 'auto') delete root.dataset['uiScale'];
  else root.dataset['uiScale'] = prefs.uiScale;
  // One DOM state covers the interface toggle and the OS preference so the
  // stylesheet needs a single reduced-motion rule.
  root.dataset['motion'] = prefs.reducedMotion || prefersReducedMotion() ? 'reduced' : 'full';
  root.dataset['contrast'] = prefs.highContrast ? 'high' : 'normal';
  window.dispatchEvent(new CustomEvent('hexrts:preferences', { detail: { ...prefs } }));
}

function scaleButton(value: UiScale, label: string, detail: string): string {
  const active = current.uiScale === value;
  return `<button class="settings-choice ${active ? 'active' : ''}" data-pref-key="uiScale" data-pref-value="${value}" aria-pressed="${active}">
    <b>${label}</b><span>${detail}</span>
  </button>`;
}

function toggleButton(
  key: 'reducedMotion' | 'highContrast' | 'alwaysHealthBars',
  label: string,
  detail: string,
): string {
  const on = current[key];
  return `<div class="settings-toggle-row">
    <div class="settings-copy"><b>${label}</b><span>${detail}</span></div>
    <button class="settings-switch ${on ? 'on' : ''}" data-pref-key="${key}" aria-pressed="${on}" aria-label="${label}">
      <i></i><span>${on ? 'ON' : 'OFF'}</span>
    </button>
  </div>`;
}

function cameraChoice(
  key: 'cameraSpeed' | 'zoomSpeed',
  label: string,
  detail: string,
): string {
  const currentValue = current[key];
  const choice = (value: CameraSpeed, text: string): string =>
    `<button data-pref-key="${key}" data-pref-value="${value}" aria-pressed="${currentValue === value}" class="${currentValue === value ? 'active' : ''}">${text}</button>`;
  return `<div class="settings-camera-row">
    <div class="settings-copy"><b>${label}</b><span>${detail}</span></div>
    <div class="settings-camera-segment" role="group" aria-label="${label}">
      ${choice('slow', '느림')}${choice('normal', '보통')}${choice('fast', '빠름')}
    </div>
  </div>`;
}

export function settingsMarkup(): string {
  return `<div class="settings-body">
    <section class="settings-section">
      <div class="settings-section-head"><span>인터페이스 크기</span><em>모든 지휘 패널에 적용</em></div>
      <div class="settings-scale" role="group" aria-label="인터페이스 크기">
        ${scaleButton('compact', '촘촘하게', '조밀 · 1.08×')}
        ${scaleButton('auto', '반응형', '창 크기에 맞춤')}
        ${scaleButton('large', '크게', '읽기 쉬움 · 1.3×')}
      </div>
      <p class="settings-help">반응형은 화면 크기와 대형 디스플레이 규칙을 따릅니다. 촘촘하게와 크게는 해상도와 관계없이 글자 크기를 고정합니다.</p>
    </section>
    <section class="settings-section">
      <div class="settings-section-head"><span>카메라 및 화면</span><em>반응 속도와 전술 표시</em></div>
      ${cameraChoice('cameraSpeed', '키보드 이동', 'WASD와 방향키 카메라 속도.')}
      ${cameraChoice('zoomSpeed', '휠 확대/축소', '마우스 휠 확대/축소 반응 속도.')}
      ${toggleButton('alwaysHealthBars', '체력 바 항상 표시', '피해 없는 유닛에도 바를 그립니다. 대규모 전투에서는 성능이 떨어질 수 있습니다.')}
    </section>
    <section class="settings-section">
      <div class="settings-section-head"><span>접근성</span><em>실시간 인터페이스 동작</em></div>
      ${toggleButton('reducedMotion', '움직임 줄이기', '스캔, 맥동, 패널 전환 효과를 끕니다.')}
      ${toggleButton('highContrast', '고대비', '보조 글자와 패널 대비를 높입니다.')}
    </section>
    <section class="settings-section settings-about">
      <div class="settings-section-head"><span>로컬 설정</span><em>이 브라우저에 저장</em></div>
      <div class="settings-facts">
        <div><span>UI 방식</span><b>DOM + CANVAS2D</b></div>
        <div><span>입력</span><b>마우스 · 키보드</b></div>
        <div><span>텔레메트리</span><b>꺼짐</b></div>
        <div><span>RENDER</span><b>WEBGPU / WEBGL2</b></div>
      </div>
      <button class="link-btn settings-reset" data-pref-reset>RESTORE DEFAULTS</button>
    </section>
  </div>`;
}

export function syncPreferenceControls(root: ParentNode = document): void {
  for (const control of root.querySelectorAll<HTMLElement>('[data-pref-key]')) {
    const key = control.dataset['prefKey'];
    if (key === 'uiScale') {
      const active = current.uiScale === control.dataset['prefValue'];
      control.classList.toggle('active', active);
      control.setAttribute('aria-pressed', active ? 'true' : 'false');
    } else if (
      key === 'reducedMotion' ||
      key === 'highContrast' ||
      key === 'alwaysHealthBars'
    ) {
      const on = current[key];
      control.classList.toggle('on', on);
      control.setAttribute('aria-pressed', on ? 'true' : 'false');
      const label = control.querySelector('span');
      if (label) label.textContent = on ? 'ON' : 'OFF';
    } else if (key === 'cameraSpeed' || key === 'zoomSpeed') {
      const active = current[key] === control.dataset['prefValue'];
      control.classList.toggle('active', active);
      control.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
}

export function onPreferenceClick(event: Event): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  if (target.closest('[data-pref-reset]')) {
    savePreferences({ ...DEFAULTS });
    syncPreferenceControls();
    return true;
  }
  const control = target.closest<HTMLElement>('[data-pref-key]');
  if (!control) return false;
  const key = control.dataset['prefKey'];
  if (key === 'uiScale') {
    const value = control.dataset['prefValue'];
    if (!validScale(value)) return true;
    savePreferences({ ...current, uiScale: value });
  } else if (key === 'reducedMotion') {
    savePreferences({ ...current, reducedMotion: !current.reducedMotion });
  } else if (key === 'highContrast') {
    savePreferences({ ...current, highContrast: !current.highContrast });
  } else if (key === 'alwaysHealthBars') {
    savePreferences({ ...current, alwaysHealthBars: !current.alwaysHealthBars });
  } else if (key === 'cameraSpeed' || key === 'zoomSpeed') {
    const value = control.dataset['prefValue'];
    if (!validCameraSpeed(value)) return true;
    savePreferences({ ...current, [key]: value });
  } else {
    return false;
  }
  syncPreferenceControls();
  return true;
}
