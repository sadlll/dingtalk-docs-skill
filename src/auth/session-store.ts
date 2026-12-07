import fs from "node:fs";
import path from "node:path";
import { CliError } from "../cli/errors.js";
import {
  extractSensitiveCookieValues,
  type SecretRedactor,
} from "../security/redaction.js";
import type {
  ResolvedWebSession,
  SessionCookie,
  StoredWebSession,
} from "./types.js";

/**
 * 网页会话（Web Session）本地限权持久化与解析模块：
 * - 文件权限强制 0600，父目录权限 0700；
 * - 本地会话文件优先，缺失时回退至 DINGTALK_COOKIE 环境变量兜底；
 * - 读取或写入时自动将全部凭据明文注册至 SecretRedactor。
 */

export function parseCookieHeader(rawCookieHeader: string): SessionCookie[] {
  const normalized = rawCookieHeader.trim().replace(/^cookie:\s*/i, "");
  const cookies: SessionCookie[] = [];
  for (const segment of normalized.split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!name || !value) {
      continue;
    }
    cookies.push({ name, value });
  }
  return cookies;
}

export function buildCookieHeader(cookies: SessionCookie[]): string {
  return cookies
    .filter((cookie) => cookie.name.trim().length > 0 && cookie.value.length > 0)
    .map((cookie) => `${cookie.name.trim()}=${cookie.value}`)
    .join("; ");
}

export function extractXsrfToken(cookies: SessionCookie[]): string | undefined {
  const match = cookies.find(
    (cookie) => cookie.name.toLowerCase() === "xsrf-token",
  );
  return match?.value || undefined;
}

export function extractDocAtoken(cookies: SessionCookie[]): string | undefined {
  const match = cookies.find(
    (cookie) => cookie.name.toLowerCase() === "doc_atoken",
  );
  const value = match?.value?.trim();
  return value ? value : undefined;
}

export function hasAuthCookie(cookies: SessionCookie[]): boolean {
  return cookies.some(
    (cookie) =>
      cookie.name.toLowerCase() === "doc_atoken" &&
      cookie.value.trim().length > 0,
  );
}

export function registerSessionSecrets(
  redactor: SecretRedactor,
  cookies: SessionCookie[],
  rawCookieHeader?: string,
): void {
  for (const secret of extractSensitiveCookieValues(cookies, rawCookieHeader)) {
    redactor.registerSecret(secret);
  }
}

export function saveWebSession(
  sessionPath: string,
  cookies: SessionCookie[],
  baseUrl: string,
  redactor?: SecretRedactor,
): StoredWebSession {
  const validCookies = cookies.filter(
    (cookie) => cookie.name.trim().length > 0 && cookie.value.length > 0,
  );

  if (redactor) {
    registerSessionSecrets(redactor, validCookies);
  }

  const stored: StoredWebSession = {
    version: 1,
    savedAt: new Date().toISOString(),
    baseUrl,
    cookies: validCookies,
  };

  const parentDir = path.dirname(sessionPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const content = `${JSON.stringify(stored, null, 2)}\n`;
  // 先以 0600 权限写入同目录临时文件再原子替换，避免覆盖既有文件时暴露宽松权限或半写状态
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(sessionPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, sessionPath);
    fs.chmodSync(sessionPath, 0o600);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理临时文件失败
    }
    throw err;
  }

  return stored;
}

function readStoredSessionFile(
  sessionPath: string,
): StoredWebSession | undefined {
  if (!fs.existsSync(sessionPath)) {
    return undefined;
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(sessionPath, "utf8");
  } catch (err) {
    throw new CliError(
      "PROTOCOL_ERROR",
      "读取本地网页会话文件失败，请检查文件权限。",
      {
        sessionPath,
        reason: err instanceof Error ? err.message : String(err),
      },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CliError(
      "AUTH_EXPIRED",
      "本地网页会话文件已损坏，请执行 dtdoc auth login 重新登录。",
      { sessionPath },
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as StoredWebSession).cookies)
  ) {
    throw new CliError(
      "AUTH_EXPIRED",
      "本地网页会话文件格式无效，请执行 dtdoc auth login 重新登录。",
      { sessionPath },
    );
  }

  return parsed as StoredWebSession;
}

export function loadWebSession(
  sessionPath: string,
  cookieEnv: string | undefined,
  redactor: SecretRedactor,
): ResolvedWebSession | undefined {
  // 无论最终选用哪种来源，先注册环境变量中的敏感 Cookie，防止任何错误路径意外泄露
  if (cookieEnv) {
    redactor.registerCookieHeader(cookieEnv);
  }

  const stored = readStoredSessionFile(sessionPath);
  if (stored) {
    const validCookies = stored.cookies.filter(
      (cookie) =>
        typeof cookie?.name === "string" &&
        typeof cookie?.value === "string" &&
        cookie.name.trim().length > 0 &&
        cookie.value.length > 0,
    );
    registerSessionSecrets(redactor, validCookies);

    if (validCookies.length > 0) {
      return {
        source: "file",
        sessionPath,
        savedAt: stored.savedAt,
        cookies: validCookies,
        cookieHeader: buildCookieHeader(validCookies),
        xsrfToken: extractXsrfToken(validCookies),
        hasAuthCookie: hasAuthCookie(validCookies),
      };
    }
  }

  if (cookieEnv && cookieEnv.trim().length > 0) {
    const cookies = parseCookieHeader(cookieEnv);
    registerSessionSecrets(redactor, cookies, cookieEnv);
    if (cookies.length > 0) {
      return {
        source: "env",
        cookies,
        cookieHeader: buildCookieHeader(cookies),
        xsrfToken: extractXsrfToken(cookies),
        hasAuthCookie: hasAuthCookie(cookies),
      };
    }
  }

  return undefined;
}

export function deleteWebSession(sessionPath: string): { removed: boolean } {
  try {
    fs.unlinkSync(sessionPath);
    return { removed: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { removed: false };
    }
    throw new CliError(
      "PROTOCOL_ERROR",
      "删除本地网页会话文件失败，请检查文件权限。",
      {
        sessionPath,
        reason: err instanceof Error ? err.message : String(err),
      },
    );
  }
}
