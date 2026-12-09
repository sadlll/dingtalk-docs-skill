import {
  createDefaultContentAdapterRegistry,
  type ContentAdapterRegistry,
} from "../adapters/registry.js";
import { CliError } from "../cli/errors.js";
import type { DingTalkHttpClient } from "../transport/http-client.js";
import { isPlainObject } from "../utils/guards.js";
import { readDocumentNodeMetadata } from "./http-reader.js";

/**
 * 钉钉文字文档（adoc）纯 HTTP 重命名管线（ADR-0006）：
 * 与正文块级更新（doc update）及协同修订版本（Revision）完全解耦。
 *
 * 强制安全执行顺序：
 * 1. 本地标题规范化（trim）与 Fail-Fast 校验（零网络请求）
 * 2. 纯 HTTP 读取当前节点元数据与 adoc 类型门禁（不拉取协同 deltas）
 * 3. --expected-title 精确匹配 CAS 乐观锁校验（优先于 --dry-run、No-op 与 --yes）
 * 4. --dry-run 预览返回（零远端写请求）
 * 5. 同名幂等 No-op（oldTitle === newTitle 直接返回 applied: false, unchanged: true，免 --yes）
 * 6. --yes 确认门禁（缺失返回 CONFIRMATION_REQUIRED）
 * 7. 纯 HTTP 提交重命名：PUT /core/api/document/rename
 * 8. 写后纯 HTTP 回读核验：title === newTitle，不一致报 WRITE_VERIFICATION_FAILED
 */

/** 钉钉服务端实测文档标题上限（docs/doc-rename-http-protocol.md） */
export const MAX_DOCUMENT_TITLE_LENGTH = 255;

// 禁止 \r / \n / \t 及所有 ASCII 控制字符（0x00–0x1F、0x7F）
// eslint-disable-next-line no-control-regex
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control character validation
export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const AUTH_OR_PERMISSION_ERROR_CODES = new Set(["307", "401", "403"]);
const AUTH_OR_PERMISSION_ERROR_MSG_PATTERN =
  /P_TOKEN_|P_AUTH_|NO_PERMISSION|PERMISSION_DENIED|FORBIDDEN|UNAUTHORIZED|无权|没有权限/i;
const NAMING_VALIDATION_ERROR_CODES = new Set(["003", "1311"]);

export interface ExecuteDocumentRenameOptions {
  nodeId: string;
  newTitle: string;
  expectedTitle?: string;
  dryRun: boolean;
  yes: boolean;
  httpClient: DingTalkHttpClient;
  adapterRegistry?: ContentAdapterRegistry;
}

export interface ExecuteDocumentRenameResult {
  nodeId: string;
  transport: "http";
  data: Record<string, unknown>;
}

interface RenameApiPayload {
  isSuccess?: boolean;
  status?: number;
  errorCode?: string;
  errorMsg?: string;
  code?: string;
  message?: string;
}

/**
 * 规范化并本地 Fail-Fast 校验文档标题（可在加载网页会话前调用，实现零网络拦截）。
 */
export function validateAndNormalizeDocumentTitle(
  rawTitle: string | undefined,
): string {
  if (rawTitle === undefined) {
    throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --title <newTitle>。", {
      flag: "--title",
    });
  }

  // 在 trim() 前拦截控制字符，避免末尾 \n / \r / \t 被静默裁剪放行
  if (CONTROL_CHAR_PATTERN.test(rawTitle)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "文档标题（--title）不能包含换行符、制表符或其他 ASCII 控制字符。",
      { flag: "--title" },
    );
  }

  const normalized = rawTitle.trim();
  if (normalized.length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "文档标题（--title）不能为空或仅包含空白字符。",
      { flag: "--title" },
    );
  }

  if (normalized.length > MAX_DOCUMENT_TITLE_LENGTH) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `文档标题（--title）长度不能超过 ${MAX_DOCUMENT_TITLE_LENGTH} 个字符，当前为 ${normalized.length}。`,
      {
        flag: "--title",
        length: normalized.length,
        maxLength: MAX_DOCUMENT_TITLE_LENGTH,
      },
    );
  }

  return normalized;
}

function isNamingValidationRejection(
  errorCode: string,
  errorMsg: string,
): boolean {
  if (NAMING_VALIDATION_ERROR_CODES.has(errorCode)) {
    return true;
  }
  return /B_DOC_NAME_|outOfSizeLimit|invalid\s+(?:document\s+)?name|(?:document\s+)?name\s+.*(?:invalid|illegal|too long|empty|forbidden)/i.test(
    errorMsg,
  );
}

