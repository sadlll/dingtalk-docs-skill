import os from "node:os";
import path from "node:path";

/**
 * 运行时配置解析：支持通过环境变量覆盖远端 Base URL、网页会话文件路径与登录超时时间，
 * 以便生产与本地内存 Fake 服务端共用同一套 HTTP/WS 客户端代码。
 */

export const DEFAULT_ALIDOCS_BASE_URL = "https://alidocs.dingtalk.com";
export const DEFAULT_COLLAB_BASE_URL = "https://collab.dingtalk.com";
export const DEFAULT_COLLAB_WS_URL = "wss://collab-ws.dingtalk.com";
export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_WS_TIMEOUT_MS = 15 * 1000;

export interface RuntimeConfig {
  alidocsBaseUrl: string;
  collabBaseUrl: string;
  collabWsUrl: string;
  sessionPath: string;
  chromeProfileDir: string;
  loginTimeoutMs: number;
  wsTimeoutMs: number;
  cookieEnv?: string;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const value = (raw ?? "").trim();
  if (!value) {
    return fallback;
  }
  return value.replace(/\/+$/, "");
}

export function getDefaultConfigDir(): string {
  return path.join(os.homedir(), ".config", "dingtalk-docs-skill");
}

export function resolveRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  const defaultDir = getDefaultConfigDir();
  const sessionPath =
    env.DTDOC_SESSION_PATH?.trim() || path.join(defaultDir, "session.json");
  const chromeProfileDir =
    env.DTDOC_CHROME_PROFILE_DIR?.trim() ||
    path.join(defaultDir, "chrome-profile");

  const parsedTimeout = Number(env.DTDOC_LOGIN_TIMEOUT_MS);
  const loginTimeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_LOGIN_TIMEOUT_MS;

  const parsedWsTimeout = Number(env.DTDOC_WS_TIMEOUT_MS);
  const wsTimeoutMs =
    Number.isFinite(parsedWsTimeout) && parsedWsTimeout > 0
      ? parsedWsTimeout
      : DEFAULT_WS_TIMEOUT_MS;

  const cookieEnv = env.DINGTALK_COOKIE?.trim() || undefined;

  return {
    alidocsBaseUrl: normalizeBaseUrl(
      env.DTDOC_ALIDOCS_BASE_URL,
      DEFAULT_ALIDOCS_BASE_URL,
    ),
    collabBaseUrl: normalizeBaseUrl(
      env.DTDOC_COLLAB_BASE_URL,
      DEFAULT_COLLAB_BASE_URL,
    ),
    collabWsUrl: normalizeBaseUrl(
      env.DTDOC_COLLAB_WS_URL,
      DEFAULT_COLLAB_WS_URL,
    ),
    sessionPath,
    chromeProfileDir,
    loginTimeoutMs,
    wsTimeoutMs,
    cookieEnv,
  };
}
