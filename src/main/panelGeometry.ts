export const PANEL_WIDTH = 420;
export const MIN_PANEL_HEIGHT = 180;
export const MAX_PANEL_HEIGHT = 640;

// 트레이 아래에 붙는 팝업이라 작업 영역 가장자리에 16px은 남겨둔다.
const WORK_AREA_MARGIN = 16;

/**
 * 렌더러가 보고한 콘텐츠 높이를 실제로 쓸 수 있는 창 높이로 좁힌다.
 * 작업 영역이 최소 높이보다도 좁은 화면에서는 최소 높이를 포기한다. 그러지 않으면
 * 화면보다 큰 창이 만들어져 위치 보정이 뒤집히고 패널이 작업 영역 밖으로 나간다.
 */
export function clampPanelHeight(height: number, workArea: { height: number }): number {
  const available = Math.min(MAX_PANEL_HEIGHT, Math.max(1, workArea.height - WORK_AREA_MARGIN));
  if (!Number.isFinite(height)) {
    return available;
  }

  const floor = Math.min(MIN_PANEL_HEIGHT, available);
  return Math.max(floor, Math.min(Math.round(height), available));
}

type Rect = { x: number; y: number; width: number; height: number };

// 트레이와 패널 사이, 그리고 작업 영역 가장자리와 패널 사이 간격.
const PANEL_GAP = 8;

/**
 * 패널을 놓을 좌상단 좌표를 구한다.
 *
 * 트레이 위치를 알면 트레이 바로 아래(또는 작업 영역 안으로 밀려 들어간 자리)에 둔다.
 * 리눅스 AppIndicator처럼 트레이 위치를 알려 주지 않는 환경에서는 화면 가운데가 아니라
 * 트레이가 모여 있는 오른쪽 구석에 둔다. 위쪽에 패널이 있으면(GNOME 상단 바) 오른쪽 위에
 * 둔다. 아래쪽 독이 상단 바보다 두꺼워도 트레이는 상단 바에 있으므로 두께로 고르지 않는다.
 * 위쪽 패널이 없고 아래쪽만 잘려 있을 때(KDE 기본 패널, 작업 표시줄)만 오른쪽 아래에 둔다.
 */
export function computePanelPosition(input: {
  workArea: Rect;
  displayBounds: Rect;
  windowSize: { width: number; height: number };
  trayBounds: Rect | null;
}): { x: number; y: number } {
  const { workArea, displayBounds, windowSize, trayBounds } = input;
  const minX = workArea.x + PANEL_GAP;
  const maxX = workArea.x + workArea.width - windowSize.width - PANEL_GAP;
  const minY = workArea.y + PANEL_GAP;
  const maxY = workArea.y + workArea.height - windowSize.height - PANEL_GAP;

  let targetX: number;
  let targetY: number;
  if (trayBounds) {
    targetX = Math.round(trayBounds.x + trayBounds.width / 2 - windowSize.width / 2);
    targetY = Math.round(trayBounds.y + trayBounds.height + PANEL_GAP);
  } else {
    const bottomInset = displayBounds.y + displayBounds.height - (workArea.y + workArea.height);
    const topInset = workArea.y - displayBounds.y;
    targetX = maxX;
    targetY = topInset <= 0 && bottomInset > 0 ? maxY : minY;
  }

  return {
    x: Math.min(Math.max(targetX, minX), maxX),
    y: Math.min(Math.max(targetY, minY), maxY)
  };
}