function isAuthOrPermissionDenial(
  payload: RenameApiPayload,
  errorCode: string,
  errorMsg: string,
): boolean {
  if (payload.isSuccess === true) {
    return false;
  }
  if (
    payload.status === 401 ||
    payload.status === 403 ||
    AUTH_OR_PERMISSION_ERROR_CODES.has(errorCode)
  ) {
    return true;
  }
  if (isNamingValidationRejection(errorCode, errorMsg)) {
    return false;
  }
  return AUTH_OR_PERMISSION_ERROR_MSG_PATTERN.test(errorMsg);
}

async function submitDocumentRenameHttp(params: {
  httpClient: DingTalkHttpClient;
  nodeId: string;
  dentryKey: string;
  docKey: string;
  newTitle: string;
}): Promise<void> {
  const { httpClient, nodeId, dentryKey, docKey, newTitle } = params;
  const url = `${httpClient.config.alidocsBaseUrl}/core/api/document/rename`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/plain, */*",
    origin: httpClient.config.alidocsBaseUrl,
    referer: `${httpClient.config.alidocsBaseUrl}/i/nodes/${encodeURIComponent(nodeId)}`,
    "a-dentry-key": dentryKey,
    ...(docKey ? { "a-doc-key": docKey } : {}),
    source_doc_app: "doc",
  };

  const response = await httpClient.request(url, {
    method: "PUT",
    headers,
    body: JSON.stringify({ name: newTitle }),
    includeXsrf: true,
  });

  httpClient.assertAuthenticatedResponse(response);

  const rawText = await response.text();
  if (response.status === 404) {
    throw new CliError(
      "TARGET_NOT_FOUND",
      `未找到目标文档节点（${nodeId}），请确认节点存在且当前账号有权访问。`,
      {
        nodeId,
        httpStatus: response.status,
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
        "网页会话已失效，重命名接口返回登录页，请执行 dtdoc auth login 重新登录。",
        {
          source: httpClient.session.source,
          httpStatus: response.status,
        },
      );
    }
    throw new CliError(
      "PROTOCOL_ERROR",
      `重命名接口返回非 JSON 响应（HTTP ${response.status}）。`,
      {
        nodeId,
        httpStatus: response.status,
        bodySnippet: httpClient.redactor.redactSnippet(rawText, 200),
      },
    );
  }

  if (!isPlainObject(parsed)) {
    throw new CliError("PROTOCOL_ERROR", "重命名接口返回结构不符合预期。", {
      nodeId,
      httpStatus: response.status,
    });
  }

  const payload = parsed as RenameApiPayload;
  const errorCode =
    typeof payload.errorCode === "string"
      ? payload.errorCode
      : typeof payload.code === "string"
        ? payload.code
        : "";
  const rawErrorMsg =
    typeof payload.errorMsg === "string"
      ? payload.errorMsg
      : typeof payload.message === "string"
        ? payload.message
        : "";
  const safeErrorMsg = httpClient.redactor.redactString(rawErrorMsg);

  if (isAuthOrPermissionDenial(payload, errorCode, rawErrorMsg)) {
    throw new CliError(
      "AUTH_EXPIRED",
      "网页会话已失效或无权修改该文档标题，请执行 dtdoc auth login 重新登录。",
      {
        source: httpClient.session.source,
        httpStatus: payload.status ?? response.status,
        ...(errorCode ? { serverErrorCode: errorCode } : {}),
      },
    );
  }

  if (
    payload.isSuccess === false &&
    isNamingValidationRejection(errorCode, rawErrorMsg)
  ) {
    const reason = safeErrorMsg || errorCode || "naming validation failed";
    throw new CliError(
      "INVALID_ARGUMENT",
      `服务端拒绝该文档标题：${reason}`,
      {
        nodeId,
        ...(errorCode ? { serverErrorCode: errorCode } : {}),
        reason,
      },
    );
  }

  const failedStatus =
    response.status !== 200 ||
    (typeof payload.status === "number" && payload.status !== 200);
  if (failedStatus || payload.isSuccess === false) {
    const reason = safeErrorMsg || errorCode || `HTTP ${response.status}`;
    throw new CliError(
      "PROTOCOL_ERROR",
      `文档重命名请求失败：${reason}`,
      {
        nodeId,
        httpStatus: response.status,
        ...(typeof payload.status === "number"
          ? { status: payload.status }
          : {}),
        ...(errorCode ? { serverErrorCode: errorCode } : {}),
        ...(safeErrorMsg ? { reason: safeErrorMsg } : {}),
        bodySnippet: httpClient.redactor.redactSnippet(rawText, 200),
      },
    );
  }
}

export async function executeDocumentRename(
  options: ExecuteDocumentRenameOptions,
): Promise<ExecuteDocumentRenameResult> {
  const { nodeId, expectedTitle, dryRun, yes, httpClient, adapterRegistry } =
    options;

  // 1. 本地标题规范化与 Fail-Fast 校验
  const normalizedTitle = validateAndNormalizeDocumentTitle(options.newTitle);

  // 2. 纯 HTTP 读取当前节点元数据与 adoc 类型门禁
  const resolvedAdapterRegistry =
    adapterRegistry ?? createDefaultContentAdapterRegistry();
  const current = await readDocumentNodeMetadata({
    nodeId,
    httpClient,
    registry: resolvedAdapterRegistry,
  });
  const currentTitle = current.title;

  // 3. --expected-title 精确匹配 CAS 乐观锁校验（严格优先于 --dry-run、No-op 与 --yes）
  if (expectedTitle !== undefined && currentTitle !== expectedTitle) {
    throw new CliError(
      "REVISION_CONFLICT",
      `文档标题乐观锁冲突：预期标题为 "${expectedTitle}"，服务端当前为 "${currentTitle}"。`,
      {
        nodeId: current.nodeId,
        expectedTitle,
        currentTitle,
      },
    );
  }

  const unchanged = currentTitle === normalizedTitle;
  const expectedTitleField =
    expectedTitle !== undefined ? { expectedTitle } : {};

  // 4. --dry-run 预览返回
  if (dryRun) {
    return {
      nodeId: current.nodeId,
      transport: "http",
      data: {
        dryRun: true,
        applied: false,
        unchanged,
        oldTitle: currentTitle,
        newTitle: normalizedTitle,
        ...expectedTitleField,
      },
    };
  }

  // 5. 同名幂等 No-op（零写请求，且不触发 CONFIRMATION_REQUIRED）
  if (unchanged) {
    return {
      nodeId: current.nodeId,
      transport: "http",
      data: {
        dryRun: false,
        applied: false,
        unchanged: true,
        oldTitle: currentTitle,
        newTitle: normalizedTitle,
        ...expectedTitleField,
      },
    };
  }

  // 6. --yes 确认门禁
  if (!yes) {
    throw new CliError(
      "CONFIRMATION_REQUIRED",
      "修改文档标题需要显式确认：请先使用 --dry-run 预览变更计划，确认无误后传入 --yes 执行写入。",
      {
        nodeId: current.nodeId,
        oldTitle: currentTitle,
        newTitle: normalizedTitle,
        unchanged: false,
      },
    );
  }

  // 7. 纯 HTTP 提交重命名
  await submitDocumentRenameHttp({
    httpClient,
    nodeId: current.nodeId,
    dentryKey: current.dentryKey,
    docKey: current.docKey,
    newTitle: normalizedTitle,
  });

  // 8. 写后纯 HTTP 回读核验
  const readBack = await readDocumentNodeMetadata({
    nodeId: current.nodeId,
    httpClient,
    registry: resolvedAdapterRegistry,
  });

  if (readBack.title !== normalizedTitle) {
    throw new CliError(
      "WRITE_VERIFICATION_FAILED",
      `写后纯 HTTP 回读核验失败：预期标题为 "${normalizedTitle}"，实际回读为 "${readBack.title}"。`,
      {
        nodeId: current.nodeId,
        oldTitle: currentTitle,
        expectedNewTitle: normalizedTitle,
        readBackTitle: readBack.title,
      },
    );
  }

  return {
    nodeId: current.nodeId,
    transport: "http",
    data: {
      dryRun: false,
      applied: true,
      unchanged: false,
      oldTitle: currentTitle,
      newTitle: normalizedTitle,
      ...expectedTitleField,
      verified: true,
      verification: {
        readBackTitle: readBack.title,
        readBackTransport: "http",
      },
    },
  };
}
