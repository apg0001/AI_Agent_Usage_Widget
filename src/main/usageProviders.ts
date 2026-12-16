import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { platformAdapter } from "./platform/index.js";
import { readCachedPlanLabel, writeCachedPlanLabel } from "./planCacheStore.js";
import { ClaudeCredentialUpdate } from "./platform/types.js";
import { getTranslations, Language } from "../shared/i18n.js";
import { AppSettings, ProviderAuth, ProviderId, ProviderUsage, PROVIDERS, UsageLimitWindow } from "../shared/types.js";

type ProviderAdapter = {
  id: ProviderId;
  label: string;
  fetchUsage: (auth: ProviderAuth | undefined, language: Language) => Promise<Omit<ProviderUsage, "provider" | "label" | "updatedAt">>;
};

type UsageWindowInput = {
  id: string;
  label: string;
  percent: number;
  resetsAt?: string;
  message?: string;
  available?: boolean;
  quality?: UsageLimitWindow["quality"];
  dataUpdatedAt?: string;
  windowDurationMinutes?: number;
};

type UsageResult = Omit<ProviderUsage, "provider" | "label" | "updatedAt">;

const lastSuccessfulUsage = new Map<ProviderId, UsageResult>();
const CODEX_MIN_REFRESH_MS = 60_000;
const CODEX_REQUEST_TIMEOUT_MS = 15_000;
const CODEX_LOCAL_SCAN_INTERVAL_MS = 60_000;
const CODEX_LOCAL_FRESHNESS_MS = 2 * 60_000;
const CODEX_SESSION_TAIL_BYTES = 512 * 1_024;
const CODEX_MAIN_LIMIT_ID = "codex";
const CLAUDE_MIN_REFRESH_MS = 60_000;
const CLAUDE_MAX_BACKOFF_MS = 15 * 60_000;
const CLAUDE_REQUEST_TIMEOUT_MS = 15_000;
const ANTIGRAVITY_MIN_REFRESH_MS = 60_000;
const ANTIGRAVITY_MAX_BACKOFF_MS = 15 * 60_000;
const ANTIGRAVITY_REQUEST_TIMEOUT_MS = 15_000;
const ANTIGRAVITY_PLAN_REFRESH_MS = 6 * 60 * 60_000;
const ANTIGRAVITY_TOKEN_SKEW_MS = 60_000;
const ANTIGRAVITY_USER_AGENT = "antigravity/1.2.7";
const CODE_ASSIST_LOAD_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const CODE_ASSIST_QUOTA_SUMMARY_URL = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
const CODE_ASSIST_QUOTA_URL = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";

class CodexUsageApiError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
    language: Language = "ko"
  ) {
    super(getTranslations(language).usage.codexApiError(status));
    this.name = "CodexUsageApiError";
  }
}

class ClaudeUsageApiError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
    language: Language = "ko"
  ) {
    super(getTranslations(language).usage.claudeApiError(status));
    this.name = "ClaudeUsageApiError";
  }
}

type ClaudeRequestState = {
  accessToken: string | null;
  resetTrackingId: string | null;
  hasRefreshCredential: boolean;
  nextAttemptAt: number;
  failureCount: number;
  lastError: Error | null;
  inFlight: Promise<UsageResult> | null;
};

type ClaudeSession = {
  accessToken: string;
  resetTrackingId: string;
  hasRefreshCredential: boolean;
  refreshToken?: string;
  planLabel?: string;
};

type ClaudeTokenRefreshOutcome =
  | { status: "ok"; accessToken: string; refreshToken: string; expiresAt?: number }
  | { status: "invalid" }
  | { status: "error" };

const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_REFRESH_FALLBACK_TTL_MS = 55 * 60_000;

let claudeRefreshedCredential: {
  resetTrackingId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
} | null = null;
let claudeInvalidRefreshToken: string | null = null;

function createClaudeRequestState(
  accessToken: string | null,
  resetTrackingId: string | null,
  hasRefreshCredential = false
): ClaudeRequestState {
  return {
    accessToken,
    resetTrackingId,
    hasRefreshCredential,
    nextAttemptAt: 0,
    failureCount: 0,
    lastError: null,
    inFlight: null
  };
}

let claudeRequestState = createClaudeRequestState(null, null);
let codexNextAttemptAt = 0;
let codexLastError: Error | null = null;
let codexInFlight: Promise<UsageResult | null> | null = null;
let codexSessionFingerprint: string | null = null;
let codexLocalCache: { nextScanAt: number; usage: UsageResult | null } = { nextScanAt: 0, usage: null };

function configuredDirectory(environmentVariable: string, fallback: string) {
  const configured = process.env[environmentVariable]?.trim();
  return configured ? path.resolve(configured) : fallback;
}

function codexConfigDirectory() {
  return configuredDirectory("CODEX_HOME", path.join(homedir(), ".codex"));
}

function claudeConfigDirectory() {
  return configuredDirectory("CLAUDE_CONFIG_DIR", path.join(homedir(), ".claude"));
}

export function formatRemaining(resetsAt?: string, language: Language = "ko") {
  if (!resetsAt) {
    return undefined;
  }

  const diffMs = new Date(resetsAt).getTime() - Date.now();
  if (Number.isNaN(diffMs)) {
    return undefined;
  }
  const t = getTranslations(language);
  if (diffMs <= 0) {
    return t.usage.resettingNow;
  }

  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return t.usage.daysHoursMinutes(days, hours, minutes);
  }
  return hours > 0 ? t.usage.hoursMinutes(hours, minutes) : t.usage.minutesOnly(minutes);
}

function withReset<T extends Omit<ProviderUsage, "provider" | "label" | "updatedAt">>(usage: T, language: Language): T {
  return {
    ...usage,
    resetRemaining: usage.resetRemaining ?? formatRemaining(usage.resetsAt, language),
    windows: usage.windows?.map((window) => ({
      ...window,
      resetRemaining: window.resetRemaining ?? formatRemaining(window.resetsAt, language)
    }))
  };
}

function isLocalProviderDetectionEnabled() {
  return process.env.AI_USAGE_WIDGET_DISABLE_LOCAL_DETECTION !== "1";
}

function getStatus(percent: number): ProviderUsage["status"] {
  return percent >= 90 ? "critical" : percent >= 75 ? "warning" : "ok";
}

/**
 * Plan identifiers arrive as provider-specific slugs ("plus", "max_5x",
 * "chatgpt_pro"). Normalize them into a short badge label, and give up rather
 * than render something unrecognizable when a provider sends an unexpected value.
 */
const PLAN_WORD_LABELS: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
  ultra: "Ultra",
  advanced: "Advanced",
  standard: "Standard"
};

export function formatPlanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }

  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^(chatgpt|openai|claude|anthropic|gemini|google|antigravity|g1)[\s_-]+/, "")
    .replace(/[\s_-]+(plan|tier|subscription|quota)$/, "");
  const words = normalized.split(/[\s_-]+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) {
    return undefined;
  }

  const label = words
    .map((word) => PLAN_WORD_LABELS[word] ?? (/\d/.test(word) ? word.toUpperCase() : `${word[0].toUpperCase()}${word.slice(1)}`))
    .join(" ");
  return label.length <= 24 ? label : undefined;
}

// 소수점 둘째 자리까지 남긴다. 정수로 반올림하면 소진 예상이 1% 계단에 막힌다(shared/percent.ts).
function clampPercent(value: number) {
  return Math.min(100, Math.max(0, Math.round(value * 100) / 100));
}

function unixSecondsToIso(value?: number) {
  return typeof value === "number" ? new Date(value * 1000).toISOString() : undefined;
}

export function windowLabel(windowSeconds?: number, fallback?: string, language: Language = "ko") {
  const t = getTranslations(language);
  const resolvedFallback = fallback ?? t.usage.limitFallback;
  if (!windowSeconds) {
    return resolvedFallback;
  }

  if (windowSeconds >= 6 * 24 * 60 * 60) {
    return t.usage.weeklyLimit;
  }
  if (windowSeconds >= 24 * 60 * 60) {
    return t.usage.dayLimit(Math.round(windowSeconds / 86_400));
  }
  if (windowSeconds >= 60 * 60) {
    return t.usage.hourLimit(Math.round(windowSeconds / 3_600));
  }
  return t.usage.minuteLimit(Math.round(windowSeconds / 60));
}

function createWindow(input: UsageWindowInput, language: Language): UsageLimitWindow {
  return {
    ...input,
    percent: clampPercent(input.percent),
    available: input.available ?? true,
    quality: input.quality ?? "exact",
    resetRemaining: formatRemaining(input.resetsAt, language)
  };
}

