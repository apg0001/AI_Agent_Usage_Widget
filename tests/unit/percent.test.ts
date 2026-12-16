import { describe, expect, it } from "vitest";
import { formatCompactUsagePercent, formatUsagePercent } from "../../src/shared/percent";

describe("사용률 표시", () => {
  it("정수는 그대로, 소수는 둘째 자리까지 보여 준다", () => {
    expect(formatUsagePercent(72)).toBe("72");
    expect(formatUsagePercent(72.001)).toBe("72");
    expect(formatUsagePercent(72.44)).toBe("72.44");
    expect(formatUsagePercent(72.456)).toBe("72.46");
    expect(formatUsagePercent(0.5)).toBe("0.50");
    expect(formatUsagePercent(0)).toBe("0");
    expect(formatUsagePercent(Number.NaN)).toBe("0");
  });

  it("실제로 다 쓰기 전에는 100%로 올려 보이지 않는다", () => {
    expect(formatUsagePercent(99.92)).toBe("99.92");
    expect(formatUsagePercent(99.999)).toBe("99.99");
    expect(formatUsagePercent(100)).toBe("100");
    expect(formatCompactUsagePercent(99.6)).toBe("99");
    expect(formatCompactUsagePercent(100)).toBe("100");
    expect(formatCompactUsagePercent(42.5)).toBe("43");
  });
});
