import { Buffer } from "node:buffer";
import { deflateSync } from "node:zlib";
import { UsageSnapshot } from "../shared/types.js";
import { buildTraySegments } from "./trayIcon.js";

/**
 * 리눅스 트레이 아이콘을 렌더러 창 없이 메인 프로세스에서 직접 픽셀로 그린다.
 *
 * 다른 플랫폼은 숨겨진 오프스크린 창에 SVG를 그리고 paint 프레임을 받는다. 리눅스에서는 이
 * 경로가 GPU, Wayland/X11, 투명 배경 처리 조합에 따라 결과가 달라진다. 내용이 그려지기 전의
 * 흰 바탕 프레임이 그대로 넘어와 우분투 패널에 하얀 사각형만 보이는 경우가 있었다.
 * 아이콘에 필요한 것은 색 구획과 짧은 글자(숫자, Co/Cl/Ag/AI)뿐이라 직접 그리면 환경에 따라
 * 결과가 달라질 여지가 없다.
 */

export const LINUX_TRAY_ICON_SIZE = 64;

// 5x7 비트맵 글꼴. 트레이에 들어가는 글자만 담는다.
const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
const GLYPHS: Record<string, string[]> = {
  "0": [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  "3": ["####.", "....#", "....#", ".###.", "....#", "....#", "####."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
  g: [".....", ".....", ".####", "#...#", ".####", "....#", ".###."],
  I: [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
  l: [".##..", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
  o: [".....", ".....", ".###.", "#...#", "#...#", "#...#", ".###."]
};
const GLYPH_GAP = 1;
const UNKNOWN_GLYPH = [".....", ".....", ".....", "#####", ".....", ".....", "....."];

type Rgb = [number, number, number];

export type RasterImage = { width: number; height: number; rgba: Uint8Array };

function parseHexColor(hex: string): Rgb {
  const value = Number.parseInt(hex.replace("#", ""), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function glyphFor(char: string) {
  return GLYPHS[char] ?? UNKNOWN_GLYPH;
}

function textWidthInCells(text: string) {
  return text.length * GLYPH_WIDTH + Math.max(0, text.length - 1) * GLYPH_GAP;
}

// 둥근 모서리 사각형 안쪽 비율(0~1). 가장자리만 4x4 표본으로 부드럽게 만든다.
function roundedRectCoverage(x: number, y: number, size: number, radius: number) {
  const samples = 4;
  let inside = 0;
  for (let sy = 0; sy < samples; sy += 1) {
    for (let sx = 0; sx < samples; sx += 1) {
      const px = x + (sx + 0.5) / samples;
      const py = y + (sy + 0.5) / samples;
      const cx = Math.min(Math.max(px, radius), size - radius);
      const cy = Math.min(Math.max(py, radius), size - radius);
      const dx = px - cx;
      const dy = py - cy;
      if (dx * dx + dy * dy <= radius * radius) {
        inside += 1;
      }
    }
  }
  return inside / (samples * samples);
}

export function rasterizeUsageTrayIcon(snapshot: UsageSnapshot, size = LINUX_TRAY_ICON_SIZE): RasterImage {
  const segments = buildTraySegments(snapshot);
  const rgba = new Uint8Array(size * size * 4);
  const radius = Math.round(size * (14 / 64));
  const rowBounds = segments.map((_, index) => Math.round((index * size) / segments.length));
  rowBounds.push(size);

  // 구획 바탕. 모서리 바깥은 투명으로 남긴다.
  for (let y = 0; y < size; y += 1) {
    const row = Math.max(0, rowBounds.findIndex((top, index) => y >= top && y < rowBounds[index + 1]));
    const [r, g, b] = parseHexColor(segments[row].background);
    for (let x = 0; x < size; x += 1) {
      const coverage = roundedRectCoverage(x, y, size, radius);
      if (coverage <= 0) {
        continue;
      }
      const offset = (y * size + x) * 4;
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = Math.round(coverage * 255);
    }
  }

  // 글자. 정수 배율로 키워 흐려지지 않게 한다.
  segments.forEach((segment, index) => {
    const top = rowBounds[index];
    const rowHeight = rowBounds[index + 1] - top;
    const cellsWide = textWidthInCells(segment.text);
    const maxByHeight = Math.floor((rowHeight * 0.72) / GLYPH_HEIGHT);
    const maxByWidth = Math.floor((size - 6) / cellsWide);
    const scale = Math.max(1, Math.min(maxByHeight, maxByWidth));
    const textWidth = cellsWide * scale;
    const textHeight = GLYPH_HEIGHT * scale;
    const originX = Math.floor((size - textWidth) / 2);
    const originY = top + Math.floor((rowHeight - textHeight) / 2);
    const [r, g, b] = parseHexColor(segment.textColor);
    // 패널은 아이콘을 20~24px로 줄여 보여 주므로 획을 가로로 반 칸 굵게 한다.
    // 글자 사이 간격(1칸)보다 좁아 이웃 글자와 붙지 않는다.
    const strokeWidth = scale + Math.floor(scale / 2);

    [...segment.text].forEach((char, charIndex) => {
      const glyph = glyphFor(char);
      const glyphX = originX + charIndex * (GLYPH_WIDTH + GLYPH_GAP) * scale;
      for (let gy = 0; gy < GLYPH_HEIGHT; gy += 1) {
        for (let gx = 0; gx < GLYPH_WIDTH; gx += 1) {
          if (glyph[gy][gx] !== "#") {
            continue;
          }
          for (let dy = 0; dy < scale; dy += 1) {
            for (let dx = 0; dx < strokeWidth; dx += 1) {
              const x = glyphX + gx * scale + dx;
              const y = originY + gy * scale + dy;
              if (x < 0 || y < 0 || x >= size || y >= size) {
                continue;
              }
              const offset = (y * size + x) * 4;
              if (rgba[offset + 3] === 0) {
                continue;
              }
              rgba[offset] = r;
              rgba[offset + 1] = g;
              rgba[offset + 2] = b;
            }
          }
        }
      }
    });
  });

  return { width: size, height: size, rgba };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

// nativeImage에 원시 비트맵을 넘기면 플랫폼마다 채널 순서와 premultiply 여부가 달라진다.
// PNG는 어느 플랫폼에서나 같은 뜻으로 해석된다.
export function encodePng({ width, height, rgba }: RasterImage): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 채널당 8비트
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // 필터 없음
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

export function buildUsageTrayIconPng(snapshot: UsageSnapshot, size = LINUX_TRAY_ICON_SIZE): Buffer {
  return encodePng(rasterizeUsageTrayIcon(snapshot, size));
}