function createMissingWindow(id: "primary" | "weekly", label: string, language: Language): UsageLimitWindow {
  return {
    id,
    label,
    percent: 0,
    available: false,
    quality: "unavailable",
    message: getTranslations(language).usage.notProvided
  };
}

function isPrimaryWeeklyDuration(window?: UsageLimitWindow) {
  return typeof window?.windowDurationMinutes === "number" && window.windowDurationMinutes >= 6 * 24 * 60;
}

function ensureLimitWindows(windows: UsageLimitWindow[], language: Language): UsageLimitWindow[] {
  const t = getTranslations(language);
  const primary = windows.find((window) => window.id === "primary");
  const weekly = windows.find((window) => window.id === "weekly");
  if (!primary && !weekly) {
    return [createMissingWindow("primary", t.usage.limitFallback, language), createMissingWindow("weekly", t.usage.weeklyLimit, language)];
  }
  if (isPrimaryWeeklyDuration(primary) && !weekly) {
    return [primary as UsageLimitWindow];
  }
  return [primary ?? createMissingWindow("primary", t.usage.limitFallback, language), weekly ?? createMissingWindow("weekly", t.usage.weeklyLimit, language)];
}

function shouldCacheUsage(usage: UsageResult) {
  return usage.status !== "signed-out" && usage.status !== "error";
}

function rememberUsage(provider: ProviderId, usage: UsageResult) {
  if (shouldCacheUsage(usage)) {
    lastSuccessfulUsage.set(provider, usage);
  }
  return usage;
}

function readLastSuccessfulUsage(provider: ProviderId) {
  const usage = lastSuccessfulUsage.get(provider);
  if (!usage) {
    return null;
  }
  if (usage.resetsAt && new Date(usage.resetsAt).getTime() <= Date.now()) {
    lastSuccessfulUsage.delete(provider);
    return null;
  }
  return usage;
}

function isUsageWindow(window: UsageLimitWindow | null): window is UsageLimitWindow {
  return Boolean(window);
}

function seededUsage(provider: ProviderId, credential: string | undefined, language: Language) {
  const t = getTranslations(language);
  if (!credential) {
    return {
      used: 0,
      limit: 0,
      unit: "requests" as const,
      percent: 0,
      status: "signed-out" as const,
      message: provider === "claude"
        ? t.usage.claudeLoginHint
        : provider === "antigravity"
          ? t.usage.antigravityLoginHint
          : t.usage.signInRequired
    };
  }

  const seed = Array.from(`${provider}:${credential}:${new Date().getMinutes()}`).reduce(
    (sum, char) => sum + char.charCodeAt(0),
    0
  );
  const limit = provider === "antigravity" ? 1_500 : provider === "claude" ? 1_000 : 500;
  const used = Math.min(limit, Math.round(limit * (0.25 + (seed % 70) / 100)));
  const percent = Math.round((used / limit) * 100);

  return {
    used,
    limit,
    unit: "requests" as const,
    percent,
    status: getStatus(percent),
    source: "token" as const,
    connectionStatus: "connected" as const,
    dataUpdatedAt: new Date().toISOString(),
    windows: [
      createWindow({
        id: "primary",
        label: t.usage.hourLimit(5),
        percent,
        resetsAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
        quality: "estimated",
        windowDurationMinutes: 5 * 60
      }, language),
      createWindow({
        id: "weekly",
        label: t.usage.weeklyLimit,
        percent: Math.max(0, percent - 20),
        resetsAt: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString(),
        quality: "estimated",
        windowDurationMinutes: 7 * 24 * 60,
        message: t.usage.tokenEstimate
      }, language)
    ]
  };
}

function listFilesRecursive(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }

  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return listFilesRecursive(entryPath);
    }
    return entry.isFile() ? [entryPath] : [];
  });
}

function readFileTail(file: string, maxBytes = CODEX_SESSION_TAIL_BYTES) {
  const size = statSync(file).size;
  const length = Math.min(size, maxBytes);
  const offset = Math.max(0, size - length);
  const buffer = Buffer.alloc(length);
  const descriptor = openSync(file, "r");
  try {
    readSync(descriptor, buffer, 0, length, offset);
  } finally {
    closeSync(descriptor);
  }

  const text = buffer.toString("utf8");
  if (offset === 0) {
    return text;
  }
  const firstLineBreak = text.indexOf("\n");
  return firstLineBreak >= 0 ? text.slice(firstLineBreak + 1) : "";
}

// 최신 Codex CLI는 gpt-reserve 같은 보조 한도 레코드까지 limit_id를 달아 같은 세션 파일에 남긴다.
// 위젯이 보여야 하는 값은 기본 codex 한도뿐이므로 그 외 limit_id는 건너뛴다.
// limit_id가 없던 예전 기록은 항상 기본 한도였으므로 그대로 받는다.
function isCodexMainRateLimit(rateLimit?: { limit_id?: string | null }) {
  if (!rateLimit) {
    return false;
  }
  return rateLimit.limit_id == null || rateLimit.limit_id === CODEX_MAIN_LIMIT_ID;
}

function readLatestCodexUsage(language: Language) {
  const now = Date.now();
  if (now < codexLocalCache.nextScanAt) {
    return codexLocalCache.usage;
  }
  codexLocalCache = { nextScanAt: now + CODEX_LOCAL_SCAN_INTERVAL_MS, usage: null };
  const sessionDir = path.join(codexConfigDirectory(), "sessions");
  const files = listFilesRecursive(sessionDir)
    .filter((file) => file.endsWith(".jsonl"))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(0, 10);

  for (const file of files) {
    let lines: string[];
    try {
      lines = readFileTail(file).trim().split("\n").reverse();
    } catch {
      continue;
    }
    for (const line of lines) {
      try {
        const record = JSON.parse(line) as {
          timestamp?: string;
          payload?: {
            rate_limits?: {
              primary?: {
                used_percent?: number;
                resets_at?: number;
                resets_in_seconds?: number;
                window_minutes?: number;
              };
              secondary?: {
                used_percent?: number;
                resets_at?: number;
                resets_in_seconds?: number;
                window_minutes?: number;
              };
              plan_type?: string;
              limit_id?: string | null;
            };
          };
        };
        const rateLimit = record.payload?.rate_limits;
        if (!isCodexMainRateLimit(rateLimit)) {
          continue;
        }
        const primary = rateLimit?.primary;
        const secondary = rateLimit?.secondary;
        const mainWindow = primary ?? secondary;
        if (!mainWindow || typeof mainWindow.used_percent !== "number") {
          continue;
        }

        const resetsAt =
          typeof mainWindow.resets_at === "number"
            ? new Date(mainWindow.resets_at * 1000).toISOString()
            : typeof mainWindow.resets_in_seconds === "number"
              ? new Date(Date.now() + mainWindow.resets_in_seconds * 1000).toISOString()
              : undefined;
        if (resetsAt && Date.parse(resetsAt) <= Date.now()) {
          continue;
        }
        const percent = clampPercent(mainWindow.used_percent);
        const dataUpdatedAt = record.timestamp && !Number.isNaN(Date.parse(record.timestamp))
          ? new Date(record.timestamp).toISOString()
          : new Date(statSync(file).mtimeMs).toISOString();
        if (now - Date.parse(dataUpdatedAt) > CODEX_LOCAL_FRESHNESS_MS) {
          continue;
        }
        const windows = [
          primary && typeof primary.used_percent === "number"
            ? createWindow({
                id: "primary",
                label: windowLabel(
                  typeof primary.window_minutes === "number" ? primary.window_minutes * 60 : undefined,
                  undefined,
                  language
                ),
                percent: primary.used_percent,
                dataUpdatedAt,
                windowDurationMinutes: primary.window_minutes,
                resetsAt:
                  unixSecondsToIso(primary.resets_at) ??
                  (typeof primary.resets_in_seconds === "number"
                    ? new Date(Date.now() + primary.resets_in_seconds * 1000).toISOString()
                    : undefined)
              }, language)
            : null,
          secondary && typeof secondary.used_percent === "number"
            ? createWindow({
                id: "weekly",
                label: windowLabel(
                  typeof secondary.window_minutes === "number" ? secondary.window_minutes * 60 : undefined,
                  getTranslations(language).usage.weeklyLimit,
                  language
                ),
                percent: secondary.used_percent,
                dataUpdatedAt,
                windowDurationMinutes: secondary.window_minutes,
                resetsAt:
                  unixSecondsToIso(secondary.resets_at) ??
                  (typeof secondary.resets_in_seconds === "number"
                    ? new Date(Date.now() + secondary.resets_in_seconds * 1000).toISOString()
                    : undefined)
              }, language)
            : null
        ].filter(isUsageWindow);
        const usage = withReset({
          used: percent,
          limit: 100,
          unit: "credits" as const,
          percent,
          status: getStatus(percent),
          resetsAt,
          source: "local" as const,
          connectionStatus: "connected" as const,
          dataUpdatedAt,
          windows: ensureLimitWindows(windows, language),
          planLabel: formatPlanLabel(rateLimit?.plan_type)
        }, language);
        codexLocalCache.usage = usage;
        return usage;
      } catch {
        continue;
      }
    }
  }

  return codexLocalCache.usage;
}

