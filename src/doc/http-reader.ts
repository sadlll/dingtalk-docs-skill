import {
  ContentAdapterRegistry,
  createDefaultContentAdapterRegistry,
} from "../adapters/registry.js";
import type {
  AlidocsPackage,
  AlidocsPackagePart,
  ContentAdapter,
  JsonMlElement,
  NormalizedDocument,
  RawDeltaEntry,
} from "../adapters/types.js";
import { CliError } from "../cli/errors.js";
import type { DingTalkHttpClient } from "../transport/http-client.js";
import { isPlainObject } from "../utils/guards.js";
import { foldDocumentDeltas } from "./delta-folder.js";

/**
 * 纯 HTTP 文档节点读取链路（ADR-0001）：
 * 1. GET /i/nodes/<nodeId> -> 校验会话有效性并提取 dentryKey / docKey
 * 2. POST /api/document/data -> 获取 accessToken（立即注册脱敏）、fileMetaInfo、checkpoint 与 inline deltas
 * 3. GET /api/collab/v2/getDeltasWithVersion -> 拉取未合并增量，折叠后得到最新权威修订版本（Revision）与规范化文档模型
 */

const COLLAB_DELTA_LIMIT = 500;
const MAX_COLLAB_PAGES = 20;

export interface ReadDocumentNodeOptions {
  nodeId: string;
  httpClient: DingTalkHttpClient;
  registry?: ContentAdapterRegistry;
}

export type DocumentAbilities = Record<string, unknown>;

export interface ReadDocumentNodeMetadataResult {
  nodeId: string;
  dentryKey: string;
  docKey: string;
  title: string;
  baseVersion: number;
  gmtModified?: number;
  abilities?: DocumentAbilities;
  rawContentType: string;
  /** 仅用于同进程下游协同链路，已注册至 SecretRedactor，绝不序列化至 CLI stdout */
  accessToken: string;
  /** 本次解析命中的内容适配器，绝不序列化至 CLI stdout */
  adapter: ContentAdapter;
}

export interface ReadDocumentNodeResult {
  nodeId: string;
  dentryKey: string;
  docKey: string;
  title: string;
  revision: number;
  baseVersion: number;
  appliedDeltaCount: number;
  gmtModified?: number;
  /** 仅用于同进程下游 WebSocket 写入建连，已注册至 SecretRedactor，绝不序列化至 CLI stdout */
  accessToken: string;
  /** 本次解析命中的内容适配器，供下游写入管线按内容类型调度更新规划，绝不序列化至 CLI stdout */
  adapter: ContentAdapter;
  document: NormalizedDocument;
}

function extractStringFieldFromHtml(
  html: string,
  fieldName: string,
): string | undefined {
  const unescaped = new RegExp(`"${fieldName}"\\s*:\\s*"([^"]+)"`).exec(html);
  if (unescaped?.[1]) {
    return unescaped[1];
  }
  const escaped = new RegExp(
    `\\\\"${fieldName}\\\\"\\s*:\\s*\\\\"([^\\\\"]+)\\\\"`,
  ).exec(html);
  if (escaped?.[1]) {
    return escaped[1];
  }
  return undefined;
}

