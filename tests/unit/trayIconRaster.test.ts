import { Buffer } from "node:buffer";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildUsageTrayIconPng, LINUX_TRAY_ICON_SIZE, rasterizeUsageTrayIcon } from "../../src/main/trayIconRaster";
import { UsageSnapshot } from "../../src/shared/types";

const snapshot: UsageSnapshot = {
  settings: {
    refreshIntervalMs: 10_000,
    menuBarDisplayMode: "iconsWithPercent",
    providers: {
      codex: { visible: true },
      claude: { visible: true },
      antigravity: { visible: false }
    }
  },
  usage: [
    {
      provider: "codex",
      label: "Codex",
      used: 30,
      limit: 100,
      unit: "requests",
      percent: 30,
      status: "ok",
      updatedAt: new Date().toISOString()
    },
    {
      provider: "claude",
      label: "Claude",
      used: 100,
      limit: 100,
      unit: "requests",
      percent: 100,
      status: "critical",
      updatedAt: new Date().toISOString()
    }
  ]
};

function pixel(image: ReturnType<typeof rasterizeUsageTrayIcon>, x: number, y: number) {
  const offset = (y * image.width + x) * 4;
  return Array.from(image.rgba.slice(offset, offset + 4));
}

function countColor(image: ReturnType<typeof rasterizeUsageTrayIcon>, rgb: number[], rows: [number, number]) {
  let count = 0;
  for (let y = rows[0]; y < rows[1]; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const [r, g, b, a] = pixel(image, x, y);
      if (a === 255 && r === rgb[0] && g === rgb[1] && b === rgb[2]) {
        count += 1;
      }
    }
  }
  return count;
}

describe("rasterizeUsageTrayIcon", () => {
  it("구획을 상태 색으로 칠하고 모서리 바깥은 투명하게 남긴다", () => {
    const image = rasterizeUsageTrayIcon(snapshot);
    const half = LINUX_TRAY_ICON_SIZE / 2;

    expect(image.width).toBe(LINUX_TRAY_ICON_SIZE);
    expect(pixel(image, 0, 0)[3]).toBe(0);
    expect(pixel(image, LINUX_TRAY_ICON_SIZE - 1, LINUX_TRAY_ICON_SIZE - 1)[3]).toBe(0);
    // 왼쪽 가장자리 중간: Codex(정상, 파랑)와 Claude(위험, 빨강) 구획
    expect(pixel(image, 1, half / 2)).toEqual([0x25, 0x63, 0xeb, 255]);
    expect(pixel(image, 1, half + half / 2)).toEqual([0xdc, 0x26, 0x26, 255]);
  });

  it("하얀 사각형이 아니라 바탕 위에 글자가 그려진다", () => {
    const image = rasterizeUsageTrayIcon(snapshot);
    const half = LINUX_TRAY_ICON_SIZE / 2;
    const white = [255, 255, 255];

    const topWhite = countColor(image, white, [0, half]);
    const bottomWhite = countColor(image, white, [half, LINUX_TRAY_ICON_SIZE]);
    const topArea = half * LINUX_TRAY_ICON_SIZE;

    expect(topWhite).toBeGreaterThan(20);
    expect(topWhite).toBeLessThan(topArea / 3);
    // "100"은 "30"보다 획이 많다
    expect(bottomWhite).toBeGreaterThan(topWhite);
  });

  it("표시 모드가 바뀌면 다른 그림이 나온다", () => {
    const percent = rasterizeUsageTrayIcon(snapshot);
    const icons = rasterizeUsageTrayIcon({
      ...snapshot,
      settings: { ...snapshot.settings, menuBarDisplayMode: "icons" }
    });

    expect(Buffer.from(icons.rgba).equals(Buffer.from(percent.rgba))).toBe(false);
  });
});

describe("buildUsageTrayIconPng", () => {
  it("올바른 RGBA PNG로 인코딩하고 픽셀이 그대로 보존된다", () => {
    const png = buildUsageTrayIconPng(snapshot);

    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(LINUX_TRAY_ICON_SIZE);
    expect(png.readUInt32BE(20)).toBe(LINUX_TRAY_ICON_SIZE);
    expect(png[25]).toBe(6);

    const idatLength = png.readUInt32BE(33);
    expect(png.subarray(37, 41).toString("ascii")).toBe("IDAT");
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    const stride = LINUX_TRAY_ICON_SIZE * 4;
    const decoded = Buffer.alloc(stride * LINUX_TRAY_ICON_SIZE);
    for (let y = 0; y < LINUX_TRAY_ICON_SIZE; y += 1) {
      expect(raw[y * (stride + 1)]).toBe(0);
      raw.copy(decoded, y * stride, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    }

    expect(decoded.equals(Buffer.from(rasterizeUsageTrayIcon(snapshot).rgba))).toBe(true);
  });
});