function readCodexAccessToken() {
  const authPath = path.join(codexConfigDirectory(), "auth.json");
  if (!existsSync(authPath)) {
    return null;
  }

  try {
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens?: { access_token?: string } };
    return auth.tokens?.access_token ?? null;
  } catch {
    return null;
  }
}

function decodeJwtEmail(token?: string): string | undefined {
  if (!token) {
    return undefined;
  }
  const payload = token.split(".")[1];
  if (!payload) {
    return undefined;
  }
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(normalized, "base64").toString("utf8");
    const claims = JSON.parse(json) as { email?: string };
    return typeof claims.email === "string" ? claims.email : undefined;
  } catch {
    return undefined;
  }
}

function readCodexAccountEmail(): string | undefined {
  const authPath = path.join(codexConfigDirectory(), "auth.json");
  if (!existsSync(authPath)) {
    return undefined;
  }

  try {
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens?: { id_token?: string } };
    return decodeJwtEmail(auth.tokens?.id_token);
  } catch {
    return undefined;
  }
}

function readClaudeAccountEmail(): string | undefined {
  const configPath = path.join(homedir(), ".claude.json");
  if (!existsSync(configPath)) {
    return undefined;
  }

  try {
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      oauthAccount?: { emailAddress?: string };
    };
    return config.oauthAccount?.emailAddress;
  } catch {
    return undefined;
  }
}

function readAntigravityGoogleAccountEmail(): string | undefined {
  const accountsPath = path.join(homedir(), ".gemini", "google_accounts.json");
  if (!existsSync(accountsPath)) {
    return undefined;
  }

  try {
    const accounts = JSON.parse(readFileSync(accountsPath, "utf8")) as { active?: unknown };
    return typeof accounts.active === "string" && accounts.active.includes("@") ? accounts.active.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readAntigravityAccountEmail(): string | undefined {
  if (!isAntigravityConfigured()) {
    return readAntigravityGoogleAccountEmail();
  }
  const credential = platformAdapter.readAntigravityCredential();
  return credential?.accountEmail ?? readAntigravityGoogleAccountEmail();
}

function readAccountEmail(provider: ProviderId): string | undefined {
  if (!isLocalProviderDetectionEnabled()) {
    return undefined;
  }
  if (provider === "codex") {
    return readCodexAccountEmail();
  }
  if (provider === "claude") {
    return readClaudeAccountEmail();
  }
  if (provider === "antigravity") {
    return readAntigravityAccountEmail();
  }
  return undefined;
}

async function fetchCodexUsage(savedAccessToken: string | undefined, language: Language) {
  const accessToken = savedAccessToken ?? readCodexAccessToken();
  if (!accessToken) {
    return null;
  }

  const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    signal: globalThis.AbortSignal.timeout(CODEX_REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new CodexUsageApiError(response.status, parseRetryAfterMs(response.headers.get("retry-after")), language);
  }

  const data = (await response.json()) as {
    plan_type?: string;
    rate_limit?: {
      primary_window?: { used_percent?: number; reset_at?: number; limit_window_seconds?: number };
      secondary_window?: { used_percent?: number; reset_at?: number; limit_window_seconds?: number };
    };
  };
  const primary = data.rate_limit?.primary_window;
  const weekly = data.rate_limit?.secondary_window;
  const mainWindow = primary ?? weekly;
  if (!mainWindow || typeof mainWindow.used_percent !== "number") {
    return null;
  }

  const percent = clampPercent(mainWindow.used_percent);
  const resetsAt = unixSecondsToIso(mainWindow.reset_at);
  const dataUpdatedAt = new Date().toISOString();
  const t = getTranslations(language);
  const windows = ensureLimitWindows([
    primary && typeof primary.used_percent === "number"
      ? createWindow({
          id: "primary",
          label: windowLabel(primary.limit_window_seconds, t.usage.limitFallback, language),
          percent: primary.used_percent,
          dataUpdatedAt,
          windowDurationMinutes: typeof primary.limit_window_seconds === "number"
            ? primary.limit_window_seconds / 60
            : undefined,
          resetsAt: unixSecondsToIso(primary.reset_at)
        }, language)
      : null,
    weekly && typeof weekly.used_percent === "number"
      ? createWindow({
          id: "weekly",
          label: windowLabel(weekly.limit_window_seconds, t.usage.weeklyLimit, language),
          percent: weekly.used_percent,
          dataUpdatedAt,
          windowDurationMinutes: typeof weekly.limit_window_seconds === "number"
            ? weekly.limit_window_seconds / 60
            : undefined,
          resetsAt: unixSecondsToIso(weekly.reset_at)
        }, language)
      : null
  ].filter(isUsageWindow), language);

  return withReset({
    used: percent,
    limit: 100,
    unit: "credits" as const,
    percent,
    status: getStatus(percent),
    resetsAt,
    source: "api" as const,
    connectionStatus: "connected" as const,
    dataUpdatedAt,
    windows,
    planLabel: formatPlanLabel(data.plan_type)
  }, language);
}

function codexFailureUsage(error: Error, hasSession: boolean, language: Language): UsageResult | null {
  if (!hasSession) {
    return null;
  }
  const t = getTranslations(language);

  const authExpired = error instanceof CodexUsageApiError && (error.status === 401 || error.status === 403);
  if (authExpired) {
    lastSuccessfulUsage.delete("codex");
    return {
      used: 0,
      limit: 0,
      unit: "credits",
      percent: 0,
      status: "signed-out",
      source: "api",
      connectionStatus: "signed-out",
      message: t.usage.codexSessionExpired
    };
  }

  const retryAt = new Date(codexNextAttemptAt).toISOString();
  const cached = readLastSuccessfulUsage("codex");
  const message = t.usage.codexRetryMessage(formatRemaining(retryAt, language) ?? t.usage.shortly);
  return cached
    ? {
        ...cached,
        stale: true,
        connectionStatus: "connected",
        freshness: {
          observedAt: cached.dataUpdatedAt,
          receivedAt: new Date().toISOString(),
          retryAt,
          staleReason: error.message
        },
        message
      }
    : {
        used: 0,
        limit: 0,
        unit: "credits",
        percent: 0,
        status: "error",
        source: "api",
        connectionStatus: "connected",
        stale: true,
        freshness: {
          receivedAt: new Date().toISOString(),
          retryAt,
          staleReason: error.message
        },
        message
      };
}

async function fetchThrottledCodexUsage(savedAccessToken: string | undefined, language: Language): Promise<UsageResult | null> {
  const accessToken = savedAccessToken ?? readCodexAccessToken() ?? undefined;
  const fingerprint = accessToken ? createResetTrackingId(accessToken) : null;
  if (fingerprint !== codexSessionFingerprint) {
    const identityChanged = codexSessionFingerprint !== null;
    codexSessionFingerprint = fingerprint;
    codexNextAttemptAt = 0;
    codexLastError = null;
    codexLocalCache = { nextScanAt: 0, usage: null };
    if (identityChanged) {
      lastSuccessfulUsage.delete("codex");
    }
  }

  const local = savedAccessToken ? null : readLatestCodexUsage(language);
  if (local) {
    codexLastError = null;
    return rememberUsage("codex", {
      ...local,
      resetTrackingId: fingerprint ?? undefined
    });
  }

  const hasSession = Boolean(accessToken);
  if (codexInFlight) {
    return codexInFlight;
  }
  if (Date.now() < codexNextAttemptAt) {
    if (codexLastError) {
      return codexFailureUsage(codexLastError, hasSession, language);
    }
    return readLastSuccessfulUsage("codex");
  }

  codexNextAttemptAt = Date.now() + CODEX_MIN_REFRESH_MS;
  codexInFlight = (async () => {
    try {
      const usage = await fetchCodexUsage(accessToken, language);
      codexLastError = null;
      return usage
        ? rememberUsage("codex", { ...usage, resetTrackingId: fingerprint ?? undefined })
        : null;
    } catch (error) {
      codexLastError = error instanceof Error ? error : new Error(getTranslations(language).usage.codexFetchFailedGeneric);
      const retryAfterMs = codexLastError instanceof CodexUsageApiError ? codexLastError.retryAfterMs : undefined;
      codexNextAttemptAt = Date.now() + Math.max(CODEX_MIN_REFRESH_MS, retryAfterMs ?? 0);
      return codexFailureUsage(codexLastError, hasSession, language);
    } finally {
      codexInFlight = null;
    }
  })();
  return codexInFlight;
}

function createResetTrackingId(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function hasUsableRefreshCredential(refreshToken?: string, expiresAt?: number | string) {
  if (!refreshToken) {
    return false;
  }
  if (expiresAt === undefined) {
    return true;
  }

  const numeric = typeof expiresAt === "number" ? expiresAt : Number(expiresAt);
  const expiryMs = Number.isFinite(numeric)
    ? numeric < 10_000_000_000 ? numeric * 1_000 : numeric
    : Date.parse(String(expiresAt));
  return Number.isFinite(expiryMs) && expiryMs > Date.now();
}

function readClaudeSession(): ClaudeSession | null {
  const credentialsPath = path.join(claudeConfigDirectory(), ".credentials.json");
  if (existsSync(credentialsPath)) {
    try {
      const credentials = JSON.parse(readFileSync(credentialsPath, "utf8")) as {
        accessToken?: string;
        refreshToken?: string;
        refreshTokenExpiresAt?: number | string;
        organizationUuid?: string;
        subscriptionType?: string;
        claudeAiOauth?: {
          accessToken?: string;
          refreshToken?: string;
          refreshTokenExpiresAt?: number | string;
          subscriptionType?: string;
        };
      };
      const token = credentials.claudeAiOauth?.accessToken ?? credentials.accessToken;
      const refreshToken = credentials.claudeAiOauth?.refreshToken ?? credentials.refreshToken;
      const refreshTokenExpiresAt = credentials.claudeAiOauth?.refreshTokenExpiresAt ?? credentials.refreshTokenExpiresAt;
      if (token) {
        return {
          accessToken: token,
          resetTrackingId: createResetTrackingId(credentials.organizationUuid ?? refreshToken ?? token),
          hasRefreshCredential: hasUsableRefreshCredential(refreshToken, refreshTokenExpiresAt),
          refreshToken,
          planLabel: formatPlanLabel(credentials.claudeAiOauth?.subscriptionType ?? credentials.subscriptionType)
        };
      }
    } catch {
      // Continue to Keychain fallback.
    }
  }

  const keychainCredential = platformAdapter.readClaudeKeychainCredential();
  return keychainCredential
    ? {
        accessToken: keychainCredential.accessToken,
        resetTrackingId: createResetTrackingId(
          keychainCredential.organizationUuid ??
          keychainCredential.refreshToken ??
          keychainCredential.accessToken
        ),
        hasRefreshCredential: hasUsableRefreshCredential(
          keychainCredential.refreshToken,
          keychainCredential.refreshTokenExpiresAt
        ),
        refreshToken: keychainCredential.refreshToken,
        planLabel: formatPlanLabel(keychainCredential.subscriptionType)
      }
    : null;
}

export function parseRetryAfterMs(value: string | null, now = Date.now()) {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1_000);
  }

  const retryAt = Date.parse(value);
  if (Number.isNaN(retryAt)) {
    return undefined;
  }

  return Math.max(0, retryAt - now);
}

const FABLE_NAME_PATTERN = /fable/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mentionsFable(value: unknown, depth = 0): boolean {
  if (depth > 4) {
    return false;
  }
  if (typeof value === "string") {
    return FABLE_NAME_PATTERN.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => mentionsFable(item, depth + 1));
  }
  if (isPlainRecord(value)) {
    return Object.entries(value).some(([key, item]) => FABLE_NAME_PATTERN.test(key) || mentionsFable(item, depth + 1));
  }
  return false;
}

