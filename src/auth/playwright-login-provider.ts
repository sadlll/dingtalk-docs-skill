import fs from "node:fs";
import { CliError } from "../cli/errors.js";
import { resolveRuntimeConfig } from "../config/runtime.js";
import { SecretRedactor } from "../security/redaction.js";
import { DingTalkHttpClient } from "../transport/http-client.js";
import {
  buildCookieHeader,
  extractXsrfToken,
  hasAuthCookie,
  registerSessionSecrets,
} from "./session-store.js";
import type {
  LoginProvider,
  LoginProviderContext,
  ResolvedWebSession,
  SessionCookie,
} from "./types.js";

/**
 * 生产默认登录提供方：
 * 使用 playwright-core 复用本机已安装的 Google Chrome（channel: "chrome"），
 * 打开钉钉网页版完成扫码后自动轮询登录状态并提取网页会话 Cookie。
 */

const POLL_INTERVAL_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyLoginStatusViaHttp(
  baseUrl: string,
  cookies: SessionCookie[],
): Promise<boolean> {
  const redactor = new SecretRedactor();
  registerSessionSecrets(redactor, cookies);

  const session: ResolvedWebSession = {
    source: "file",
    cookies,
    cookieHeader: buildCookieHeader(cookies),
    xsrfToken: extractXsrfToken(cookies),
    hasAuthCookie: hasAuthCookie(cookies),
  };

  const httpClient = new DingTalkHttpClient({
    config: {
      ...resolveRuntimeConfig({}),
      alidocsBaseUrl: baseUrl.replace(/\/+$/, ""),
    },
    session,
    redactor,
  });

  try {
    await httpClient.probeLoginStatus();
    return true;
  } catch {
    return false;
  }
}

export class PlaywrightLoginProvider implements LoginProvider {
  public async login(context: LoginProviderContext): Promise<SessionCookie[]> {
    fs.mkdirSync(context.chromeProfileDir, { recursive: true, mode: 0o700 });

    const { chromium } = await import("playwright-core");
    context.onLog?.("正在拉起本机 Google Chrome，请在浏览器中完成钉钉扫码登录...");

    const browserContext = await chromium.launchPersistentContext(
      context.chromeProfileDir,
      {
        channel: "chrome",
        headless: false,
        viewport: null,
      },
    );

    let closed = false;
    browserContext.on("close", () => {
      closed = true;
    });

    try {
      const targetUrl = `${context.baseUrl}/`;
      const targetHost = new URL(targetUrl).hostname;
      const page = browserContext.pages()[0] ?? (await browserContext.newPage());
      await page.goto(targetUrl, { waitUntil: "domcontentloaded" });

      const deadline = Date.now() + context.timeoutMs;
      while (Date.now() < deadline) {
        if (closed) {
          throw new CliError(
            "AUTH_EXPIRED",
            "浏览器窗口已关闭，未完成钉钉网页版扫码登录。",
          );
        }

        let currentHost = "";
        try {
          currentHost = new URL(page.url()).hostname;
        } catch {
          currentHost = "";
        }

        const rawCookies = await browserContext.cookies([
          targetUrl,
          "https://dingtalk.com",
        ]);
        const normalizedCookies: SessionCookie[] = rawCookies
          .filter((c) => c.name && c.value)
          .map((c) => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            expires: c.expires,
            httpOnly: c.httpOnly,
            secure: c.secure,
            sameSite: c.sameSite,
          }));

        if (
          currentHost === targetHost &&
          hasAuthCookie(normalizedCookies) &&
          (await verifyLoginStatusViaHttp(context.baseUrl, normalizedCookies))
        ) {
          context.onLog?.("已检测到钉钉网页版登录成功，正在保存网页会话...");
          return normalizedCookies;
        }

        await sleep(POLL_INTERVAL_MS);
      }

      throw new CliError(
        "AUTH_EXPIRED",
        `等待钉钉扫码登录超时（${Math.round(context.timeoutMs / 1000)} 秒），请重试。`,
      );
    } finally {
      if (!closed) {
        await browserContext.close().catch(() => {
          // 忽略关闭浏览器时的非关键错误
        });
      }
    }
  }
}
