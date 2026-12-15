import { getTranslations, Language } from "../shared/i18n.js";
import { OAuthLoginResult, ProviderId } from "../shared/types.js";

export async function startOAuthLogin(provider: ProviderId, language: Language = "ko"): Promise<OAuthLoginResult> {
  const t = getTranslations(language);
  const message =
    provider === "codex"
      ? t.oauth.codexOAuthUnsupported
      : provider === "claude"
        ? t.oauth.claudeOAuthUnsupported
        : t.oauth.antigravityOAuthUnsupported;

  return {
    provider,
    status: "unsupported",
    message
  };
}