/**
 * Claude reports model-scoped weekly limits (such as Fable) separately from the
 * overall weekly limit. The response names them with opaque keys that change
 * over time, so look for the Fable name instead of a fixed field: either a
 * dedicated `seven_day_*fable*` window, or a `limits[]` entry whose descriptors
 * (kind, group, scope, ...) mention Fable.
 */
export function findClaudeFableLimit(data: unknown): { percent: number; resetsAt?: string } | null {
  if (!isPlainRecord(data)) {
    return null;
  }

  for (const [key, value] of Object.entries(data)) {
    if (/^seven_day_/i.test(key) && FABLE_NAME_PATTERN.test(key) && isPlainRecord(value) && typeof value.utilization === "number") {
      return { percent: value.utilization, resetsAt: typeof value.resets_at === "string" ? value.resets_at : undefined };
    }
  }

  if (Array.isArray(data.limits)) {
    for (const item of data.limits) {
      if (!isPlainRecord(item) || typeof item.percent !== "number" || !Number.isFinite(item.percent)) {
        continue;
      }
      const { percent, resets_at: resetsAt, ...descriptors } = item;
      if (mentionsFable(descriptors)) {
        return { percent, resetsAt: typeof resetsAt === "string" ? resetsAt : undefined };
      }
    }
  }

  return null;
}

async function fetchClaudeUsage(accessToken: string, language: Language): Promise<UsageResult> {
  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    signal: globalThis.AbortSignal.timeout(CLAUDE_REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-code/2.1.121"
    }
  });

  if (!response.ok) {
    throw new ClaudeUsageApiError(
      response.status,
      parseRetryAfterMs(response.headers.get("retry-after")),
      language
    );
  }

  const data = (await response.json()) as {
    five_hour?: { utilization?: number; resets_at?: string } | null;
    seven_day?: { utilization?: number; resets_at?: string } | null;
    subscription_type?: string;
  };
  const window = data.five_hour ?? data.seven_day;
  if (!window || typeof window.utilization !== "number") {
    throw new Error(getTranslations(language).usage.claudeApiNoUsageInfo);
  }

  const t = getTranslations(language);
  const percent = clampPercent(window.utilization);
  const fableLimit = findClaudeFableLimit(data);
  return withReset({
    used: percent,
    limit: 100,
    unit: "credits" as const,
    percent,
    status: getStatus(percent),
    resetsAt: window.resets_at,
    source: "api" as const,
    connectionStatus: "connected" as const,
    dataUpdatedAt: new Date().toISOString(),
    windows: [...ensureLimitWindows([
      data.five_hour && typeof data.five_hour.utilization === "number"
        ? createWindow({
            id: "primary",
            label: t.usage.hourLimit(5),
            percent: data.five_hour.utilization,
            resetsAt: data.five_hour.resets_at,
            dataUpdatedAt: new Date().toISOString(),
            windowDurationMinutes: 5 * 60
          }, language)
        : null,
      data.seven_day && typeof data.seven_day.utilization === "number"
        ? createWindow({
            id: "weekly",
            label: t.usage.weeklyLimit,
            percent: data.seven_day.utilization,
            resetsAt: data.seven_day.resets_at,
            dataUpdatedAt: new Date().toISOString(),
            windowDurationMinutes: 7 * 24 * 60
          }, language)
        : null
    ].filter(isUsageWindow), language), ...(fableLimit
      ? [createWindow({
          id: "fable",
          label: t.usage.fableWeeklyLimit,
          percent: fableLimit.percent,
          resetsAt: fableLimit.resetsAt,
          dataUpdatedAt: new Date().toISOString(),
          windowDurationMinutes: 7 * 24 * 60
        }, language)]
      : [])],
    planLabel: formatPlanLabel(data.subscription_type),
    message: undefined
  }, language);
}

function resetClaudeRequestState(
  accessToken: string | null,
  resetTrackingId: string | null,
  hasRefreshCredential = false
) {
  if (
    claudeRequestState.accessToken === accessToken &&
    claudeRequestState.resetTrackingId === resetTrackingId &&
    claudeRequestState.hasRefreshCredential === hasRefreshCredential
  ) {
    return claudeRequestState;
  }

  const identityChanged = claudeRequestState.resetTrackingId !== resetTrackingId;
  claudeRequestState = createClaudeRequestState(accessToken, resetTrackingId, hasRefreshCredential);
  if (identityChanged) {
    lastSuccessfulUsage.delete("claude");
  }
  return claudeRequestState;
}

function claudeFailureDelay(error: Error, state: ClaudeRequestState) {
  const exponentialBackoff = Math.min(
    CLAUDE_MIN_REFRESH_MS * 2 ** Math.max(0, state.failureCount - 1),
    CLAUDE_MAX_BACKOFF_MS
  );
  const retryAfterMs = error instanceof ClaudeUsageApiError ? error.retryAfterMs : undefined;
  return Math.max(CLAUDE_MIN_REFRESH_MS, exponentialBackoff, retryAfterMs ?? 0);
}

