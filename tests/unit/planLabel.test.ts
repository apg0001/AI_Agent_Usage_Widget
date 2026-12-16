import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatPlanLabel } from "../../src/main/usageProviders";
import { AppSettings } from "../../src/shared/types";

const claudeOnlySettings: AppSettings = {
  refreshIntervalMs: 10_000,
  menuBarDisplayMode: "icons",
  providers: {
    codex: { visible: false },
    claude: { visible: true },
    antigravity: { visible: false }
  }
};

const antigravityOnlySettings: AppSettings = {
  ...claudeOnlySettings,
  providers: {
    codex: { visible: false },
    claude: { visible: false },
    antigravity: { visible: true }
  }
};

const codexOnlySettings: AppSettings = {
  ...claudeOnlySettings,
  providers: {
    codex: { visible: true },
    claude: { visible: false },
    antigravity: { visible: false }
  }
};

let fakeHome = "";
let previousLocalDetection: string | undefined;
let previousClaudeConfigDirectory: string | undefined;
let previousCodexHome: string | undefined;

const ANTIGRAVITY_SUMMARY = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-weekly",
          displayName: "Weekly Limit Remaining",
          window: "weekly",
          resetTime: "2026-08-15T08:00:00Z",
          remainingFraction: 0.2492
        }
      ]
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.9 },
        { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.6 }
      ]
    }
  ]
};

function jsonResponse(body: unknown) {
  return Promise.resolve(
    new globalThis.Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
  );
}


async function loadUsageProviders(antigravityAccessToken: string | null = null, antigravityExpiresAtMs?: number) {
  vi.resetModules();
  vi.doMock("node:os", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:os")>();
    return { ...original, homedir: () => fakeHome };
  });
  vi.doMock("../../src/main/platform/index", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../src/main/platform/index")>();
    return {
      ...original,
      platformAdapter: {
        ...original.platformAdapter,
        readClaudeKeychainCredential: () => null,
        readAntigravityCredential: () =>
          antigravityAccessToken ? { accessToken: antigravityAccessToken, expiresAtMs: antigravityExpiresAtMs } : null
      }
    };
  });
  return import("../../src/main/usageProviders");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-09T09:00:00.000Z"));
  fakeHome = mkdtempSync(path.join(tmpdir(), "gigacharge-plan-"));
  previousLocalDetection = process.env.AI_USAGE_WIDGET_DISABLE_LOCAL_DETECTION;
  previousClaudeConfigDirectory = process.env.CLAUDE_CONFIG_DIR;
  previousCodexHome = process.env.CODEX_HOME;
  process.env.AI_USAGE_WIDGET_DISABLE_LOCAL_DETECTION = "0";
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("node:os");
  vi.doUnmock("../../src/main/platform/index");
  if (previousLocalDetection === undefined) {
    delete process.env.AI_USAGE_WIDGET_DISABLE_LOCAL_DETECTION;
  } else {
    process.env.AI_USAGE_WIDGET_DISABLE_LOCAL_DETECTION = previousLocalDetection;
  }
  if (previousClaudeConfigDirectory === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDirectory;
  }
  if (previousCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = previousCodexHome;
  }
  rmSync(fakeHome, { recursive: true, force: true });
});

describe("플랜 이름 정규화", () => {
  it("제공자 슬러그를 짧은 배지 문구로 바꾼다", () => {
    expect(formatPlanLabel("plus")).toBe("Plus");
    expect(formatPlanLabel("max_5x")).toBe("Max 5X");
    expect(formatPlanLabel("chatgpt_pro")).toBe("Pro");
    expect(formatPlanLabel("Team Plan")).toBe("Team");
  });

  it("알아볼 수 없는 값은 배지로 만들지 않는다", () => {
    expect(formatPlanLabel(undefined)).toBeUndefined();
    expect(formatPlanLabel("   ")).toBeUndefined();
    expect(formatPlanLabel("a b c d")).toBeUndefined();
    expect(formatPlanLabel("supercalifragilistic_subscription_name")).toBeUndefined();
  });
});