async function fetchNodeHtmlKeys(
  httpClient: DingTalkHttpClient,
  nodeId: string,
): Promise<{ dentryKey: string; docKey?: string; htmlContentType?: string }> {
  const url = `${httpClient.config.alidocsBaseUrl}/i/nodes/${encodeURIComponent(nodeId)}`;
  const response = await httpClient.request(url, {
    method: "GET",
    headers: {
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    includeXsrf: false,
  });

  httpClient.assertAuthenticatedResponse(response);

  const html = await response.text();
  if (response.status === 404) {
    throw new CliError(
      "TARGET_NOT_FOUND",
      `未找到文档节点：${nodeId}，请检查链接或确认当前账号拥有访问权限。`,
      { nodeId, httpStatus: response.status },
    );
  }
  if (response.status !== 200) {
    throw new CliError(
      "PROTOCOL_ERROR",
      `拉取文档节点页面失败（HTTP ${response.status}）。`,
      {
        nodeId,
        httpStatus: response.status,
        bodySnippet: httpClient.redactor.redactSnippet(html, 200),
      },
    );
  }

  const dentryKey = extractStringFieldFromHtml(html, "dentryKey");
  const docKey = extractStringFieldFromHtml(html, "docKey");
  const htmlContentType =
    extractStringFieldFromHtml(html, "contentType") ??
    extractStringFieldFromHtml(html, "extension");

  if (
    !dentryKey &&
    !docKey &&
    /login\.dingtalk\.com\/oauth2|login\.dingtalk\.com\/login/i.test(html)
  ) {
    throw new CliError(
      "AUTH_EXPIRED",
      "网页会话已失效，节点页面返回登录引导，请执行 dtdoc auth login 重新登录。",
      {
        source: httpClient.session.source,
        httpStatus: response.status,
      },
    );
  }

  return {
    dentryKey: dentryKey ?? nodeId,
    docKey,
    htmlContentType,
  };
}

interface DocumentDataPayload {
  status?: number;
  isSuccess?: boolean;
  code?: string;
  message?: string;
  data?: {
    accessToken?: string;
    documentContent?: {
      checkpoint?: {
        baseVersion?: number;
        content?: unknown;
      };
      deltas?: {
        limit?: number;
        list?: RawDeltaEntry[];
      };
    };
    fileMetaInfo?: {
      name?: string;
      fileKey?: string;
      docKey?: string;
      dentryUuid?: string;
      type?: number;
      gmtModified?: number;
      contentType?: string;
      extension?: string;
      abilities?: DocumentAbilities;
    };
    userInfo?: {
      accessToken?: string;
    };
  };
}

async function fetchDocumentData(
  httpClient: DingTalkHttpClient,
  nodeId: string,
  dentryKey: string,
): Promise<DocumentDataPayload> {
  const url = `${httpClient.config.alidocsBaseUrl}/api/document/data`;
  const response = await httpClient.request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/plain, */*",
      origin: httpClient.config.alidocsBaseUrl,
      referer: `${httpClient.config.alidocsBaseUrl}/i/nodes/${encodeURIComponent(nodeId)}`,
      "a-dentry-key": dentryKey,
      source_doc_app: "doc",
    },
    body: JSON.stringify({ fetchBody: true }),
    includeXsrf: true,
  });

  httpClient.assertAuthenticatedResponse(response);

  const rawText = await response.text();
  if (response.status === 404) {
    throw new CliError(
      "TARGET_NOT_FOUND",
      `未找到文档节点数据（dentryKey=${dentryKey}）。`,
      { nodeId, httpStatus: response.status },
    );
  }
  if (response.status !== 200) {
    throw new CliError(
      "PROTOCOL_ERROR",
      `获取文档内容数据失败（HTTP ${response.status}）。`,
      {
        nodeId,
        httpStatus: response.status,
        bodySnippet: httpClient.redactor.redactSnippet(rawText, 200),
      },
    );
  }

  let parsed: DocumentDataPayload;
  try {
    parsed = JSON.parse(rawText) as DocumentDataPayload;
  } catch {
    if (/login\.dingtalk\.com|<html/i.test(rawText)) {
      throw new CliError(
        "AUTH_EXPIRED",
        "网页会话已失效，文档接口返回登录页，请执行 dtdoc auth login 重新登录。",
        { source: httpClient.session.source, httpStatus: response.status },
      );
    }
    throw new CliError("PROTOCOL_ERROR", "文档数据接口返回非 JSON 响应。", {
      nodeId,
      httpStatus: response.status,
      bodySnippet: httpClient.redactor.redactSnippet(rawText, 200),
    });
  }

  if (parsed.status === 401 || parsed.status === 403) {
    throw new CliError(
      "AUTH_EXPIRED",
      "网页会话已失效或无权限访问该文档节点，请执行 dtdoc auth login 重新登录。",
      { source: httpClient.session.source, httpStatus: parsed.status },
    );
  }

  if (parsed.isSuccess === false || !parsed.data) {
    throw new CliError(
      "PROTOCOL_ERROR",
      `文档数据接口返回业务失败：${httpClient.redactor.redactString(parsed.message ?? "unknown error")}`,
      {
        nodeId,
        status: parsed.status,
        code: parsed.code,
      },
    );
  }

  return parsed;
}

interface CollabDeltasPayload {
  status?: number;
  isSuccess?: boolean;
  message?: string;
  data?: {
    limit?: number;
    list?: RawDeltaEntry[];
  };
}

async function fetchCollabDeltas(
  httpClient: DingTalkHttpClient,
  params: {
    baseVersion: number;
    accessToken: string;
    docKey: string;
  },
): Promise<RawDeltaEntry[]> {
  if (!params.accessToken || !params.docKey) {
    return [];
  }

  const collected: RawDeltaEntry[] = [];
  let cursorVersion = params.baseVersion;

  for (let page = 0; page < MAX_COLLAB_PAGES; page += 1) {
    const url = `${httpClient.config.collabBaseUrl}/api/collab/v2/getDeltasWithVersion?version=${encodeURIComponent(String(cursorVersion))}&limit=${COLLAB_DELTA_LIMIT}`;
    const response = await httpClient.request(url, {
      method: "GET",
      headers: {
        "a-token": params.accessToken,
        "a-doc-key": params.docKey,
        "a-host-doc-key": "",
        accept: "application/json, text/plain, */*",
        referer: `${httpClient.config.alidocsBaseUrl}/`,
      },
      includeXsrf: true,
    });

    httpClient.assertAuthenticatedResponse(response);

    const rawText = await response.text();
    if (response.status !== 200) {
      throw new CliError(
        "PROTOCOL_ERROR",
        `拉取协同增量失败（HTTP ${response.status}）。`,
        {
          httpStatus: response.status,
          bodySnippet: httpClient.redactor.redactSnippet(rawText, 200),
        },
      );
    }

    let parsed: CollabDeltasPayload;
    try {
      parsed = JSON.parse(rawText) as CollabDeltasPayload;
    } catch {
      throw new CliError("PROTOCOL_ERROR", "协同增量接口返回非 JSON 响应。", {
        httpStatus: response.status,
        bodySnippet: httpClient.redactor.redactSnippet(rawText, 200),
      });
    }

    if (parsed.status === 401 || parsed.status === 403) {
      throw new CliError(
        "AUTH_EXPIRED",
        "协同会话令牌已失效，请重新执行 dtdoc auth login。",
        { source: httpClient.session.source, httpStatus: parsed.status },
      );
    }

    if (parsed.isSuccess === false) {
      throw new CliError(
        "PROTOCOL_ERROR",
        `协同增量接口返回失败：${httpClient.redactor.redactString(parsed.message ?? "unknown error")}`,
        { status: parsed.status },
      );
    }

    const list = Array.isArray(parsed.data?.list) ? parsed.data.list : [];
    collected.push(...list);

    if (list.length < COLLAB_DELTA_LIMIT) {
      break;
    }

    const nextMax = list.reduce(
      (max, item) =>
        typeof item?.version === "number" ? Math.max(max, item.version) : max,
      cursorVersion,
    );
    if (nextMax <= cursorVersion) {
      break;
    }
    cursorVersion = nextMax;
  }

  return collected;
}