function claudeFailureMessage(error: Error, state: ClaudeRequestState, language: Language) {
  const t = getTranslations(language);
  if (error instanceof ClaudeUsageApiError && error.status === 401 && state.hasRefreshCredential) {
    return t.usage.claudeWaitingRefresh;
  }
  if (error instanceof ClaudeUsageApiError && (error.status === 401 || error.status === 403)) {
    return t.usage.claudeSessionExpired;
  }

  const retrySeconds = Math.max(1, Math.ceil((state.nextAttemptAt - Date.now()) / 1_000));
  if (error instanceof ClaudeUsageApiError && error.status === 429) {
    return t.usage.claudeRateLimited(retrySeconds);
  }
  return t.usage.claudeFetchFailed(retrySeconds);
}

function claudeFailureUsage(error: Error, state: ClaudeRequestState, language: Language): UsageResult {
  const authExpired = error instanceof ClaudeUsageApiError &&
    (error.status === 403 || (error.status === 401 && !state.hasRefreshCredential));
  return {
    used: 0,
    limit: 0,
    unit: "requests",
    percent: 0,
    status: authExpired ? "signed-out" : "error",
    source: "api",
    connectionStatus: authExpired ? "signed-out" : "connected",
    stale: !authExpired,
    freshness: {
      receivedAt: new Date().toISOString(),
      retryAt: authExpired ? undefined : new Date(state.nextAttemptAt).toISOString(),
      staleReason: authExpired ? undefined : error.message
    },
    resetTrackingId: state.resetTrackingId ?? undefined,
    message: claudeFailureMessage(error, state, language)
  };
}

function claudeCachedOrFailure(error: Error, state: ClaudeRequestState, language: Language) {
  const authExpired = error instanceof ClaudeUsageApiError &&
    (error.status === 403 || (error.status === 401 && !state.hasRefreshCredential));
  if (authExpired) {
    lastSuccessfulUsage.delete("claude");
    return claudeFailureUsage(error, state, language);
  }

  const cached = readLastSuccessfulUsage("claude");
  return cached
    ? {
        ...cached,
        connectionStatus: "connected" as const,
        stale: true,
        freshness: {
          observedAt: cached.dataUpdatedAt,
          receivedAt: new Date().toISOString(),
          retryAt: new Date(state.nextAttemptAt).toISOString(),
          staleReason: error.message
        },
        message: claudeFailureMessage(error, state, language)
      }
    : claudeFailureUsage(error, state, language);
}