describe("제공자 플랜 표시", () => {
  it("Claude 로컬 자격 증명의 구독 종류를 플랜으로 노출한다", async () => {
    const claudeDirectory = path.join(fakeHome, ".claude");
    mkdirSync(claudeDirectory, { recursive: true });
    writeFileSync(
      path.join(claudeDirectory, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "token-a",
          refreshToken: "refresh-a",
          subscriptionType: "max"
        }
      }),
      "utf8"
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new globalThis.Response(
          JSON.stringify({
            five_hour: { utilization: 20, resets_at: "2026-08-09T12:00:00.000Z" },
            seven_day: { utilization: 10, resets_at: "2026-08-16T03:00:00.000Z" }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    const { fetchUsageSnapshot } = await loadUsageProviders();

    const [claude] = await fetchUsageSnapshot(claudeOnlySettings);
    expect(claude.planLabel).toBe("Max");
  });

  it("Codex 로컬 세션의 plan_type을 플랜으로 노출한다", async () => {
    const sessionDirectory = path.join(fakeHome, ".codex", "sessions");
    mkdirSync(sessionDirectory, { recursive: true });
    writeFileSync(
      path.join(sessionDirectory, "session.jsonl"),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        payload: {
          rate_limits: {
            primary: { used_percent: 34, resets_in_seconds: 3_600, window_minutes: 300 },
            plan_type: "plus"
          }
        }
      })}\n`,
      "utf8"
    );
    vi.stubGlobal("fetch", vi.fn());
    const { fetchUsageSnapshot } = await loadUsageProviders();

    const [codex] = await fetchUsageSnapshot(codexOnlySettings);
    expect(codex.planLabel).toBe("Plus");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("Antigravity는 키링 토큰으로 모델 그룹별 할당량과 플랜을 읽는다", async () => {
    mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    const cacheDirectory = path.join(fakeHome, "userData");
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith(":loadCodeAssist")) {
        return jsonResponse({
          cloudaicompanionProject: "test-project",
          currentTier: { id: "free-tier" },
          paidTier: { id: "g1-plus-tier" }
        });
      }
      if (url.endsWith(":retrieveUserQuotaSummary")) {
        return jsonResponse(ANTIGRAVITY_SUMMARY);
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { fetchUsageSnapshot } = await loadUsageProviders("ya29.antigravity-token");
    const { configurePlanCache, readCachedPlanLabel } = await import("../../src/main/planCacheStore");
    configurePlanCache(cacheDirectory);

    const [antigravity] = await fetchUsageSnapshot(antigravityOnlySettings);

    expect(antigravity.connectionStatus).toBe("connected");
    expect(antigravity.source).toBe("api");
    expect(antigravity.planLabel).toBe("Plus");
    expect(readCachedPlanLabel("antigravity")).toBe("Plus");
    // 대표 수치는 가장 많이 쓴 구간(Gemini 주간). 남은 비율의 소수점을 버리지 않는다.
    expect(antigravity.percent).toBe(75.08);
    expect(antigravity.status).toBe("warning");
    expect(antigravity.resetsAt).toBe("2026-08-15T08:00:00Z");
    // 그룹마다 대표 구간 하나가 먼저 오고, 같은 그룹의 나머지 구간이 뒤에 붙는다
    expect(antigravity.windows?.map((window) => [window.label, window.percent])).toEqual([
      ["Gemini 주간", 75.08],
      ["Claude·GPT 5시간", 40],
      ["Claude·GPT 주간", 10]
    ]);
    const [, quotaRequest] = fetchMock.mock.calls[1];
    expect(quotaRequest.headers.Authorization).toBe("Bearer ya29.antigravity-token");
    expect(JSON.parse(quotaRequest.body)).toEqual({ project: "test-project" });
    configurePlanCache(null);
  });

  it("요약 API가 없으면 모델별 할당량을 그룹으로 묶고 탭 자동완성 모델은 뺀다", async () => {
    mkdirSync(path.join(fakeHome, ".gemini", "antigravity"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => {
      if (url.endsWith(":loadCodeAssist")) {
        return jsonResponse({ cloudaicompanionProject: { id: "test-project" } });
      }
      if (url.endsWith(":retrieveUserQuotaSummary")) {
        return Promise.resolve(new globalThis.Response("{}", { status: 404 }));
      }
      return jsonResponse({
        buckets: [
          { modelId: "gemini-3-flash", remainingFraction: 0.5, resetTime: "2026-08-15T08:00:00Z" },
          { modelId: "gemini-3-pro", remainingFraction: 0.2, resetTime: "2026-08-15T08:00:00Z" },
          { modelId: "claude-sonnet-4", remainingFraction: 1 },
          { modelId: "tab_flash_lite_preview", remainingFraction: 0 }
        ]
      });
    }));
    const { fetchUsageSnapshot } = await loadUsageProviders("ya29.antigravity-token");

    const [antigravity] = await fetchUsageSnapshot(antigravityOnlySettings);

    expect(antigravity.windows?.map((window) => [window.id, window.percent])).toEqual([
      ["gemini", 80],
      ["3p", 0]
    ]);
    expect(antigravity.percent).toBe(80);
  });

  it("Antigravity 토큰이 만료됐으면 API를 호출하지 않고 갱신 안내를 보여 준다", async () => {
    mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { fetchUsageSnapshot } = await loadUsageProviders("ya29.expired", Date.now() - 60_000);

    const [antigravity] = await fetchUsageSnapshot(antigravityOnlySettings);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(antigravity.connectionStatus).toBe("connected");
    expect(antigravity.message).toContain("토큰이 만료");
  });

  it("Antigravity가 401을 돌려주면 로그인 만료로 표시한다", async () => {
    mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new globalThis.Response("{}", { status: 401 })));
    const { fetchUsageSnapshot } = await loadUsageProviders("ya29.revoked");

    const [antigravity] = await fetchUsageSnapshot(antigravityOnlySettings);

    expect(antigravity.status).toBe("signed-out");
    expect(antigravity.connectionStatus).toBe("signed-out");
  });

  it("Antigravity 설정이 없으면 키링을 건드리지 않는다", async () => {
    const keyringReader = vi.fn().mockReturnValue({ accessToken: "ya29.should-not-be-used" });
    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => {
      const original = await importOriginal<typeof import("node:os")>();
      return { ...original, homedir: () => fakeHome };
    });
    vi.doMock("../../src/main/platform/index", async (importOriginal) => {
      const original = await importOriginal<typeof import("../../src/main/platform/index")>();
      return {
        ...original,
        platformAdapter: {
          ...original.platformAdapter,
          readClaudeKeychainCredential: () => null,
          readAntigravityCredential: keyringReader
        }
      };
    });
    vi.stubGlobal("fetch", vi.fn());
    const { fetchUsageSnapshot } = await import("../../src/main/usageProviders");

    await fetchUsageSnapshot(antigravityOnlySettings);

    expect(keyringReader).not.toHaveBeenCalled();
  });

  it("로그아웃 상태에서는 플랜을 표시하지 않는다", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { fetchUsageSnapshot } = await loadUsageProviders();

    const [claude] = await fetchUsageSnapshot(claudeOnlySettings);
    expect(claude.connectionStatus).toBe("signed-out");
    expect(claude.planLabel).toBeUndefined();
  });
});