function parseCheckpointPackage(rawContent: unknown): AlidocsPackage {
  if (typeof rawContent === "string") {
    try {
      const parsed = JSON.parse(rawContent) as unknown;
      if (isPlainObject(parsed)) {
        return parsed as AlidocsPackage;
      }
    } catch {
      throw new CliError(
        "PROTOCOL_ERROR",
        "无法解析文档 checkpoint.content JSON 结构。",
      );
    }
  }
  if (isPlainObject(rawContent)) {
    return rawContent as AlidocsPackage;
  }
  throw new CliError("PROTOCOL_ERROR", "文档响应缺少有效的 checkpoint.content。");
}

const EXPLICIT_NON_ADOC_TYPE_PATTERN =
  /^(?:application\/x-alidocs-(?!word$|package$).+|axls|able|amind|adraw|appt|aslide|aform|spreadsheet|sheet|mindmap|mind|whiteboard|board|bitable|slide|slides|ppt|pptx|xls|xlsx|pdf|draw)$/i;

const KNOWN_ADOC_HINT_PATTERN =
  /^(?:adoc|alidoc|doc|word|application\/x-alidocs-word)$/i;

function isExplicitNonAdocType(
  rawType: string | undefined,
  registry: ContentAdapterRegistry,
): boolean {
  if (!rawType) {
    return false;
  }
  const trimmed = rawType.trim();
  if (!trimmed || KNOWN_ADOC_HINT_PATTERN.test(trimmed)) {
    return false;
  }
  if (registry.resolve(trimmed)) {
    return false;
  }
  return EXPLICIT_NON_ADOC_TYPE_PATTERN.test(trimmed);
}