type ClaudeFileCredentialEnvelope = {
  accessToken?: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: number | string;
  expiresAt?: number | string;
  organizationUuid?: string;
  claudeAiOauth?: {
    accessToken?: string;
    refreshToken?: string;
    refreshTokenExpiresAt?: number | string;
    expiresAt?: number | string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

function persistClaudeFileCredential(update: ClaudeCredentialUpdate): boolean {
  const credentialsPath = path.join(claudeConfigDirectory(), ".credentials.json");
  if (!existsSync(credentialsPath)) {
    return false;
  }
  try {
    const envelope = JSON.parse(readFileSync(credentialsPath, "utf8")) as ClaudeFileCredentialEnvelope;
    if (envelope.claudeAiOauth) {
      envelope.claudeAiOauth.accessToken = update.accessToken;
      envelope.claudeAiOauth.refreshToken = update.refreshToken;
      if (update.expiresAt !== undefined) {
        envelope.claudeAiOauth.expiresAt = update.expiresAt;
      }
    } else {
      envelope.accessToken = update.accessToken;
      envelope.refreshToken = update.refreshToken;
      if (update.expiresAt !== undefined) {
        envelope.expiresAt = update.expiresAt;
      }
    }
    writeFileSync(credentialsPath, JSON.stringify(envelope, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

function persistClaudeCredential(update: ClaudeCredentialUpdate): void {
  persistClaudeFileCredential(update);
  platformAdapter.writeClaudeKeychainCredential(update);
}

async function refreshClaudeAccessToken(refreshToken: string): Promise<ClaudeTokenRefreshOutcome> {
  try {
    const response = await fetch(CLAUDE_OAUTH_TOKEN_URL, {
      method: "POST",
      signal: globalThis.AbortSignal.timeout(CLAUDE_REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLAUDE_OAUTH_CLIENT_ID
      })
    });

    if (response.status === 400) {
      return { status: "invalid" };
    }
    if (!response.ok) {
      return { status: "error" };
    }

    const data = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      return { status: "error" };
    }
    return {
      status: "ok",
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? refreshToken,
      expiresAt: data.expires_in ? Date.now() + data.expires_in * 1_000 : undefined
    };
  } catch {
    return { status: "error" };
  }
}

function claudeSessionWithRefreshOverride(session: ClaudeSession): ClaudeSession {
  if (
    claudeRefreshedCredential &&
    claudeRefreshedCredential.resetTrackingId === session.resetTrackingId &&
    claudeRefreshedCredential.expiresAt > Date.now()
  ) {
    return {
      ...session,
      accessToken: claudeRefreshedCredential.accessToken,
      refreshToken: claudeRefreshedCredential.refreshToken,
      hasRefreshCredential: true
    };
  }
  return session;
}

async function tryRecoverWithClaudeRefresh(
  error: unknown,
  session: ClaudeSession,
  state: ClaudeRequestState,
  language: Language
): Promise<UsageResult | null> {
  if (!(error instanceof ClaudeUsageApiError) || error.status !== 401 || !session.refreshToken || !state.hasRefreshCredential) {
    return null;
  }
  if (session.refreshToken === claudeInvalidRefreshToken) {
    state.hasRefreshCredential = false;
    return null;
  }

  const outcome = await refreshClaudeAccessToken(session.refreshToken);
  if (outcome.status === "invalid") {
    claudeInvalidRefreshToken = session.refreshToken;
    if (claudeRefreshedCredential?.resetTrackingId === session.resetTrackingId) {
      claudeRefreshedCredential = null;
    }
    state.hasRefreshCredential = false;
    return null;
  }
  if (outcome.status !== "ok") {
    return null;
  }

  claudeRefreshedCredential = {
    resetTrackingId: session.resetTrackingId,
    accessToken: outcome.accessToken,
    refreshToken: outcome.refreshToken,
    expiresAt: outcome.expiresAt ?? Date.now() + CLAUDE_REFRESH_FALLBACK_TTL_MS
  };
  persistClaudeCredential({
    accessToken: outcome.accessToken,
    refreshToken: outcome.refreshToken,
    expiresAt: outcome.expiresAt
  });

  try {
    const usage = {
      ...(await fetchClaudeUsage(outcome.accessToken, language)),
      resetTrackingId: session.resetTrackingId
    };
    state.failureCount = 0;
    state.lastError = null;
    return usage;
  } catch {
    return null;
  }
}

async function fetchThrottledClaudeUsage(rawSession: ClaudeSession, language: Language): Promise<UsageResult> {
  const session = claudeSessionWithRefreshOverride(rawSession);
  const state = resetClaudeRequestState(
    session.accessToken,
    session.resetTrackingId,
    session.hasRefreshCredential
  );

  if (state.inFlight) {
    return state.inFlight;
  }

  if (Date.now() < state.nextAttemptAt) {
    const cached = readLastSuccessfulUsage("claude");
    if (!state.lastError) {
      return cached ?? claudeFailureUsage(new Error(getTranslations(language).usage.claudeLoadingPlaceholder), state, language);
    }
    return claudeCachedOrFailure(state.lastError, state, language);
  }

  const requestStartedAt = Date.now();
  state.nextAttemptAt = requestStartedAt + CLAUDE_MIN_REFRESH_MS;
  const request = (async () => {
    try {
      const usage = {
        ...(await fetchClaudeUsage(session.accessToken, language)),
        resetTrackingId: session.resetTrackingId
      };
      state.failureCount = 0;
      state.lastError = null;
      return claudeRequestState === state ? rememberUsage("claude", usage) : usage;
    } catch (error) {
      const recovered = await tryRecoverWithClaudeRefresh(error, session, state, language);
      if (recovered) {
        return claudeRequestState === state ? rememberUsage("claude", recovered) : recovered;
      }

      const normalizedError = error instanceof Error ? error : new Error(getTranslations(language).usage.claudeFetchFailedGeneric);
      state.failureCount += 1;
      state.lastError = normalizedError;
      state.nextAttemptAt = Date.now() + claudeFailureDelay(normalizedError, state);
      return claudeRequestState === state
        ? claudeCachedOrFailure(normalizedError, state, language)
        : claudeFailureUsage(normalizedError, state, language);
    } finally {
      state.inFlight = null;
    }
  })();
  state.inFlight = request;
  return request;
}

class AntigravityUsageApiError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
    language: Language = "ko"
  ) {
    super(getTranslations(language).usage.antigravityApiError(status));
    this.name = "AntigravityUsageApiError";
  }
}

type AntigravitySession = {
  accessToken: string;
  resetTrackingId: string;
  expiresAtMs?: number;
  refreshToken?: string;
  accountEmail?: string;
};

type AntigravityRequestState = {
  resetTrackingId: string | null;
  lastAccessToken: string | null;
  nextAttemptAt: number;
  failureCount: number;
  lastError: Error | null;
  inFlight: Promise<UsageResult> | null;
  projectId?: string;
  projectResolvedAt: number;
  planLabel?: string;
};

function createAntigravityRequestState(resetTrackingId: string | null): AntigravityRequestState {
  return {
    resetTrackingId,
    lastAccessToken: null,
    nextAttemptAt: 0,
    failureCount: 0,
    lastError: null,
    inFlight: null,
    projectResolvedAt: 0
  };
}

let antigravityRequestState = createAntigravityRequestState(null);

function resetAntigravityRequestState(resetTrackingId: string | null, accessToken: string | null) {
  if (antigravityRequestState.resetTrackingId !== resetTrackingId) {
    const identityChanged = antigravityRequestState.resetTrackingId !== null;
    antigravityRequestState = createAntigravityRequestState(resetTrackingId);
    if (identityChanged) {
      lastSuccessfulUsage.delete("antigravity");
    }
  }
  if (accessToken && antigravityRequestState.lastAccessToken !== accessToken) {
    // A freshly rotated keyring token should recover immediately instead of
    // waiting out a backoff accumulated by an expired token.
    antigravityRequestState.lastAccessToken = accessToken;
    antigravityRequestState.nextAttemptAt = 0;
    antigravityRequestState.failureCount = 0;
    antigravityRequestState.lastError = null;
  }
  return antigravityRequestState;
}

function antigravityCliDirectory() {
  return path.join(homedir(), ".gemini", "antigravity-cli");
}

function antigravityIdeDirectory() {
  return path.join(homedir(), ".gemini", "antigravity");
}

function isAntigravityConfigured() {
  return (
    isLocalProviderDetectionEnabled() &&
    (existsSync(antigravityCliDirectory()) || existsSync(antigravityIdeDirectory()))
  );
}

function readAntigravitySession(): AntigravitySession | null {
  if (!isAntigravityConfigured()) {
    return null;
  }
  const credential = platformAdapter.readAntigravityCredential();
  if (!credential) {
    return null;
  }
  const accountEmail = credential.accountEmail ?? readAntigravityGoogleAccountEmail();
  return {
    accessToken: credential.accessToken,
    expiresAtMs: credential.expiresAtMs,
    refreshToken: credential.refreshToken,
    accountEmail,
    resetTrackingId: createResetTrackingId(accountEmail ?? credential.refreshToken ?? credential.accessToken)
  };
}

function isAntigravityTokenExpired(session: AntigravitySession) {
  return (
    session.expiresAtMs !== undefined &&
    Number.isFinite(session.expiresAtMs) &&
    session.expiresAtMs <= Date.now() + ANTIGRAVITY_TOKEN_SKEW_MS
  );
}

type AntigravityQuotaBucket = {
  bucketId?: string;
  displayName?: string;
  window?: string;
  resetTime?: string;
  remainingFraction?: number;
  isExhausted?: boolean;
};

type AntigravityQuotaGroup = {
  displayName?: string;
  description?: string;
  buckets?: AntigravityQuotaBucket[];
};

type AntigravityQuotaSummaryResponse = {
  groups?: AntigravityQuotaGroup[];
};

type AntigravityDirectBucket = {
  modelId?: string;
  resetTime?: string;
  remainingFraction?: number;
};

type AntigravityDirectQuotaResponse = {
  buckets?: AntigravityDirectBucket[];
};

function antigravityGroupLabel(displayName?: string, identifier?: string) {
  const combined = `${displayName ?? ""} ${identifier ?? ""}`;
  if (/gemini/i.test(combined)) {
    return "Gemini";
  }
  if (/claude|gpt|3p|third|anthropic|openai/i.test(combined)) {
    return "Claude·GPT";
  }
  return displayName?.trim() || "Antigravity";
}

function antigravityBucketPeriod(
  window?: string,
  bucketId?: string,
  displayName?: string
): { period: "5h" | "weekly" | "other"; windowDurationMinutes?: number } {
  const normalizedWindow = window?.trim().toLowerCase();
  const combined = `${bucketId ?? ""} ${displayName ?? ""}`;
  if (normalizedWindow === "5h" || normalizedWindow === "five_hour" || /(?:^|[-_])5h(?:$|[-_])|five[\s_-]?hour/i.test(combined)) {
    return { period: "5h", windowDurationMinutes: 5 * 60 };
  }
  if (normalizedWindow === "weekly" || /(?:^|[-_])weekly(?:$|[-_])|weekly/i.test(combined)) {
    return { period: "weekly", windowDurationMinutes: 7 * 24 * 60 };
  }
  return { period: "other" };
}

function normalizeRemainingFraction(remainingFraction: unknown, exhaustedHint: boolean): number | undefined {
  if (typeof remainingFraction === "number" && Number.isFinite(remainingFraction)) {
    return Math.min(1, Math.max(0, remainingFraction));
  }
  // Proto3 JSON omits 0 floats; a reset timestamp or exhausted flag means 0 remaining.
  return exhaustedHint ? 0 : undefined;
}

function antigravityPeriodRank(windowDurationMinutes?: number) {
  if (windowDurationMinutes === 5 * 60) {
    return 0;
  }
  if (windowDurationMinutes === 7 * 24 * 60) {
    return 1;
  }
  return 2;
}

function compareAntigravityWindows(left: UsageLimitWindow, right: UsageLimitWindow) {
  if (right.percent !== left.percent) {
    return right.percent - left.percent;
  }
  const leftHasReset = left.resetsAt ? 0 : 1;
  const rightHasReset = right.resetsAt ? 0 : 1;
  if (leftHasReset !== rightHasReset) {
    return leftHasReset - rightHasReset;
  }
  return antigravityPeriodRank(left.windowDurationMinutes) - antigravityPeriodRank(right.windowDurationMinutes);
}

function buildAntigravitySummaryWindows(
  data: AntigravityQuotaSummaryResponse,
  dataUpdatedAt: string,
  language: Language
): UsageLimitWindow[] {
  const t = getTranslations(language);
  const groupedWindows: UsageLimitWindow[][] = [];
  const usedIds = new Set<string>();

  for (const group of data.groups ?? []) {
    const groupLabel = antigravityGroupLabel(group.displayName, group.buckets?.[0]?.bucketId);
    const groupWindows: UsageLimitWindow[] = [];

    for (const bucket of group.buckets ?? []) {
      const hasReset = typeof bucket.resetTime === "string" && Number.isFinite(Date.parse(bucket.resetTime));
      const fraction = normalizeRemainingFraction(bucket.remainingFraction, Boolean(bucket.isExhausted) || hasReset);
      if (fraction === undefined) {
        continue;
      }

      const { period, windowDurationMinutes } = antigravityBucketPeriod(bucket.window, bucket.bucketId, bucket.displayName);
      const baseId = (bucket.bucketId?.trim() || `${groupLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${period}`).slice(0, 80);
      let id = baseId;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(id);

      groupWindows.push(
        createWindow({
          id,
          label: t.usage.antigravityGroupWindowLabel(groupLabel, period, bucket.displayName?.trim()),
          percent: (1 - fraction) * 100,
          resetsAt: hasReset ? bucket.resetTime : undefined,
          dataUpdatedAt,
          windowDurationMinutes
        }, language)
      );
    }

    if (groupWindows.length > 0) {
      groupWindows.sort(compareAntigravityWindows);
      groupedWindows.push(groupWindows);
    }
  }

  // Place one representative window per model group first so the compact 3-row overview
  // card always shows every group before additional periods from a single group.
  const representatives = groupedWindows.map((group) => group[0]);
  const extras = groupedWindows.flatMap((group) => group.slice(1));
  return [...representatives, ...extras];
}

function buildAntigravityDirectWindows(
  data: AntigravityDirectQuotaResponse,
  dataUpdatedAt: string,
  language: Language
): UsageLimitWindow[] {
  const t = getTranslations(language);
  const byGroup = new Map<string, { label: string; fraction: number; resetsAt?: string }>();

  for (const bucket of data.buckets ?? []) {
    const modelId = bucket.modelId?.trim() ?? "";
    if (!modelId || modelId.startsWith("tab_")) {
      continue;
    }
    const hasReset = typeof bucket.resetTime === "string" && Number.isFinite(Date.parse(bucket.resetTime));
    const fraction = normalizeRemainingFraction(bucket.remainingFraction, hasReset);
    if (fraction === undefined) {
      continue;
    }
    const groupLabel = antigravityGroupLabel(undefined, modelId);
    const groupKey = groupLabel === "Gemini" ? "gemini" : groupLabel === "Claude·GPT" ? "3p" : "antigravity";
    const current = byGroup.get(groupKey);
    if (!current || fraction < current.fraction || (!current.resetsAt && hasReset)) {
      byGroup.set(groupKey, {
        label: t.usage.antigravityGroupWindowLabel(groupLabel, "other"),
        fraction: current ? Math.min(current.fraction, fraction) : fraction,
        resetsAt: (hasReset ? bucket.resetTime : undefined) ?? current?.resetsAt
      });
    }
  }

  return [...byGroup.entries()].map(([id, item]) =>
    createWindow({
      id,
      label: item.label,
      percent: (1 - item.fraction) * 100,
      resetsAt: item.resetsAt,
      dataUpdatedAt
    }, language)
  );
}

function antigravityHeaders(accessToken: string) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_USER_AGENT
  };
}

