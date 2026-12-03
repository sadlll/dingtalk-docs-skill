/**
 * 全局凭据脱敏护栏：
 * 确保 Cookie 原文、XSRF token、accessToken 与 WebSocket token 绝不出现在 stdout、stderr、错误详情或堆栈中。
 */

const REDACTED = "<REDACTED>";

const SENSITIVE_KEY_PATTERN =
  /^(?:cookie|cookies|cookieheader|set-cookie|xsrf|xsrf-token|xsrftoken|x-xsrf-token|csrf|csrf-token|csrftoken|csrf_token|x-csrf-token|accesstoken|access_token|token|a-token|atoken|authorization|proxy-authorization|secret|password|doc_atoken|dingtalk_cookie)$/i;

const QUERY_TOKEN_PATTERN =
  /([?&](?:token|access_token|accessToken|cookie|xsrf|csrf|doc_atoken|auth|code|ticket)=)[^&\s"'<>]+/gi;

const JSON_SECRET_VALUE_PATTERN =
  /(\\?["'](?:doc_atoken|XSRF-TOKEN|x-xsrf-token|csrf_token|csrfToken|x-csrf-token|a-token|accessToken|access_token|cookie|set-cookie|authorization|DINGTALK_COOKIE)\\?["']\s*:\s*\\?["'])([^"'\\]+)(\\?["'])/gi;

const HEADER_OR_ASSIGNMENT_PATTERN =
  /\b(doc_atoken|XSRF-TOKEN|x-xsrf-token|csrf_token|csrfToken|x-csrf-token|a-token|accessToken|access_token|DINGTALK_COOKIE)\s*([:=])\s*([^\s;,"'{}<>]+)/gi;

const COOKIE_HEADER_LINE_PATTERN =
  /(\b(?:cookie|set-cookie|authorization)\s*:\s*)([^\r\n]+)/gi;

const BEARER_PATTERN = /(\bBearer\s+)[^\s"'<>]+/gi;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class SecretRedactor {
  private readonly secrets = new Set<string>();

  /**
   * 注册已知敏感明文值（如完整 Cookie 串、单个 Cookie 值、XSRF token、accessToken）
   */
  public registerSecret(value: string | undefined | null): void {
    if (!value) {
      return;
    }
    const trimmed = value.trim();
    // 过短字符串（< 4 字符）避免误伤普通文本，但关键凭据通常长度远大于此
    if (trimmed.length >= 4) {
      this.secrets.add(trimmed);
      try {
        const encoded = encodeURIComponent(trimmed);
        if (encoded !== trimmed && encoded.length >= 4) {
          this.secrets.add(encoded);
        }
      } catch {
        // 忽略非法编码字符
      }
      try {
        const decoded = decodeURIComponent(trimmed);
        if (decoded !== trimmed && decoded.length >= 4) {
          this.secrets.add(decoded);
        }
      } catch {
        // 忽略非 URL 编码字符
      }
    }
  }

  /**
   * 批量注册 Cookie 键值与整串 Cookie 头
   */
  public registerCookieHeader(rawCookieHeader: string | undefined | null): void {
    if (!rawCookieHeader) {
      return;
    }
    this.registerSecret(rawCookieHeader);
    const stripped = rawCookieHeader.trim().replace(/^cookie:\s*/i, "");
    this.registerSecret(stripped);
    for (const part of stripped.split(";")) {
      const idx = part.indexOf("=");
      if (idx === -1) {
        continue;
      }
      const value = part.slice(idx + 1).trim();
      this.registerSecret(value);
    }
  }

  /**
   * 对任意字符串执行深度脱敏
   */
  public redactString(input: string): string {
    let output = input;

    // 1. 优先替换已注册的精确敏感值（按长度降序，避免子串先替换破坏长串匹配）
    if (this.secrets.size > 0) {
      const sortedSecrets = [...this.secrets].sort((a, b) => b.length - a.length);
      for (const secret of sortedSecrets) {
        if (output.includes(secret)) {
          output = output.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED);
        }
      }
    }

    // 2. 替换 URL 查询参数中的敏感 token
    output = output.replace(QUERY_TOKEN_PATTERN, `$1${REDACTED}`);

    // 3. 替换 JSON 字符串字段中的敏感凭据
    output = output.replace(JSON_SECRET_VALUE_PATTERN, `$1${REDACTED}$3`);

    // 4. 替换显式 Cookie / Authorization Header 行
    output = output.replace(COOKIE_HEADER_LINE_PATTERN, `$1${REDACTED}`);

    // 5. 替换常见键值形式的凭据片段
    output = output.replace(HEADER_OR_ASSIGNMENT_PATTERN, `$1$2${REDACTED}`);

    // 6. 替换 Bearer 凭据
    output = output.replace(BEARER_PATTERN, `$1${REDACTED}`);

    return output;
  }

  /**
   * 先对充分长度窗口做脱敏再截断片段，防止凭据跨越截断边界导致部分明文泄露
   */
  public redactSnippet(rawText: string, maxLength = 200): string {
    const windowSize = Math.max(maxLength * 20, 4096);
    const redacted = this.redactString(rawText.slice(0, windowSize));
    return redacted.slice(0, maxLength);
  }

  /**
   * 递归脱敏任意结构化对象，确保输出到 stdout JSON 之前零敏感字段泄露
   */
  public redactValue<T>(value: T): T {
    if (value === null || value === undefined) {
      return value;
    }
    if (typeof value === "string") {
      return this.redactString(value) as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item)) as T;
    }
    if (typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
          result[key] = REDACTED;
        } else {
          result[key] = this.redactValue(val);
        }
      }
      return result as T;
    }
    return value;
  }

  /**
   * 提取安全重定向目标（仅保留协议 + 主机 + 路径，剔除查询参数与 fragment）
   */
  public sanitizeUrlForDisplay(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      return this.redactString(`${parsed.origin}${parsed.pathname}`);
    } catch {
      return this.redactString(rawUrl.split("?")[0] ?? rawUrl);
    }
  }
}