function detectRawContentType(
  pkg: AlidocsPackage | undefined,
  fileMeta: DocumentDataPayload["data"] extends infer D
    ? D extends { fileMetaInfo?: infer F }
      ? F
      : undefined
    : undefined,
  htmlContentType?: string,
): { rawContentType: string; mainPartId?: string } {
  if (pkg?.main && pkg.parts && pkg.parts[pkg.main]?.type) {
    return {
      rawContentType: String(pkg.parts[pkg.main]?.type),
      mainPartId: pkg.main,
    };
  }
  if (pkg?.type && pkg.type !== "application/x-alidocs-package") {
    return { rawContentType: String(pkg.type) };
  }
  if (fileMeta?.contentType) {
    return { rawContentType: fileMeta.contentType };
  }
  if (fileMeta?.extension) {
    return { rawContentType: fileMeta.extension };
  }
  if (htmlContentType) {
    return { rawContentType: htmlContentType };
  }
  if (typeof fileMeta?.type === "number" && fileMeta.type !== 0) {
    return { rawContentType: `fileMetaInfo.type:${fileMeta.type}` };
  }
  return { rawContentType: "unknown" };
}

interface ValidatedDocumentPackage {
  meta: ReadDocumentNodeMetadataResult;
  mainPartId: string;
  mainPart: AlidocsPackagePart;
  rawBody: JsonMlElement;
  parts: Record<string, AlidocsPackagePart>;
  inlineDeltas: RawDeltaEntry[];
}

async function readValidatedDocumentPackage(
  options: ReadDocumentNodeOptions,
): Promise<ValidatedDocumentPackage> {
  const { nodeId, httpClient } = options;
  const registry = options.registry ?? createDefaultContentAdapterRegistry();

  // Step 1: GET /i/nodes/<nodeId>
  const htmlKeys = await fetchNodeHtmlKeys(httpClient, nodeId);

  // 若节点页面已明确暴露非 adoc 类型（如 axls/able/amind/adraw/appt/spreadsheet），提前返回 UNSUPPORTED_CONTENT_TYPE
  if (isExplicitNonAdocType(htmlKeys.htmlContentType, registry)) {
    registry.getOrThrow(htmlKeys.htmlContentType!, {
      nodeId,
      detectedAt: "node_html",
    });
  }

  // Step 2: POST /api/document/data
  let dataPayload: DocumentDataPayload;
  try {
    dataPayload = await fetchDocumentData(
      httpClient,
      nodeId,
      htmlKeys.dentryKey,
    );
  } catch (err) {
    // 非 adoc 节点可能直接导致 /api/document/data 报非 JSON 或业务错误，此时优先按 htmlContentType 报错
    if (
      err instanceof CliError &&
      err.errorCode === "PROTOCOL_ERROR" &&
      htmlKeys.htmlContentType &&
      !KNOWN_ADOC_HINT_PATTERN.test(htmlKeys.htmlContentType.trim()) &&
      !registry.resolve(htmlKeys.htmlContentType.trim())
    ) {
      registry.getOrThrow(htmlKeys.htmlContentType.trim(), {
        nodeId,
        detectedAt: "node_html_fallback",
      });
    }
    throw err;
  }
  const data = dataPayload.data!;

  // 立即将 accessToken 注册到全局脱敏器，确保后续任何异常或日志绝不泄露
  const accessToken =
    data.accessToken ?? data.userInfo?.accessToken ?? "";
  httpClient.redactor.registerSecret(data.accessToken);
  httpClient.redactor.registerSecret(data.userInfo?.accessToken);

  const fileMeta = data.fileMetaInfo;
  const resolvedDentryKey = fileMeta?.fileKey ?? htmlKeys.dentryKey;
  const resolvedDocKey = fileMeta?.docKey ?? htmlKeys.docKey ?? "";
  const title = fileMeta?.name ?? "";
  const checkpoint = data.documentContent?.checkpoint;
  const baseVersion =
    typeof checkpoint?.baseVersion === "number" ? checkpoint.baseVersion : 0;

  const metaDetails: Record<string, unknown> = {
    nodeId,
    ...(typeof fileMeta?.type === "number"
      ? { fileMetaType: fileMeta.type }
      : {}),
  };

  const preCheckpointDetected = detectRawContentType(
    undefined,
    fileMeta,
    htmlKeys.htmlContentType,
  );
  const hasExplicitNonAdocMeta =
    preCheckpointDetected.rawContentType !== "unknown" &&
    !KNOWN_ADOC_HINT_PATTERN.test(preCheckpointDetected.rawContentType) &&
    !registry.resolve(preCheckpointDetected.rawContentType);

  if (!checkpoint || checkpoint.content === undefined || checkpoint.content === null) {
    // 若明确检测到非 adoc 类型，返回 UNSUPPORTED_CONTENT_TYPE；否则为协议异常
    if (hasExplicitNonAdocMeta) {
      registry.getOrThrow(preCheckpointDetected.rawContentType, metaDetails);
    }
    throw new CliError(
      "PROTOCOL_ERROR",
      "文档响应缺少 checkpoint.content 内容。",
      { nodeId },
    );
  }

  let pkg: AlidocsPackage;
  try {
    pkg = parseCheckpointPackage(checkpoint.content);
  } catch (err) {
    // 非 adoc 节点的 checkpoint.content 往往不是 adoc JSON 包，先检查元信息再退回 PROTOCOL_ERROR
    if (hasExplicitNonAdocMeta) {
      registry.getOrThrow(preCheckpointDetected.rawContentType, metaDetails);
    }
    throw err;
  }

  const detected = detectRawContentType(pkg, fileMeta, htmlKeys.htmlContentType);
  const adapter = registry.getOrThrow(detected.rawContentType, metaDetails);

  const mainPartId = detected.mainPartId ?? pkg.main;
  const mainPart = mainPartId ? pkg.parts?.[mainPartId] : undefined;
  if (!mainPartId || !mainPart) {
    throw new CliError(
      "PROTOCOL_ERROR",
      "文档包缺少有效的 main 部件定义。",
      { nodeId },
    );
  }

  const rawBody = mainPart.data?.body;
  if (!Array.isArray(rawBody) || rawBody[0] !== "root") {
    throw new CliError(
      "PROTOCOL_ERROR",
      "文字文档主部件缺少有效的 JSONML root 节点。",
      { nodeId, mainPartId },
    );
  }

  const inlineDeltas = Array.isArray(data.documentContent?.deltas?.list)
    ? data.documentContent.deltas.list
    : [];

  return {
    meta: {
      nodeId,
      dentryKey: resolvedDentryKey,
      docKey: resolvedDocKey,
      title,
      baseVersion,
      ...(typeof fileMeta?.gmtModified === "number"
        ? { gmtModified: fileMeta.gmtModified }
        : {}),
      ...(isPlainObject(fileMeta?.abilities)
        ? { abilities: fileMeta.abilities }
        : {}),
      rawContentType: detected.rawContentType,
      accessToken,
      adapter,
    },
    mainPartId,
    mainPart,
    rawBody: rawBody as JsonMlElement,
    parts: pkg.parts ?? {},
    inlineDeltas,
  };
}

