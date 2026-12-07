import type { ResolvedWebSession } from "../auth/types.js";
import { CliError } from "../cli/errors.js";
import type { RuntimeConfig } from "../config/runtime.js";
import type { SecretRedactor } from "../security/redaction.js";

/**
 * 可复用的钉钉网页版纯 HTTP 客户端：
 * - 统一注入 Cookie、XSRF-TOKEN 与浏览器 User-Agent；
 * - 默认使用 redirect: "manual" 准确捕获 302 跳转登录页；
 * - 所有错误信息经 SecretRedactor 脱敏后抛出标准 CliError。
 */

export const CHROME_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";

export interface DingTalkHttpClientOptions {
  config: RuntimeConfig;
  session: ResolvedWebSession;
  redactor: SecretRedactor;
  fetchImpl?: typeof fetch;
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  includeXsrf?: boolean;
}

export interface RawHttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
}

export interface AuthProbeResult {
  authenticated: true;
  httpStatus: number;
}

export class DingTalkHttpClient {
  public readonly config: RuntimeConfig;
  public readonly session: ResolvedWebSession;
  public readonly redactor: SecretRedactor;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DingTalkHttpClientOptions) {
    this.config = options.config;
    this.session = options.session;
    this.redactor = options.redactor;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public async request(
    url: string,
    options: HttpRequestOptions = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      cookie: this.session.cookieHeader,
      "user-agent": CHROME_USER_AGENT,
      ...(options.headers ?? {}),
    };

    if (options.includeXsrf !== false && this.session.xsrfToken) {
      headers["x-xsrf-token"] = headers["x-xsrf-token"] ?? this.session.xsrfToken;
    }

    try {
      return await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        body: options.body,
        redirect: "manual",
      });
    } catch (err) {
      const reason = this.redactor.redactString(
        err instanceof Error ? err.message : String(err),
      );
      throw new CliError(
        "PROTOCOL_ERROR",
        `请求钉钉远端服务失败：${reason}`,
        {
          target: this.redactor.sanitizeUrlForDisplay(url),
        },
      );
    }
  }

  /**
   * 发起不附带钉钉网页会话 Cookie / XSRF 头的原始 HTTP 请求（用于 Aliyun OSS 二进制直传等外部端点），
   * 保持统一 fetchImpl 注入与 SecretRedactor 错误脱敏。
   */
  public async requestRaw(
    url: string,
    options: RawHttpRequestOptions = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "user-agent": CHROME_USER_AGENT,
      ...(options.headers ?? {}),
    };
    const body =
      options.body instanceof Uint8Array
        ? new Uint8Array(
            options.body.buffer,
            options.body.byteOffset,
            options.body.byteLength,
          )
        : options.body;

    try {
      return await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        body,
        redirect: "manual",
      });
    } catch (err) {
      const reason = this.redactor.redactString(
        err instanceof Error ? err.message : String(err),
      );
      throw new CliError(
        "PROTOCOL_ERROR",
        `请求远端媒体上传服务失败：${reason}`,
        {
          target: this.redactor.sanitizeUrlForDisplay(url),
        },
      );
    }
  }

  /**
   * 校验响应是否因认证失效被 302 跳转登录页或返回 401/403
   */
  public assertAuthenticatedResponse(response: Response): void {
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "";
      throw new CliError(
        "AUTH_EXPIRED",
        "网页会话已失效，远端重定向至登录页，请执行 dtdoc auth login 重新登录。",
        {
          source: this.session.source,
          httpStatus: response.status,
          ...(location
            ? { redirectTarget: this.redactor.sanitizeUrlForDisplay(location) }
            : {}),
        },
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new CliError(
        "AUTH_EXPIRED",
        "网页会话已失效或无权限访问，请执行 dtdoc auth login 重新登录。",
        {
          source: this.session.source,
          httpStatus: response.status,
        },
      );
    }
  }

  /**
   * 轻量网页会话探活：GET /i/api/login/status
   */
  public async probeLoginStatus(): Promise<AuthProbeResult> {
    const url = `${this.config.alidocsBaseUrl}/i/api/login/status`;
    const response = await this.request(url, {
      method: "GET",
      headers: {
        accept: "application/json, text/plain, */*",
        referer: `${this.config.alidocsBaseUrl}/`,
      },
      includeXsrf: true,
    });

    this.assertAuthenticatedResponse(response);

    const rawText = await response.text();
    if (response.status !== 200) {
      throw new CliError(
        "PROTOCOL_ERROR",
        `远端登录状态探针返回异常状态码（HTTP ${response.status}）。`,
        {
          httpStatus: response.status,
          bodySnippet: this.redactor.redactSnippet(rawText, 200),
        },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (/login\.dingtalk\.com|<html/i.test(rawText)) {
        throw new CliError(
          "AUTH_EXPIRED",
          "网页会话已失效，远端返回登录页，请执行 dtdoc auth login 重新登录。",
          {
            source: this.session.source,
            httpStatus: response.status,
          },
        );
      }
      throw new CliError(
        "PROTOCOL_ERROR",
        "远端登录状态探针返回非 JSON 响应。",
        {
          httpStatus: response.status,
          bodySnippet: this.redactor.redactSnippet(rawText, 200),
        },
      );
    }

    const payload = parsed as {
      status?: number;
      isSuccess?: boolean;
      data?: { isLogin?: boolean };
    };

    if (payload?.isSuccess === true && payload?.data?.isLogin === true) {
      return {
        authenticated: true,
        httpStatus: response.status,
      };
    }

    if (
      payload?.data?.isLogin === false ||
      payload?.isSuccess === false ||
      payload?.status === 401 ||
      payload?.status === 403
    ) {
      throw new CliError(
        "AUTH_EXPIRED",
        "网页会话已失效或尚未登录，请执行 dtdoc auth login 重新登录。",
        {
          source: this.session.source,
          httpStatus: response.status,
          isLogin: false,
        },
      );
    }

    throw new CliError(
      "PROTOCOL_ERROR",
      "远端登录状态探针响应结构不符合预期。",
      {
        httpStatus: response.status,
      },
    );
  }
}
