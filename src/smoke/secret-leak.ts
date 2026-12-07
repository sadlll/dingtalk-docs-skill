import { loadWebSession, parseCookieHeader } from "../auth/session-store.js";
import { resolveRuntimeConfig } from "../config/runtime.js";
import {
  extractSensitiveCookieValues,
  type SecretRedactor,
} from "../security/redaction.js";

/**
 * Smoke 执行器共享凭据泄露检测辅助模块：
 * 收集当前环境与本地网页会话中的已知敏感值，并结合正则模式扫描命令输出。
 */

export const UNREDACTED_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:doc_atoken|XSRF-TOKEN|x-xsrf-token|a-token|accessToken|access_token)\s*[:=]\s*(?!<REDACTED>)[^\s;,"'{}<>]{6,}/i,
  /"(?:doc_atoken|XSRF-TOKEN|x-xsrf-token|a-token|accessToken|access_token)"\s*:\s*"(?!<REDACTED>)[^"]{6,}"/i,
  /[?&](?:token|accessToken|access_token)=(?!<REDACTED>)[^&\s"'<>]{6,}/i,
];

export function collectKnownSecretValues(
  env: NodeJS.ProcessEnv,
  redactor: SecretRedactor,
): string[] {
  const config = resolveRuntimeConfig(env);
  const literals = new Set<string>();

  if (config.cookieEnv) {
    redactor.registerCookieHeader(config.cookieEnv);
    for (const secret of extractSensitiveCookieValues(
      parseCookieHeader(config.cookieEnv),
      config.cookieEnv,
    )) {
      literals.add(secret);
    }
  }

  try {
    const session = loadWebSession(
      config.sessionPath,
      config.cookieEnv,
      redactor,
    );
    if (session) {
      for (const secret of extractSensitiveCookieValues(
        session.cookies,
        session.cookieHeader,
      )) {
        literals.add(secret);
      }
      if (session.xsrfToken && session.xsrfToken.trim().length >= 4) {
        literals.add(session.xsrfToken.trim());
      }
    }
  } catch {
    // 会话缺失或损坏交由 auth status 步骤统一报错
  }

  return [...literals];
}

export function detectSecretLeak(
  rawText: string,
  knownSecrets: readonly string[],
): string | undefined {
  for (const secret of knownSecrets) {
    if (rawText.includes(secret)) {
      return "输出包含未脱敏的本地网页会话 Cookie 或令牌明文";
    }
  }
  for (const pattern of UNREDACTED_SECRET_PATTERNS) {
    if (pattern.test(rawText)) {
      return "输出包含疑似未脱敏凭据模式（token/accessToken/XSRF-TOKEN）";
    }
  }
  return undefined;
}