/**
 * 仅通过纯 HTTP（GET /i/nodes/<nodeId> + POST /api/document/data）读取节点元信息与 adoc 类型校验，
 * 不拉取协同增量也不折叠正文（供 doc rename 等元数据操作复用）。
 */
export async function readDocumentNodeMetadata(
  options: ReadDocumentNodeOptions,
): Promise<ReadDocumentNodeMetadataResult> {
  const { meta } = await readValidatedDocumentPackage(options);
  return meta;
}

export async function readDocumentNode(
  options: ReadDocumentNodeOptions,
): Promise<ReadDocumentNodeResult> {
  const { httpClient } = options;
  const { meta, mainPartId, mainPart, rawBody, parts, inlineDeltas } =
    await readValidatedDocumentPackage(options);

  // Step 3: GET /api/collab/v2/getDeltasWithVersion
  const remoteDeltas = await fetchCollabDeltas(httpClient, {
    baseVersion: meta.baseVersion,
    accessToken: meta.accessToken,
    docKey: meta.docKey,
  });

  const folded = foldDocumentDeltas({
    body: rawBody,
    baseVersion: meta.baseVersion,
    mainPartId,
    parts,
    inlineDeltas,
    remoteDeltas,
  });

  const normalized = meta.adapter.parse({
    rawContentType: meta.rawContentType,
    mainPartId,
    part: folded.parts[mainPartId] ?? mainPart,
    body: folded.body,
    parts: folded.parts,
    redactText: (text) => httpClient.redactor.redactString(text),
  });

  return {
    nodeId: meta.nodeId,
    dentryKey: meta.dentryKey,
    docKey: meta.docKey,
    title: meta.title,
    revision: folded.revision,
    baseVersion: meta.baseVersion,
    appliedDeltaCount: folded.appliedDeltaCount,
    ...(meta.gmtModified !== undefined
      ? { gmtModified: meta.gmtModified }
      : {}),
    accessToken: meta.accessToken,
    adapter: meta.adapter,
    document: normalized,
  };
}