async function resolveAntigravityContext(
  accessToken: string,
  state: AntigravityRequestState,
  language: Language
): Promise<void> {
  if (state.projectId && Date.now() - state.projectResolvedAt < ANTIGRAVITY_PLAN_REFRESH_MS) {
    return;
  }

  const response = await fetch(CODE_ASSIST_LOAD_URL, {
    method: "POST",
    signal: globalThis.AbortSignal.timeout(ANTIGRAVITY_REQUEST_TIMEOUT_MS),
    headers: antigravityHeaders(accessToken),
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY", pluginType: "GEMINI" } })
  });

  if (response.status === 401 || response.status === 403) {
    throw new AntigravityUsageApiError(response.status, parseRetryAfterMs(response.headers.get("retry-after")), language);
  }
  if (!response.ok) {
    return;
  }

  const data = (await response.json()) as {
    cloudaicompanionProject?: string | { id?: string };
    paidTier?: { id?: string; name?: string };
    currentTier?: { id?: string; name?: string };
  };
  const projectId =
    typeof data.cloudaicompanionProject === "string"
      ? data.cloudaicompanionProject
      : data.cloudaicompanionProject?.id;
  if (projectId) {
    state.projectId = projectId;
  }
  const planLabel =
    formatPlanLabel(data.paidTier?.id) ??
    formatPlanLabel(data.paidTier?.name) ??
    formatPlanLabel(data.currentTier?.id) ??
    formatPlanLabel(data.currentTier?.name);
  if (planLabel) {
    state.planLabel = planLabel;
    writeCachedPlanLabel("antigravity", planLabel);
  }
  state.projectResolvedAt = Date.now();
}

async function fetchAntigravityUsage(
  session: AntigravitySession,
  state: AntigravityRequestState,
  language: Language
): Promise<UsageResult> {
  await resolveAntigravityContext(session.accessToken, state, language);

  const body = JSON.stringify(state.projectId ? { project: state.projectId } : {});
  const headers = antigravityHeaders(session.accessToken);
  const summaryResponse = await fetch(CODE_ASSIST_QUOTA_SUMMARY_URL, {
    method: "POST",
    signal: globalThis.AbortSignal.timeout(ANTIGRAVITY_REQUEST_TIMEOUT_MS),
    headers,
    body
  });

  const dataUpdatedAt = new Date().toISOString();
  let windows: UsageLimitWindow[] = [];

  if (summaryResponse.ok) {
    const summaryData = (await summaryResponse.json()) as AntigravityQuotaSummaryResponse;
    windows = buildAntigravitySummaryWindows(summaryData, dataUpdatedAt, language);
  } else if ([401, 403, 429].includes(summaryResponse.status)) {
    // 인증 만료와 호출 제한은 모델별 조회도 똑같이 실패하므로 바로 넘긴다. 그 밖의 실패
    // (요약 API가 없거나 형식이 바뀐 경우)는 모델별 할당량 API로 물러난다.
    throw new AntigravityUsageApiError(
      summaryResponse.status,
      parseRetryAfterMs(summaryResponse.headers.get("retry-after")),
      language
    );
  }

  if (windows.length === 0) {
    const quotaResponse = await fetch(CODE_ASSIST_QUOTA_URL, {
      method: "POST",
      signal: globalThis.AbortSignal.timeout(ANTIGRAVITY_REQUEST_TIMEOUT_MS),
      headers,
      body
    });
    if (!quotaResponse.ok) {
      throw new AntigravityUsageApiError(
        quotaResponse.status,
        parseRetryAfterMs(quotaResponse.headers.get("retry-after")),
        language
      );
    }
    const quotaData = (await quotaResponse.json()) as AntigravityDirectQuotaResponse;
    windows = buildAntigravityDirectWindows(quotaData, dataUpdatedAt, language);
  }

  if (windows.length === 0) {
    throw new Error(getTranslations(language).usage.antigravityApiNoUsageInfo);
  }

  const mainWindow = [...windows].sort(compareAntigravityWindows)[0];
  const planLabel = state.planLabel ?? readCachedPlanLabel("antigravity");

  return withReset({
    used: mainWindow.percent,
    limit: 100,
    unit: "credits" as const,
    percent: mainWindow.percent,
    status: getStatus(mainWindow.percent),
    resetsAt: mainWindow.resetsAt,
    source: "api" as const,
    connectionStatus: "connected" as const,
    dataUpdatedAt,
    resetTrackingId: session.resetTrackingId,
    accountLabel: session.accountEmail,
    planLabel,
    windows
  }, language);
}

function antigravityFailureDelay(error: Error, state: AntigravityRequestState) {
  const exponentialBackoff = Math.min(
    ANTIGRAVITY_MIN_REFRESH_MS * 2 ** Math.max(0, state.failureCount - 1),
    ANTIGRAVITY_MAX_BACKOFF_MS
  );
  const retryAfterMs = error instanceof AntigravityUsageApiError ? error.retryAfterMs : undefined;
  return Math.max(ANTIGRAVITY_MIN_REFRESH_MS, exponentialBackoff, retryAfterMs ?? 0);
}

function antigravityFailureMessage(error: Error, state: AntigravityRequestState, language: Language) {
  const t = getTranslations(language);
  if (error instanceof AntigravityUsageApiError && (error.status === 401 || error.status === 403)) {
    return t.usage.antigravitySessionExpired;
  }
  const retrySeconds = Math.max(1, Math.ceil((state.nextAttemptAt - Date.now()) / 1_000));
  if (error instanceof AntigravityUsageApiError && error.status === 429) {
    return t.usage.antigravityRateLimited(retrySeconds);
  }
  return t.usage.antigravityFetchFailed(retrySeconds);
}

function antigravityFailureUsage(
  error: Error,
  state: AntigravityRequestState,
  language: Language,
  accountLabel?: string
): UsageResult {
  const authExpired = error instanceof AntigravityUsageApiError && (error.status === 401 || error.status === 403);
  return {
    used: 0,
    limit: 0,
    unit: "credits",
    percent: 0,
    status: authExpired ? "signed-out" : "error",
    source: "api",
    connectionStatus: authExpired ? "signed-out" : "connected",
    stale: !authExpired,
    freshness: {
      receivedAt: new Date().toISOString(),
      retryAt: authExpired ? undefined : new Date(state.nextAttemptAt).toISOString(),
      staleReason: authExpired ? undefined : error.message
    },
    resetTrackingId: state.resetTrackingId ?? undefined,
    accountLabel: authExpired ? undefined : accountLabel,
    planLabel: authExpired ? undefined : (state.planLabel ?? readCachedPlanLabel("antigravity")),
    message: antigravityFailureMessage(error, state, language)
  };
}

