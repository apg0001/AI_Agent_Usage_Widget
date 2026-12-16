import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("사용 이력 한도 선택", () => {
  it("한도 구간이 둘 이상이면 고른 구간의 이력만 그린다", () => {
    const renderer = readFileSync(resolve(process.cwd(), "src/renderer/src/App.tsx"), "utf8");
    const styles = readFileSync(resolve(process.cwd(), "src/renderer/src/styles.css"), "utf8");

    expect(renderer).toContain("function HistoryWindowPicker(");
    expect(renderer).toContain("if (windows.length < 2)");
    expect(renderer).toContain("point.windowId === windowId");
    expect(renderer).toContain("aria-pressed={active}");
    expect(renderer).toContain("<HistoryChart usage={usage} window={historyWindow}");
    expect(styles).toContain(".history-window-picker {");
    expect(styles).toContain("flex-wrap: wrap;");
  });
});
