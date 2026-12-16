/**
 * 제공자 사용률은 소수점까지 그대로 저장하고, 보여 줄 때만 이 함수들로 다듬는다.
 * 정수로 반올림해 저장하면 99%에 머무는 동안 기록이 평평해져 소진 속도가 0으로
 * 수렴하고, 예상 소진 시각이 줄어들지 않고 오히려 뒤로 밀린다.
 *
 * 두 함수 모두 실제로 100%가 되기 전에는 100을 보여 주지 않는다. 99.96%를
 * 반올림해 100%로 보여 주면 아직 쓸 수 있는데도 다 쓴 것처럼 보인다.
 */

/**
 * 정수면 그대로(72%), 소수가 있으면 둘째 자리까지(72.35%). 패널처럼 자리가 넉넉한 곳에 쓴다.
 * Claude·Codex는 서버가 정수만 주므로 72.00처럼 없는 정밀도를 붙이지 않는다.
 */
export function formatUsagePercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }
  if (value >= 100) {
    return "100";
  }
  const hundredths = Math.min(9_999, Math.round(value * 100));
  return hundredths % 100 === 0 ? String(hundredths / 100) : (hundredths / 100).toFixed(2);
}

/** 정수만. 트레이 아이콘과 메뉴바처럼 자리가 좁은 곳에 쓴다. */
export function formatCompactUsagePercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0";
  }
  if (value >= 100) {
    return "100";
  }
  return String(Math.min(99, Math.round(value)));
}