function antigravityCachedOrFailure(
  error: Error,
  state: AntigravityRequestState,
  language: Language,
  accountLabel?: string
): UsageResult {
  const authExpired = error instanceof AntigravityUsageApiError && (error.status === 401 || error.status === 403);
  if (authExpired) {
    lastSuccessfulUsage.delete("antigravity");
    return antigravityFailureUsage(error, state, language, accountLabel);
  }

  const cached = readLastSuccessfulUsage("antigravity");
  return cached
    ? {
        ...cached,
        connectionStatus: "connected",
        stale: true,
        freshness: {
          observedAt: cached.dataUpdatedAt,
          receivedAt: new Date().toISOString(),
          retryAt: new Date(state.nextAttemptAt).toISOString(),
          staleReason: error.message
        },
        message: antigravityFailureMessage(error, state, language)
      }
    : antigravityFailureUsage(error, state, language, accountLabel);
}

function antigravityExpiredTokenUsage(
  state: AntigravityRequestState,
  language: Language,
  accountLabel?: string
): UsageResult {
  const t = getTranslations(language);
  const cached = readLastSuccessfulUsage("antigravity");
  const retryAt = new Date(Date.now() + ANTIGRAVITY_MIN_REFRESH_MS).toISOString();
  if (cached) {
    return {
      ...cached,
      connectionStatus: "connected",
      stale: true,
      freshness: {
        observedAt: cached.dataUpdatedAt,
        receivedAt: new Date().toISOString(),
        retryAt,
        staleReason: t.usage.antigravityTokenExpired
      },
      message: t.usage.antigravityTokenExpired
    };
  }

  return {
    used: 0,
    limit: 0,
    unit: "credits",
    percent: 0,
    status: "error",
    source: "api",
    connectionStatus: "connected",
    stale: true,
    freshness: {
      receivedAt: new Date().toISOString(),
      retryAt,
      staleReason: t.usage.antigravityTokenExpired
    },
    resetTrackingId: state.resetTrackingId ?? undefined,
    accountLabel,
    planLabel: state.planLabel ?? readCachedPlanLabel("antigravity"),
    message: t.usage.antigravityTokenExpired
  };
}

async function fetchThrottledAntigravityUsage(
  session: AntigravitySession,
  language: Language
): Promise<UsageResult> {
  const state = resetAntigravityRequestState(session.resetTrackingId, session.accessToken);
  if (isAntigravityTokenExpired(session)) {
    return antigravityExpiredTokenUsage(state, language, session.accountEmail);
  }

  if (state.inFlight) {
    return state.inFlight;
  }

  if (Date.now() < state.nextAttemptAt) {
    const cached = readLastSuccessfulUsage("antigravity");
    if (!state.lastError) {
      return cached ?? antigravityFailureUsage(
        new Error(getTranslations(language).usage.antigravityLoadingPlaceholder),
        state,
        language,
        session.accountEmail
      );
    }
    return antigravityCachedOrFailure(state.lastError, state, language, session.accountEmail);
  }

  state.nextAttemptAt = Date.now() + ANTIGRAVITY_MIN_REFRESH_MS;
  const request = (async () => {
    try {
      const usage = await fetchAntigravityUsage(session, state, language);
      state.failureCount = 0;
      state.lastError = null;
      return antigravityRequestState === state ? rememberUsage("antigravity", usage) : usage;
    } catch (error) {
      if (error instanceof AntigravityUsageApiError && (error.status === 401 || error.status === 403)) {
        state.projectId = undefined;
        state.projectResolvedAt = 0;
      }
      const normalizedError =
        error instanceof Error ? error : new Error(getTranslations(language).usage.antigravityFetchFailedGeneric);
      state.failureCount += 1;
      state.lastError = normalizedError;
      state.nextAttemptAt = Date.now() + antigravityFailureDelay(normalizedError, state);
      return antigravityRequestState === state
        ? antigravityCachedOrFailure(normalizedError, state, language, session.accountEmail)
        : antigravityFailureUsage(normalizedError, state, language, session.accountEmail);
    } finally {
      state.inFlight = null;
    }
  })();
  state.inFlight = request;
  return request;
}

const adapters: ProviderAdapter[] = PROVIDERS.map((provider) => ({
  ...provider,
  fetchUsage: async (auth: ProviderAuth | undefined, language: Language) => {
    const credential = auth?.accessToken;
    if (provider.id === "codex") {
      const codexUsage = isLocalProviderDetectionEnabled()
        ? await fetchThrottledCodexUsage(credential, language)
        : null;
      return codexUsage ?? readLastSuccessfulUsage(provider.id) ?? seededUsage(provider.id, credential, language);
    }
    if (provider.id === "claude") {
      const savedOAuthSession: ClaudeSession | null = auth?.type === "oauth" && credential
        ? {
            accessToken: credential,
            resetTrackingId: createResetTrackingId(auth.accountLabel ?? auth.refreshToken ?? credential),
            hasRefreshCredential: Boolean(auth.refreshToken),
            refreshToken: auth.refreshToken
          }
        : null;
      const session = savedOAuthSession ?? (isLocalProviderDetectionEnabled() ? readClaudeSession() : null);
      if (!session) {
        resetClaudeRequestState(null, null);
        return {
          ...seededUsage(provider.id, undefined, language),
          connectionStatus: "signed-out" as const
        };
      }
      const claudeUsage = await fetchThrottledClaudeUsage(session, language);
      return claudeUsage.planLabel ? claudeUsage : { ...claudeUsage, planLabel: session.planLabel };
    }
    if (provider.id === "antigravity") {
      const savedOAuthSession: AntigravitySession | null = auth?.type === "oauth" && credential
        ? {
            accessToken: credential,
            resetTrackingId: createResetTrackingId(auth.accountLabel ?? auth.refreshToken ?? credential),
            expiresAtMs: auth.expiresAt ? Date.parse(auth.expiresAt) : undefined,
            refreshToken: auth.refreshToken,
            accountEmail: auth.accountLabel
          }
        : null;
      const session = savedOAuthSession ?? (isLocalProviderDetectionEnabled() ? readAntigravitySession() : null);
      if (!session) {
        resetAntigravityRequestState(null, null);
        return {
          ...seededUsage(provider.id, undefined, language),
          connectionStatus: "signed-out" as const
        };
      }
      return fetchThrottledAntigravityUsage(session, language);
    }
    return seededUsage(provider.id, credential, language);
  }
}));

function sourceInfo(result: UsageResult, providerLabel: string, language: Language) {
  const t = getTranslations(language);
  if (!result.source) {
    return undefined;
  }
  if (result.stale) {
    return { label: t.usage.lastGoodData(providerLabel), mode: "cache" as const };
  }
  if (result.source === "local") {
    return { label: t.usage.localSession(providerLabel), mode: "local" as const };
  }
  if (result.source === "api") {
    return { label: t.usage.usageApi(providerLabel), mode: "poll" as const };
  }
  if (result.source === "token") {
    return { label: t.usage.tokenBasedEstimate, mode: "estimate" as const };
  }
  return { label: t.usage.demoData, mode: "estimate" as const };
}

export async function fetchUsageSnapshot(settings: AppSettings): Promise<ProviderUsage[]> {
  const language: Language = settings.language ?? "ko";
  const visibleAdapters = adapters.filter((adapter) => settings.providers[adapter.id].visible);

  return Promise.all(
    visibleAdapters.map(async (adapter) => {
      try {
        const providerSettings = settings.providers[adapter.id];
        const result = await adapter.fetchUsage(providerSettings.auth, language);
        const receivedAt = new Date().toISOString();
        const observedAt = result.dataUpdatedAt;
        const accountLabel = result.connectionStatus === "connected"
          ? result.accountLabel ?? providerSettings.auth?.accountLabel ?? (
              providerSettings.auth ? undefined : readAccountEmail(adapter.id)
            )
          : undefined;
        const planLabel = result.connectionStatus === "connected" ? result.planLabel : undefined;
        return {
          provider: adapter.id,
          label: adapter.label,
          updatedAt: receivedAt,
          ...result,
          accountLabel,
          planLabel,
          sourceInfo: result.sourceInfo ?? sourceInfo(result, adapter.label, language),
          freshness: {
            observedAt,
            receivedAt,
            ...(result.freshness ?? {})
          },
          windows: result.windows?.map((window) => ({
            ...window,
            available: window.available ?? true,
            quality: window.quality ?? (result.source === "token" ? "estimated" : "exact"),
            dataUpdatedAt: window.dataUpdatedAt ?? observedAt
          }))
        };
      } catch (error) {
        return {
          provider: adapter.id,
          label: adapter.label,
          used: 0,
          limit: 0,
          unit: "requests",
          percent: 0,
          status: "error",
          updatedAt: new Date().toISOString(),
          message: error instanceof Error ? error.message : getTranslations(language).usage.fetchFailedGeneric
        };
      }
    })
  );
}
