/**
 * 全局凭据脱敏护栏：
 * 确保 Cookie 原文、XSRF token、accessToken 与 WebSocket token 绝不出现在 stdout、stderr、错误详情或堆栈中。
 */

const REDACTED = "<REDACTED>";

const SENSITIVE_KEY_PATTERN =
  /^(?:cookie|cookies|cookieheader|set-cookie|xsrf|xsrf-token|xsrftoken|x-xsrf-token|csrf|csrf-token|csrftoken|csrf_token|x-csrf-token|accesstoken|access_token|token|a-token|atoken|x:a_token|authorization|proxy-authorization|secret|password|doc_atoken|dingtalk_cookie|accesskeyid|access_key_id|accesskeysecret|access_key_secret|securitytoken|security_token|x-oss-security-token|x-oss-callback|x-oss-callback-var|uploadurl|upload_url)$/i;

const QUERY_TOKEN_PATTERN =
  /([?&](?:token|access_token|accessToken|cookie|xsrf|csrf|doc_atoken|auth|code|ticket)=)[^&\s"'<>]+/gi;

const JSON_SECRET_VALUE_PATTERN =
  /(\\?["'](?:doc_atoken|XSRF-TOKEN|x-xsrf-token|csrf_token|csrfToken|x-csrf-token|a-token|x:a_token|accessToken|access_token|accessKeyId|accessKeySecret|securityToken|x-oss-security-token|x-oss-callback|x-oss-callback-var|uploadUrl|cookie|set-cookie|authorization|DINGTALK_COOKIE)\\?["']\s*:\s*\\?["'])([^"'\\]+)(\\?["'])/gi;

const HEADER_OR_ASSIGNMENT_PATTERN =
  /\b(doc_atoken|XSRF-TOKEN|x-xsrf-token|csrf_token|csrfToken|x-csrf-token|a-token|x:a_token|accessToken|access_token|accessKeyId|accessKeySecret|securityToken|x-oss-security-token|x-oss-callback|x-oss-callback-var|uploadUrl|DINGTALK_COOKIE)\s*([:=])\s*([^\s;,"'{}<>]+)/gi;

const COOKIE_HEADER_LINE_PATTERN =
  /(\b(?:cookie|set-cookie|authorization)\s*:\s*)([^\r\n]+)/gi;

const BEARER_PATTERN = /(\bBearer\s+)[^\s"'<>]+/gi;

/**
 * 匹配高敏 Cookie 名称（凭据/令牌/会话类），避免误将布尔开关或语言偏好当作独立敏感值。
 */
const SENSITIVE_COOKIE_NAME_PATTERN =
  /(?:doc_atoken|xsrf|csrf|atoken|utoken|token|session|auth|sid|ticket|secret|passport|cookie|cna|jwt|sso|(?:^|[_-])key(?:$|[_-]))/i;

/**
 * 绝不应作为独立脱敏字面量注册的普通值（布尔值、空值、小整数、常见语言/开关标志），
 * 防止误伤 JSON 布尔语法或正常文档/响应文本。
 */
const NON_SECRET_LITERAL_PATTERN =
  /^(?:true|false|null|undefined|yes|no|on|off|none|-?\d{1,6}|[a-z]{2,3}(?:[-_][a-zA-Z]{2,4})?)$/i;

export interface CookieNameValue {
  name: string;
  value: string;
}

export function isNonSecretLiteral(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 4) {
    return true;
  }
  return NON_SECRET_LITERAL_PATTERN.test(trimmed);
}

export function isSensitiveCookieName(name: string): boolean {
  return SENSITIVE_COOKIE_NAME_PATTERN.test(name.trim());
}

export function looksLikeOpaqueSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 16 || /\s/.test(trimmed) || isNonSecretLiteral(trimmed)) {
    return false;
  }
  // 具备高熵令牌特征（至少同时含字母与数字，或包含典型 token 分隔符）
  const hasLetter = /[a-zA-Z]/.test(trimmed);
  const hasDigit = /\d/.test(trimmed);
  const hasTokenPunct = /[.=+/_-]/.test(trimmed);
  return (hasLetter && hasDigit) || (hasLetter && hasTokenPunct && trimmed.length >= 20);
}

/**
 * 从 Cookie 列表与可选原始 Cookie 头中提取应参与脱敏/泄露检测的敏感字面量：
 * - 始终包含完整 Cookie 串；
 * - 对敏感 Cookie 名或高熵令牌值注册 `name=value` 与独立值；
 * - 绝不将布尔值（true/false）、null、小整数或短非敏感标志（如 zh-CN）注册为独立字面量。
 */
export function extractSensitiveCookieValues(
  cookies: readonly CookieNameValue[],
  rawCookieHeader?: string,
): string[] {
  const secrets = new Set<string>();

  const addIfUsable = (candidate: string | undefined): void => {
    if (!candidate) {
      return;
    }
    const trimmed = candidate.trim();
    if (trimmed.length >= 4 && !isNonSecretLiteral(trimmed)) {
      secrets.add(trimmed);
    }
  };

  if (rawCookieHeader) {
    const trimmedRaw = rawCookieHeader.trim();
    const strippedRaw = trimmedRaw.replace(/^cookie:\s*/i, "").trim();
    addIfUsable(trimmedRaw);
    addIfUsable(strippedRaw);
  }

  const combined = cookies
    .filter((c) => c.name.trim().length > 0 && c.value.length > 0)
    .map((c) => `${c.name.trim()}=${c.value}`)
    .join("; ");
  addIfUsable(combined);

  for (const cookie of cookies) {
    const name = cookie.name.trim();
    const value = cookie.value.trim();
    if (!name || !value) {
      continue;
    }
    const sensitiveName = isSensitiveCookieName(name);
    const opaqueValue = !sensitiveName && looksLikeOpaqueSecretValue(value);
    if (sensitiveName || opaqueValue) {
      addIfUsable(`${name}=${value}`);
      if (!isNonSecretLiteral(value)) {
        secrets.add(value);
      }
    }
  }

  return [...secrets];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class SecretRedactor {
  private readonly secrets = new Set<string>();

  /**
   * 注册已知敏感明文值（如完整 Cookie 串、敏感 Cookie 值、XSRF token、accessToken）
   */
  public registerSecret(value: string | undefined | null): void {
    if (!value) {
      return;
    }
    const trimmed = value.trim();
    // 过短或明显非敏感字面量（如 true/false/null/小整数）禁止注册为独立脱敏词，避免破坏文本或 JSON
    if (trimmed.length >= 4 && !isNonSecretLiteral(trimmed)) {
      this.secrets.add(trimmed);
      try {
        const encoded = encodeURIComponent(trimmed);
        if (encoded !== trimmed && encoded.length >= 4 && !isNonSecretLiteral(encoded)) {
          this.secrets.add(encoded);
        }
      } catch {
        // 忽略非法编码字符
      }
      try {
        const decoded = decodeURIComponent(trimmed);
        if (decoded !== trimmed && decoded.length >= 4 && !isNonSecretLiteral(decoded)) {
          this.secrets.add(decoded);
        }
      } catch {
        // 忽略非 URL 编码字符
      }
    }
  }

  /**
   * 批量注册整串 Cookie 头及其中属于敏感凭据的键值对
   */
  public registerCookieHeader(rawCookieHeader: string | undefined | null): void {
    if (!rawCookieHeader) {
      return;
    }
    const stripped = rawCookieHeader.trim().replace(/^cookie:\s*/i, "");
    const cookies: CookieNameValue[] = [];
    for (const part of stripped.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) {
        continue;
      }
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (name && value) {
        cookies.push({ name, value });
      }
    }
    for (const secret of extractSensitiveCookieValues(cookies, rawCookieHeader)) {
      this.registerSecret(secret);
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
