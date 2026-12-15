import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchUsageSnapshot } from "../../src/main/usageProviders";
import { AppSettings } from "../../src/shared/types";

function tokenLogin(settings: AppSettings, provider: keyof AppSettings["providers"], accessToken: string): AppSettings {
  return {
    ...settings,
    providers: {
      ...settings.providers,
      [provider]: {
        ...settings.providers[provider],
        auth: {
          type: "token",
          accessToken,
          accountLabel: "토큰"
        }
      }
    }
  };
}

function logout(settings: AppSettings, provider: keyof AppSettings["providers"]): AppSettings {
  const nextProvider = { ...settings.providers[provider] };
  delete nextProvider.auth;

  return {
    ...settings,
    providers: {
      ...settings.providers,
      [provider]: nextProvider
    }
  };
}

function setVisible(settings: AppSettings, provider: keyof AppSettings["providers"], visible: boolean): AppSettings {
  return {
    ...settings,
    providers: {
      ...settings.providers,
      [provider]: {
        ...settings.providers[provider],
        visible
      }
    }
  };
}

// Antigravity 할당량 조회는 Code Assist API를 호출하므로 테스트에서 실제 네트워크로 나가지 않게 막는다.
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new globalThis.Response("{}", { status: 401 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("제공자 설정 흐름", () => {
  it("로그인, 표시 모델 선택, 로그아웃 흐름을 검증한다", async () => {
    let settings: AppSettings = {
      refreshIntervalMs: 10_000,
      menuBarDisplayMode: "icons",
      providers: {
        codex: { visible: true },
        claude: { visible: true },
        antigravity: { visible: true }
      }
    };

    settings = tokenLogin(settings, "codex", "codex-token");
    settings = setVisible(settings, "claude", false);

    let usage = await fetchUsageSnapshot(settings);
    expect(usage.map((item) => item.provider)).toEqual(["codex", "antigravity"]);
    expect(usage.find((item) => item.provider === "codex")?.status).not.toBe("signed-out");

    settings = logout(settings, "codex");
    usage = await fetchUsageSnapshot(settings);

    expect(usage.find((item) => item.provider === "codex")?.status).toBe("signed-out");
    expect(usage.find((item) => item.provider === "antigravity")?.status).toBe("signed-out");
  });

  it("auth가 없으면 로그인 상태로 보지 않는다", async () => {
    const settings: AppSettings = {
      refreshIntervalMs: 10_000,
      menuBarDisplayMode: "icons",
      providers: {
        codex: { visible: true },
        claude: { visible: true },
        antigravity: { visible: true }
      }
    };

    const usage = await fetchUsageSnapshot({
      ...settings,
      providers: {
        ...settings.providers,
        codex: {
          visible: true
        }
      }
    });

    expect(usage.find((item) => item.provider === "codex")?.status).toBe("signed-out");
  });
});
