import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractWhiteboardSpecSource,
  parseAndValidateWhiteboardSpec,
  renderWhiteboardPreviewSvg,
} from "../adapters/adoc/whiteboard.js";
import type { ContentAdapterRegistry } from "../adapters/registry.js";
import { PlaywrightLoginProvider } from "../auth/playwright-login-provider.js";
import {
  deleteWebSession,
  extractXsrfToken,
  hasAuthCookie,
  loadWebSession,
  registerSessionSecrets,
  saveWebSession,
} from "../auth/session-store.js";
import type { LoginProvider, ResolvedWebSession } from "../auth/types.js";
import {
  resolveRuntimeConfig,
  type RuntimeConfig,
} from "../config/runtime.js";
import { fingerprintDocumentContent } from "../doc/content-fingerprint.js";
import { readDocumentNode } from "../doc/http-reader.js";
import type { UpdateModeRegistry } from "../doc/modes/index.js";
import {
  parseBlockRangeLocator,
  parseDeleteLocator,
  parseSingleBlockLocator,
  type BlockLocatorOptions,
} from "../doc/modes/target.js";
import { parseNodeRef } from "../doc/node-ref.js";
import {
  executeDocumentRename,
  validateAndNormalizeDocumentTitle,
} from "../doc/rename-pipeline.js";
import {
  executeDocumentUpdate,
  isUpdateMode,
  VALID_UPDATE_MODES,
  type InsertPosition,
  type TableCellCoordinate,
  type UpdateMode,
} from "../doc/update-pipeline.js";
import { SecretRedactor } from "../security/redaction.js";
import { DingTalkHttpClient } from "../transport/http-client.js";
import {
  CliError,
  getExitCodeForError,
  type CliErrorResponse,
  type CliResponse,
  type CliSuccessResponse,
} from "./errors.js";

export interface OutputWriter {
  write(chunk: string): void;
}

export type StdinInput = string | AsyncIterable<string | Buffer>;

export interface CliDependencies {
  env?: NodeJS.ProcessEnv;
  loginProvider?: LoginProvider;
  adapterRegistry?: ContentAdapterRegistry;
  updateModeRegistry?: UpdateModeRegistry;
  stdout?: OutputWriter;
  stderr?: OutputWriter;
  stdin?: StdinInput;
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
}

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  response: CliResponse;
}

function createAuthenticatedHttpClient(context: {
  config: RuntimeConfig;
  redactor: SecretRedactor;
  deps: CliDependencies;
}): { session: ResolvedWebSession; httpClient: DingTalkHttpClient } {
  const { config, redactor, deps } = context;
  const session = loadWebSession(
    config.sessionPath,
    config.cookieEnv,
    redactor,
  );
  if (!session) {
    throw new CliError(
      "AUTH_MISSING",
      "未找到本地网页会话，且未设置 DINGTALK_COOKIE 环境变量。请先执行 dtdoc auth login 登录。",
      {
        sessionPath: config.sessionPath,
        checkedEnv: "DINGTALK_COOKIE",
      },
    );
  }

  const httpClient = new DingTalkHttpClient({
    config,
    session,
    redactor,
    fetchImpl: deps.fetchImpl,
  });

  return { session, httpClient };
}

function parseLoginTimeoutMs(argv: string[], defaultMs: number): number {
  let timeoutMs = defaultMs;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--timeout" || token.startsWith("--timeout=")) {
      const parsed = readOptionValue(argv, i, "--timeout");
      const rawTimeout = Number(parsed.value);
      if (!Number.isFinite(rawTimeout) || rawTimeout <= 0) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --timeout 必须为正整数（毫秒）。",
        );
      }
      timeoutMs = rawTimeout;
      i = parsed.nextIndex;
      continue;
    }
    throw new CliError(
      "INVALID_ARGUMENT",
      `auth login 不支持的参数：${token}`,
    );
  }
  return timeoutMs;
}

function assertNoExtraAuthArgs(action: string, extraArgs: string[]): void {
  if (extraArgs.length > 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `auth ${action} 不支持的参数：${extraArgs[0]}`,
    );
  }
}

async function handleAuthCommand(
  action: string | undefined,
  argv: string[],
  context: {
    config: RuntimeConfig;
    redactor: SecretRedactor;
    deps: CliDependencies;
    emitStderr: (line: string) => void;
  },
): Promise<CliSuccessResponse> {
  const { config, redactor, deps, emitStderr } = context;

  if (action === "login") {
    const loginProvider = deps.loginProvider ?? new PlaywrightLoginProvider();
    const timeoutMs = parseLoginTimeoutMs(argv.slice(2), config.loginTimeoutMs);

    const cookies = await loginProvider.login({
      baseUrl: config.alidocsBaseUrl,
      chromeProfileDir: config.chromeProfileDir,
      timeoutMs,
      onLog: (message) => emitStderr(`[dtdoc] ${message}`),
    });

    registerSessionSecrets(redactor, cookies);

    const validCookies = cookies.filter(
      (c) => c.name.trim().length > 0 && c.value.length > 0,
    );
    if (validCookies.length === 0) {
      throw new CliError(
        "AUTH_EXPIRED",
        "未采集到有效的网页会话 Cookie，请重新执行 dtdoc auth login。",
      );
    }

    const stored = saveWebSession(
      config.sessionPath,
      validCookies,
      config.alidocsBaseUrl,
      redactor,
    );

    return {
      ok: true,
      command: "auth.login",
      transport: "playwright",
      data: {
        authenticated: true,
        sessionPath: config.sessionPath,
        cookieCount: stored.cookies.length,
        cookieNames: stored.cookies.map((c) => c.name),
        hasAuthCookie: hasAuthCookie(stored.cookies),
        hasXsrfToken: Boolean(extractXsrfToken(stored.cookies)),
        savedAt: stored.savedAt,
      },
    };
  }

  if (action === "status") {
    assertNoExtraAuthArgs("status", argv.slice(2));
    const { session, httpClient } = createAuthenticatedHttpClient(context);
    await httpClient.probeLoginStatus();

    return {
      ok: true,
      command: "auth.status",
      transport: "http",
      data: {
        authenticated: true,
        source: session.source,
        ...(session.sessionPath ? { sessionPath: session.sessionPath } : {}),
        ...(session.savedAt ? { savedAt: session.savedAt } : {}),
        cookieCount: session.cookies.length,
        hasAuthCookie: session.hasAuthCookie,
        hasXsrfToken: Boolean(session.xsrfToken),
      },
    };
  }

  if (action === "logout") {
    assertNoExtraAuthArgs("logout", argv.slice(2));
    const { removed } = deleteWebSession(config.sessionPath);
    const envFallbackActive = Boolean(config.cookieEnv);
    if (envFallbackActive) {
      emitStderr(
        "[dtdoc] 本地网页会话已清除，但当前环境仍设置了 DINGTALK_COOKIE 环境变量兜底。",
      );
    }

    return {
      ok: true,
      command: "auth.logout",
      data: {
        removed,
        sessionPath: config.sessionPath,
        envFallbackActive,
      },
    };
  }

  throw new CliError(
    "INVALID_ARGUMENT",
    `不支持的命令：${argv.join(" ") || "(空)"}`,
  );
}

type DocReadFormat = "markdown" | "json";

interface ParsedDocReadArgs {
  rawNodeRef: string;
  format: DocReadFormat;
  withIds: boolean;
  omitRaw: boolean;
  summary: boolean;
}

function parseDocReadArgs(args: string[]): ParsedDocReadArgs {
  let rawNodeRef: string | undefined;
  let format: DocReadFormat = "markdown";
  let withIds = false;
  let omitRaw = false;
  let summary = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--with-ids") {
      withIds = true;
      continue;
    }
    if (token === "--omit-raw") {
      omitRaw = true;
      continue;
    }
    if (token === "--summary") {
      summary = true;
      continue;
    }
    if (token === "--format" || token.startsWith("--format=")) {
      const parsed = readOptionValue(args, i, "--format");
      if (parsed.value !== "markdown" && parsed.value !== "json") {
        throw new CliError(
          "INVALID_ARGUMENT",
          `参数 --format 仅支持 markdown 或 json，实际为：${parsed.value || "(空)"}`,
        );
      }
      format = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token.startsWith("-")) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `doc read 不支持的参数：${token}`,
      );
    }
    if (rawNodeRef !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `doc read 仅接受单个文档节点引用参数，多余参数：${token}`,
      );
    }
    rawNodeRef = token;
  }

  if (!rawNodeRef) {
    throw new CliError(
      "INVALID_NODE_REF",
      "缺少文档节点引用参数，用法：dtdoc doc read <url|nodeId> [--format markdown|json] [--with-ids] [--omit-raw] [--summary]",
    );
  }

  return { rawNodeRef, format, withIds, omitRaw, summary };
}

interface ParsedDocUpdateArgs {
  rawNodeRef: string;
  mode: UpdateMode;
  content?: string;
  contentFile?: string;
  revision?: number;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  locator: BlockLocatorOptions;
  position?: InsertPosition;
  cell?: TableCellCoordinate;
}

function parseRevisionArg(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --revision 必须为非负整数修订版本。",
    );
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `参数 --revision 必须为非负整数修订版本，实际为：${raw}`,
    );
  }
  return value;
}

function readOptionValue(
  args: string[],
  index: number,
  flagName: string,
): { value: string; nextIndex: number } {
  const token = args[index] ?? "";
  const eqPrefix = `${flagName}=`;
  if (token.startsWith(eqPrefix)) {
    return { value: token.slice(eqPrefix.length), nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `参数 ${flagName} 缺少取值。`,
    );
  }
  return { value: next, nextIndex: index + 1 };
}

function parseDocUpdateArgs(args: string[]): ParsedDocUpdateArgs {
  let rawNodeRef: string | undefined;
  let mode: string | undefined;
  let content: string | undefined;
  let contentFile: string | undefined;
  let revision: number | undefined;
  let dryRun = false;
  let yes = false;
  let force = false;
  const blockIds: string[] = [];
  let startBlockId: string | undefined;
  let endBlockId: string | undefined;
  let match: string | undefined;
  let position: InsertPosition | undefined;
  const coordinate: Partial<TableCellCoordinate> = {};

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";

    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--yes") {
      yes = true;
      continue;
    }
    if (token === "--force") {
      force = true;
      continue;
    }
    if (token === "--mode" || token.startsWith("--mode=")) {
      const parsed = readOptionValue(args, i, "--mode");
      mode = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--content" || token.startsWith("--content=")) {
      const parsed = readOptionValue(args, i, "--content");
      content = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--content-file" || token.startsWith("--content-file=")) {
      const parsed = readOptionValue(args, i, "--content-file");
      contentFile = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--revision" || token.startsWith("--revision=")) {
      const parsed = readOptionValue(args, i, "--revision");
      revision = parseRevisionArg(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--block-id" || token.startsWith("--block-id=")) {
      const parsed = readOptionValue(args, i, "--block-id");
      blockIds.push(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--start-block-id" || token.startsWith("--start-block-id=")) {
      const parsed = readOptionValue(args, i, "--start-block-id");
      if (startBlockId !== undefined) {
        throw new CliError("INVALID_ARGUMENT", "参数 --start-block-id 需要一个起点块标识。");
      }
      startBlockId = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--end-block-id" || token.startsWith("--end-block-id=")) {
      const parsed = readOptionValue(args, i, "--end-block-id");
      if (endBlockId !== undefined) {
        throw new CliError("INVALID_ARGUMENT", "参数 --end-block-id 需要一个终点块标识。");
      }
      endBlockId = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--match" || token.startsWith("--match=")) {
      const parsed = readOptionValue(args, i, "--match");
      match = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (/^--(?:row|column)(?:=|$)/.test(token)) {
      const key = token.startsWith("--row") ? "row" : "column";
      const flag = `--${key}`;
      const { value, nextIndex } = readOptionValue(args, i, flag);
      const index = Number(value);
      if (coordinate[key] !== undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(index) || index < 1) {
        throw new CliError("INVALID_ARGUMENT", `参数 ${flag} 必须只传入一个从 1 开始的整数坐标。`);
      }
      coordinate[key] = index;
      i = nextIndex;
      continue;
    }
    if (token === "--position" || token.startsWith("--position=")) {
      const parsed = readOptionValue(args, i, "--position");
      if (parsed.value !== "before" && parsed.value !== "after") {
        throw new CliError("INVALID_ARGUMENT", "参数 --position 必须为 before 或 after。");
      }
      position = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token.startsWith("-")) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `doc update 不支持的参数：${token}`,
      );
    }
    if (rawNodeRef !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `doc update 仅接受单个文档节点引用参数，多余参数：${token}`,
      );
    }
    rawNodeRef = token;
  }

  if (!rawNodeRef) {
    throw new CliError(
      "INVALID_NODE_REF",
      `缺少文档节点引用参数，用法：dtdoc doc update <url|nodeId> --mode <${VALID_UPDATE_MODES.join("|")}> [--content <text> | --content-file <path>] [--revision <rev>] [--dry-run] [--yes] [--force]`,
    );
  }
  if (!mode) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `缺少必填参数 --mode（支持 ${VALID_UPDATE_MODES.join(" / ")}）。`,
    );
  }
  if (!isUpdateMode(mode)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `不支持的更新模式（--mode）：${mode}。当前可用模式：${VALID_UPDATE_MODES.join(", ")}`,
      {
        mode,
        supportedModes: [...VALID_UPDATE_MODES],
      },
    );
  }
  const blockId = blockIds[0];
  const locator: BlockLocatorOptions = {
    ...(mode === "delete" ? { blockIds } : { blockId }),
    startBlockId,
    endBlockId,
    match,
  };
  const hasRange = startBlockId !== undefined || endBlockId !== undefined;
  if (hasRange && mode !== "replace" && mode !== "delete") {
    throw new CliError("INVALID_ARGUMENT", "区间定位参数仅适用于 replace 与 delete 模式。");
  }
  const { row, column } = coordinate;
  let cell: TableCellCoordinate | undefined;
  if (row !== undefined || column !== undefined) {
    if (mode !== "inline" || row === undefined || column === undefined) {
      throw new CliError("INVALID_ARGUMENT", "参数 --row 与 --column 必须成对传入，且仅适用于 段内更新（--mode inline）的表格单元格替换。");
    }
    cell = { row, column };
  }
  if (mode === "delete") {
    if (content !== undefined || contentFile !== undefined) {
      throw new CliError("INVALID_ARGUMENT", "delete 模式不接受 --content 或 --content-file。");
    }
    parseDeleteLocator(locator);
  } else if (mode === "insert" || mode === "replace") {
    if (blockIds.length > 1) {
      throw new CliError("INVALID_ARGUMENT", `${mode} 模式仅允许传入一个 --block-id。`);
    }
    if (!parseBlockRangeLocator(locator)) {
      parseSingleBlockLocator(mode, locator);
    }
  } else if (mode === "inline") {
    if (blockIds.length !== 1 || !blockId?.trim() || blockId.includes(",")) {
      throw new CliError("INVALID_ARGUMENT", "段内更新（--mode inline）需要一个非空、无逗号的 --block-id。");
    }
    locator.blockId = blockId.trim();
  } else if (mode === "table-style") {
    if (match !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格着色（--mode table-style）不支持模糊匹配 --match，请使用 --block-id 精确指定目标表格块。",
        { field: "match" },
      );
    }
    if (blockIds.length !== 1 || !blockId?.trim() || blockId.includes(",")) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格着色（--mode table-style）需要一个非空、无逗号的 --block-id。",
        { field: "blockId" },
      );
    }
    locator.blockId = blockId.trim();
  } else if (mode === "table-merge") {
    if (match !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格合并（--mode table-merge）不支持模糊匹配 --match，请使用 --block-id 精确指定目标表格块。",
        { field: "match" },
      );
    }
    if (blockIds.length !== 1 || !blockId?.trim() || blockId.includes(",")) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格合并（--mode table-merge）需要一个非空、无逗号的 --block-id。",
        { field: "blockId" },
      );
    }
    locator.blockId = blockId.trim();
  } else if (blockId !== undefined || match !== undefined) {
    throw new CliError("INVALID_ARGUMENT", `${mode} 模式不接受目标块定位参数。`);
  }
  if (mode === "insert") {
    if (position === undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "insert 模式必须传入 --position <before|after>。",
      );
    }
  } else if (position !== undefined) {
    throw new CliError("INVALID_ARGUMENT", "参数 --position 仅适用于 insert 模式。");
  }
  if (content !== undefined && contentFile !== undefined) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --content 与 --content-file 不能同时传入，请仅指定其中一种内容来源。",
    );
  }

  return {
    rawNodeRef,
    mode,
    content,
    contentFile,
    revision,
    dryRun,
    yes,
    force,
    locator,
    position,
    cell,
  };
}

interface ParsedDocRenameArgs {
  rawNodeRef: string;
  rawTitle?: string;
  expectedTitle?: string;
  dryRun: boolean;
  yes: boolean;
}

function parseDocRenameArgs(args: string[]): ParsedDocRenameArgs {
  let rawNodeRef: string | undefined;
  let rawTitle: string | undefined;
  let expectedTitle: string | undefined;
  let dryRun = false;
  let yes = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";

    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--yes") {
      yes = true;
      continue;
    }
    if (token === "--title" || token.startsWith("--title=")) {
      if (rawTitle !== undefined) {
        throw new CliError("INVALID_ARGUMENT", "参数 --title 不能重复传入。");
      }
      const parsed = readOptionValue(args, i, "--title");
      rawTitle = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--expected-title" || token.startsWith("--expected-title=")) {
      if (expectedTitle !== undefined) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "参数 --expected-title 不能重复传入。",
        );
      }
      const parsed = readOptionValue(args, i, "--expected-title");
      expectedTitle = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token.startsWith("-")) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `doc rename 不支持的参数：${token}`,
      );
    }
    if (rawNodeRef !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `doc rename 仅接受单个文档节点引用参数，多余参数：${token}`,
      );
    }
    rawNodeRef = token;
  }

  if (!rawNodeRef) {
    throw new CliError(
      "INVALID_NODE_REF",
      "缺少文档节点引用参数，用法：dtdoc doc rename <url|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]",
    );
  }

  return {
    rawNodeRef,
    rawTitle,
    expectedTitle,
    dryRun,
    yes,
  };
}

async function readStdinText(stdin: StdinInput | undefined): Promise<string | undefined> {
  if (stdin === undefined) {
    return undefined;
  }
  if (typeof stdin === "string") {
    return stdin;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveTextSource(params: {
  content?: string;
  contentFile?: string;
  stdin: StdinInput | undefined;
  missingMessage: string;
}): Promise<string> {
  if (params.content !== undefined) {
    return params.content;
  }
  if (params.contentFile !== undefined) {
    try {
      return fs.readFileSync(params.contentFile, "utf8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CliError(
        "INVALID_ARGUMENT",
        `无法读取 --content-file 指定的文件（${params.contentFile}）：${reason}`,
        { contentFile: params.contentFile },
      );
    }
  }
  const fromStdin = await readStdinText(params.stdin);
  if (fromStdin === undefined) {
    throw new CliError("INVALID_ARGUMENT", params.missingMessage);
  }
  return fromStdin;
}

async function resolveUpdateContent(
  parsedArgs: ParsedDocUpdateArgs,
  stdin: StdinInput | undefined,
): Promise<string> {
  if (parsedArgs.mode === "delete") {
    return "";
  }
  const contentHint =
    parsedArgs.mode === "inline"
      ? "单行纯文本"
      : parsedArgs.mode === "table-style"
        ? "声明式 JSON 表格着色规则"
        : parsedArgs.mode === "table-merge"
          ? "声明式 JSON 表格合并规则"
          : " Markdown 内容";
  return resolveTextSource({
    content: parsedArgs.content,
    contentFile: parsedArgs.contentFile,
    stdin,
    missingMessage: `缺少更新内容，请通过 --content <text>、--content-file <path> 或标准输入（stdin）提供${contentHint}。`,
  });
}

async function handleDocCommand(
  action: string | undefined,
  argv: string[],
  context: {
    config: RuntimeConfig;
    redactor: SecretRedactor;
    deps: CliDependencies;
  },
): Promise<CliSuccessResponse> {
  const { config, deps } = context;

  if (action === "read") {
    const parsedArgs = parseDocReadArgs(argv.slice(2));
    const nodeRef = parseNodeRef(parsedArgs.rawNodeRef);
    const { httpClient } = createAuthenticatedHttpClient(context);

    const result = await readDocumentNode({
      nodeId: nodeRef.nodeId,
      httpClient,
      registry: deps.adapterRegistry,
    });

    const baseData: Record<string, unknown> = {
      title: result.title,
      revision: result.revision,
      baseVersion: result.baseVersion,
      appliedDeltaCount: result.appliedDeltaCount,
      contentType: result.document.contentType,
      rawContentType: result.document.rawContentType,
      dentryKey: result.dentryKey,
      docKey: result.docKey,
      ...(result.gmtModified !== undefined
        ? { gmtModified: result.gmtModified }
        : {}),
      format: parsedArgs.format,
      withIds: parsedArgs.withIds,
      blockCount: result.document.blocks.length,
      opaqueBlockCount: result.document.opaqueBlockCount,
      hasOpaqueBlocks: result.document.hasOpaqueBlocks,
    };

    if (parsedArgs.summary) {
      baseData.summary = true;
      baseData.blocks = result.document.blocks.map((block) => ({
        index: block.index,
        blockId: block.blockId,
        type: block.type,
        opaque: block.opaque,
        ...(block.opaqueSubtype ? { opaqueSubtype: block.opaqueSubtype } : {}),
        summary: (block.opaqueSummary ?? block.text)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120),
      }));
    } else {
      const markdown = result.document.renderMarkdown({
        withIds: parsedArgs.withIds,
      });
      if (parsedArgs.format === "json") {
        if (result.document.contentType === "adoc") {
          baseData.contentFingerprint = fingerprintDocumentContent(result.document);
        }
        baseData.blocks = parsedArgs.omitRaw
          ? result.document.blocks.map(({ raw: _raw, ...rest }) => rest)
          : result.document.blocks;
        baseData.markdown = markdown;
        if (parsedArgs.omitRaw) {
          baseData.omitRaw = true;
        }
      } else {
        baseData.markdown = markdown;
        if (parsedArgs.withIds) {
          baseData.blocks = result.document.blocks.map((block) => ({
            index: block.index,
            blockId: block.blockId,
            type: block.type,
            opaque: block.opaque,
            ...(block.opaqueReason ? { opaqueReason: block.opaqueReason } : {}),
            ...(block.opaqueSubtype ? { opaqueSubtype: block.opaqueSubtype } : {}),
            ...(block.opaqueSummary ? { opaqueSummary: block.opaqueSummary } : {}),
            text: block.text,
            markdown: block.markdown,
          }));
        }
      }
    }

    return {
      ok: true,
      command: "doc.read",
      nodeId: result.nodeId,
      transport: "http",
      data: baseData,
    };
  }

  if (action === "update") {
    const parsedArgs = parseDocUpdateArgs(argv.slice(2));
    const nodeRef = parseNodeRef(parsedArgs.rawNodeRef);
    // 若调用方显式覆写了 updateModeRegistry，提前校验模式是否存在
    if (deps.updateModeRegistry) {
      deps.updateModeRegistry.getOrThrow(parsedArgs.mode);
    }

    const markdownContent = await resolveUpdateContent(
      parsedArgs,
      deps.stdin,
    );

    if (parsedArgs.mode === "insert" && markdownContent.trim().length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "insert 模式的插入内容不能为空，请提供非空的 Markdown 内容。",
      );
    }

    const contentBaseDir =
      parsedArgs.contentFile !== undefined
        ? path.dirname(path.resolve(parsedArgs.contentFile))
        : process.cwd();

    const { httpClient } = createAuthenticatedHttpClient(context);

    const result = await executeDocumentUpdate({
      nodeId: nodeRef.nodeId,
      mode: parsedArgs.mode,
      markdownContent,
      contentBaseDir,
      expectedRevision: parsedArgs.revision,
      dryRun: parsedArgs.dryRun,
      yes: parsedArgs.yes,
      force: parsedArgs.force,
      ...parsedArgs.locator,
      position: parsedArgs.position,
      cell: parsedArgs.cell,
      httpClient,
      adapterRegistry: deps.adapterRegistry,
      modeRegistry: deps.updateModeRegistry,
      wsTimeoutMs: config.wsTimeoutMs,
      WebSocketImpl: deps.webSocketImpl,
    });

    return {
      ok: true,
      command: "doc.update",
      nodeId: result.nodeId,
      transport: result.transport,
      data: result.data,
    };
  }

  if (action === "rename") {
    const parsedArgs = parseDocRenameArgs(argv.slice(2));
    const nodeRef = parseNodeRef(parsedArgs.rawNodeRef);
    const normalizedTitle = validateAndNormalizeDocumentTitle(
      parsedArgs.rawTitle,
    );
    const { httpClient } = createAuthenticatedHttpClient(context);

    const result = await executeDocumentRename({
      nodeId: nodeRef.nodeId,
      newTitle: normalizedTitle,
      expectedTitle: parsedArgs.expectedTitle,
      dryRun: parsedArgs.dryRun,
      yes: parsedArgs.yes,
      httpClient,
      adapterRegistry: deps.adapterRegistry,
    });

    return {
      ok: true,
      command: "doc.rename",
      nodeId: result.nodeId,
      transport: result.transport,
      data: result.data,
    };
  }

  throw new CliError(
    "INVALID_ARGUMENT",
    `不支持的命令：${argv.join(" ") || "(空)"}`,
  );
}

interface ParsedWhiteboardPreviewArgs {
  content?: string;
  contentFile?: string;
  svgOut?: string;
}

function parseWhiteboardPreviewArgs(args: string[]): ParsedWhiteboardPreviewArgs {
  let content: string | undefined;
  let contentFile: string | undefined;
  let svgOut: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--content" || token.startsWith("--content=")) {
      const parsed = readOptionValue(args, i, "--content");
      content = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--content-file" || token.startsWith("--content-file=")) {
      const parsed = readOptionValue(args, i, "--content-file");
      contentFile = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === "--svg-out" || token.startsWith("--svg-out=")) {
      const parsed = readOptionValue(args, i, "--svg-out");
      if (parsed.value.trim().length === 0) {
        throw new CliError("INVALID_ARGUMENT", "参数 --svg-out 不能为空。");
      }
      svgOut = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    throw new CliError(
      "INVALID_ARGUMENT",
      `whiteboard preview 不支持的参数：${token}`,
    );
  }

  if (content !== undefined && contentFile !== undefined) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "参数 --content 与 --content-file 不能同时传入，请仅指定其中一种输入来源。",
    );
  }

  return { content, contentFile, svgOut };
}

async function handleWhiteboardCommand(
  action: string | undefined,
  argv: string[],
  deps: CliDependencies,
): Promise<CliSuccessResponse> {
  if (action !== "preview") {
    throw new CliError(
      "INVALID_ARGUMENT",
      `不支持的命令：${argv.join(" ") || "(空)"}`,
    );
  }

  const parsedArgs = parseWhiteboardPreviewArgs(argv.slice(2));
  const rawInput = await resolveTextSource({
    content: parsedArgs.content,
    contentFile: parsedArgs.contentFile,
    stdin: deps.stdin,
    missingMessage:
      "缺少白板规格输入：请通过 --content <text>、--content-file <path> 或标准输入（stdin）提供 JSON 或 dingtalk-whiteboard 围栏文件。",
  });

  const specSource = extractWhiteboardSpecSource(rawInput);
  const spec = parseAndValidateWhiteboardSpec(specSource);
  const preview = renderWhiteboardPreviewSvg(spec);

  let resolvedSvgPath: string | undefined;
  let svgBytes: number | undefined;
  if (parsedArgs.svgOut) {
    resolvedSvgPath = path.resolve(parsedArgs.svgOut);
    try {
      fs.mkdirSync(path.dirname(resolvedSvgPath), { recursive: true });
      fs.writeFileSync(resolvedSvgPath, preview.svg, "utf8");
      svgBytes = Buffer.byteLength(preview.svg, "utf8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CliError(
        "INVALID_ARGUMENT",
        `无法写入预览 SVG 文件（${resolvedSvgPath}）：${reason}`,
        { svgOut: parsedArgs.svgOut },
      );
    }
  }

  return {
    ok: true,
    command: "whiteboard.preview",
    transport: "local",
    data: {
      whiteboard: preview.summary,
      ...(resolvedSvgPath !== undefined
        ? { svgPath: resolvedSvgPath, svgBytes }
        : {}),
    },
  };
}

interface HelpTopicSpec {
  topic: string;
  usage: string;
  description: string;
  commands?: Array<{ name: string; summary: string }>;
  flags?: Array<{ flag: string; description: string }>;
  modes?: readonly string[];
  examples?: readonly string[];
}

const HELP_TOPICS: Readonly<Record<string, HelpTopicSpec>> = {
  dtdoc: {
    topic: "dtdoc",
    usage: "dtdoc <group> <command> [options]",
    description: "钉钉网页版文字文档（adoc）读写、改名与声明式内嵌白板 CLI（stdout 始终为单行 JSON）。",
    commands: [
      { name: "auth login", summary: "拉起 Chrome 扫码登录并落盘本机网页会话" },
      { name: "auth status", summary: "纯 HTTP 检查本机网页会话或 DINGTALK_COOKIE 是否有效" },
      { name: "auth logout", summary: "删除本机保存的网页会话文件" },
      { name: "doc read", summary: "读取单篇文字文档内容、blockId 与 revision（支持 --summary）" },
      { name: "doc update", summary: "执行块级正文更新、段内更新、表格着色或表格合并" },
      { name: "doc rename", summary: "纯 HTTP 修改文档标题（Document Title）" },
      { name: "whiteboard preview", summary: "离线验证白板规格、计算画布宽高与推荐 height，并可选导出 SVG" },
      { name: "version", summary: "查看 dtdoc 版本信息（同 --version / -V）" },
      { name: "help", summary: "查看命令或子命令帮助（同 --help / -h）" },
    ],
    flags: [
      { flag: "--help, -h", description: "输出结构化 JSON 帮助信息并退出（支持子命令级帮助）" },
      { flag: "--version, -V", description: "输出包版本与 Node.js 运行时版本" },
    ],
  },
  auth: {
    topic: "auth",
    usage: "dtdoc auth <login|status|logout> [options]",
    description: "本机网页会话认证管理。",
    commands: [
      { name: "auth login", summary: "启动本机 Chrome 完成钉钉扫码登录" },
      { name: "auth status", summary: "纯 HTTP 探活并验证会话有效性" },
      { name: "auth logout", summary: "清除本地会话文件" },
    ],
  },
  "auth.login": {
    topic: "auth.login",
    usage: "dtdoc auth login [--timeout <ms>]",
    description: "拉起 Chrome Profile 扫码并保存网页会话 Cookie。",
    flags: [{ flag: "--timeout <ms>", description: "登录等待超时时间（正整数毫秒）" }],
  },
  "auth.status": {
    topic: "auth.status",
    usage: "dtdoc auth status",
    description: "纯 HTTP 校验当前会话或 DINGTALK_COOKIE 是否仍已认证。",
  },
  "auth.logout": {
    topic: "auth.logout",
    usage: "dtdoc auth logout",
    description: "移除本地会话文件（保留或提示环境变量兜底状态）。",
  },
  doc: {
    topic: "doc",
    usage: "dtdoc doc <read|update|rename> <url|nodeId> [options]",
    description: "钉钉文字文档（adoc）读取、正文更新与标题重命名。",
    commands: [
      { name: "doc read", summary: "读取文档 Markdown / JSON 结构、块清单与修订版本" },
      { name: "doc update", summary: "单文档段内更新、表格着色、表格合并、块级更新与写后回读校验" },
      { name: "doc rename", summary: "纯 HTTP 修改文档元数据标题" },
    ],
  },
  "doc.read": {
    topic: "doc.read",
    usage: "dtdoc doc read <url|nodeId> [--format markdown|json] [--with-ids] [--omit-raw] [--summary]",
    description: "纯 HTTP 读取单篇 adoc 文档。详细 JSON 输出提供完整正文和非主文档部件的 contentFingerprint；在 --format json（含 --omit-raw）下为所有普通与复杂表格块（排除分栏布局）输出结构化 table 元数据（行列维度、1-based 可见坐标、合并跨度、文本预览及当前底色/文字色）。",
    flags: [
      { flag: "--format <markdown|json>", description: "输出格式（默认 markdown；json 额外返回结构化 blocks 与表格 table 元数据）" },
      { flag: "--with-ids", description: "在 Markdown 与 blocks 中附带稳定 blockId 与块类型" },
      { flag: "--omit-raw", description: "在 --format json 下省略每块原始 raw JSONML 以减小体积（保留 table 等结构化元数据）" },
      { flag: "--summary", description: "返回紧凑摘要（不含 markdown 与 raw，仅含 revision、统计与每块短摘要）" },
    ],
  },
  "doc.update": {
    topic: "doc.update",
    usage: `dtdoc doc update <url|nodeId> --mode <${VALID_UPDATE_MODES.join("|")}> [options]`,
    description: "对单篇 adoc 执行预检、WebSocket /s/delta 原子提交与写后 HTTP 回读校验。段内更新（--mode inline）在既有段落或表格单元格内更新纯文本；表格着色（--mode table-style）对既有表格原地设置或清除单元格底色（background）与文字颜色（textColor）；表格合并（--mode table-merge）先用 doc read --format json --omit-raw 读取 1-based 可见坐标与跨度，再对既有表格执行原地横向/纵向/矩形单元格合并（merge）与拆分为 1×1（split），支持 contentPolicy（非空默认 fail 阻断，可选 concat 无损拼接或 keep-top-left 仅保留左上角）、单次原子批量合并及同批先 split 后 merge 顺序编排（无损合并、拆分与纯文本 keep-top-left 操作复杂表格均无需 --force；仅 keep-top-left 丢弃含保留元素单元格时需 --force --yes）。提交后用覆盖 ack 的压缩快照执行三态核验（verified / pending / WRITE_VERIFICATION_FAILED）；待核验时用 doc read --format json 回读并核对 contentFingerprint 与预期指纹，勿重复提交。",
    modes: VALID_UPDATE_MODES,
    flags: [
      { flag: "--mode <mode>", description: `必填，支持 ${VALID_UPDATE_MODES.join(" / ")}` },
      { flag: "--block-id <id>", description: "目标块 ID。inline 必须指定一个段落或表格的块 ID，table-style / table-merge 必须指定一个既有表格块 ID，delete 可多次传入或逗号分隔。" },
      { flag: "--row <n>", description: "inline 表格单元格替换的可见行，从 1 开始，须与 --column 成对传入。" },
      { flag: "--column <n>", description: "inline 表格单元格替换的可见列，从 1 开始。合并单元格用左上角坐标。" },
      { flag: "--start-block-id <id>", description: "区间起点块 ID（用于 replace / delete）" },
      { flag: "--end-block-id <id>", description: "区间终点块 ID（用于 replace / delete）" },
      { flag: "--match <text>", description: "块级模式用文本子串唯一定位块。inline 在目标段落或单元格中唯一匹配同一文本 span 内的原文。单元格替换必填，段落省略时向段尾追加。" },
      { flag: "--position <before|after>", description: "insert 模式必填：插入在目标块之前或之后" },
      { flag: "--content <text>", description: "inline 传入非空单行纯文本，table-style 传入声明式 JSON 着色规则，table-merge 传入声明式 JSON 合并/拆分规则（merge 用 range + 可选 contentPolicy，非空默认 fail、可选 concat/keep-top-left；split 用左上角 cell，如 {\"rules\":[{\"action\":\"split\",\"cell\":{\"row\":2,\"column\":1}},{\"action\":\"merge\",\"range\":{\"startRow\":2,\"endRow\":2,\"startColumn\":1,\"endColumn\":2}}]}），其他模式传入 Markdown 或声明式围栏内容。" },
      { flag: "--content-file <path>", description: "从文件读取内容。inline 读取单行纯文本，table-style / table-merge 读取声明式 JSON 规则，Markdown 中的本地图片路径相对于文件目录解析。" },
      { flag: "--revision <rev>", description: "期望文档修订版本。inline、table-style 与 table-merge 提交（--yes）时必填，且执行严格乐观锁校验（不可用 --force 绕过）。" },
      { flag: "--dry-run", description: "只预检目标、差异和风险，零写入、零上传。inline / table-style / table-merge 返回受影响明细、告警提示、baseRevision 和 expectedContentFingerprint。" },
      { flag: "--yes", description: "确认执行写入（无保留块破坏风险时）" },
      { flag: "--force", description: "允许替换/删除/覆写受保护的保留块，或允许 table-merge 的 keep-top-left 丢弃含图片/公式/批注/脚注等保留元素的单元格（需搭配 --yes）" },
    ],
    examples: [
      'dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" --content \'{"rules":[{"row":1,"background":"blue","textColor":"blue"},{"row":2,"background":"gray","textColor":"gray"}]}\' --dry-run',
      'dtdoc doc update "<nodeId>" --mode table-style --block-id "<tableBlockId>" --content \'{"rules":[{"range":{"startRow":1,"endRow":3,"startColumn":1,"endColumn":3},"background":"none","textColor":"none"}]}\' --revision 13 --yes',
      'dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" --content \'{"rules":[{"action":"merge","range":{"startRow":2,"endRow":4,"startColumn":1,"endColumn":1},"contentPolicy":"keep-top-left"}]}\' --dry-run',
      'dtdoc doc update "<nodeId>" --mode table-merge --block-id "<tableBlockId>" --content \'{"rules":[{"action":"split","cell":{"row":2,"column":1}},{"action":"merge","range":{"startRow":2,"endRow":2,"startColumn":1,"endColumn":2}}]}\' --revision 12 --yes',
    ],
  },
  "doc.rename": {
    topic: "doc.rename",
    usage: "dtdoc doc rename <url|nodeId> --title <newTitle> [--expected-title <oldTitle>] [--dry-run] [--yes]",
    description: "100% 纯 HTTP 修改 adoc 文档标题（不改正文与 revision）。",
    flags: [
      { flag: "--title <newTitle>", description: "必填：目标标题（以 - 开头时使用 --title=<值>）" },
      { flag: "--expected-title <oldTitle>", description: "可选：标题级乐观锁预期旧标题" },
      { flag: "--dry-run", description: "纯 HTTP 预检标题变更，不实际提交" },
      { flag: "--yes", description: "确认执行重命名（同名幂等操作可省略）" },
    ],
  },
  whiteboard: {
    topic: "whiteboard",
    usage: "dtdoc whiteboard preview [--content <text> | --content-file <path>] [--svg-out <path>]",
    description: "内嵌白板（/bb）离线校验与几何预览工具。",
    commands: [
      { name: "whiteboard preview", summary: "离线校验规格、返回画布宽高与推荐 height，可选导出 SVG 预览图" },
    ],
  },
  "whiteboard.preview": {
    topic: "whiteboard.preview",
    usage: "dtdoc whiteboard preview [--content <text> | --content-file <path>] [--svg-out <path>]",
    description: "离线解析 JSON 或 dingtalk-whiteboard 围栏，返回 stageWidth/stageHeight/recommendedHeight 并可选导出 SVG。",
    flags: [
      { flag: "--content <text>", description: "直接传入白板 JSON 或围栏 Markdown 字符串" },
      { flag: "--content-file <path>", description: "从文件读取白板 JSON 或围栏 Markdown" },
      { flag: "--svg-out <path>", description: "将离线的矢量渲染结果写入指定 SVG 文件路径" },
    ],
  },
};

const VALUE_TAKING_FLAGS = new Set([
  "--timeout",
  "--format",
  "--mode",
  "--content",
  "--content-file",
  "--revision",
  "--block-id",
  "--start-block-id",
  "--end-block-id",
  "--match",
  "--position",
  "--title",
  "--expected-title",
  "--svg-out",
]);

function extractHelpTopic(argv: string[]): string | undefined {
  const [first] = argv;
  if (first === "help") {
    const topicParts = argv
      .slice(1)
      .filter((t) => !t.startsWith("-"))
      .slice(0, 2);
    return topicParts.length === 0 ? "dtdoc" : topicParts.join(".");
  }

  let hasHelpFlag = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      hasHelpFlag = true;
      continue;
    }
    if (VALUE_TAKING_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    if (positional.length < 2) {
      positional.push(token);
    }
  }

  if (!hasHelpFlag) {
    return undefined;
  }
  return positional.length === 0 ? "dtdoc" : positional.join(".");
}

function readPackageMeta(): { name: string; version: string } {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(currentDir, "..", "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    return {
      name: typeof parsed.name === "string" ? parsed.name : "dingtalk-docs-skill",
      version: typeof parsed.version === "string" ? parsed.version : "0.0.0",
    };
  } catch {
    return { name: "dingtalk-docs-skill", version: "0.0.0" };
  }
}

export async function runCli(
  argv: string[],
  deps: CliDependencies = {},
): Promise<CliRunResult> {
  const env = deps.env ?? process.env;
  const config = resolveRuntimeConfig(env);
  const redactor = new SecretRedactor();
  if (config.cookieEnv) {
    redactor.registerCookieHeader(config.cookieEnv);
  }

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const emitStderr = (line: string): void => {
    const safeLine = redactor.redactString(line);
    const chunk = safeLine.endsWith("\n") ? safeLine : `${safeLine}\n`;
    stderrChunks.push(chunk);
    deps.stderr?.write(chunk);
  };

  const emitResponse = (
    response: CliResponse,
    exitCode: number,
  ): CliRunResult => {
    // 必须在 JSON.stringify 之前对结构化对象递归脱敏，绝不对已序列化 JSON 文本做字符串替换
    const redactedResponse = redactor.redactValue(response);
    const serialized = `${JSON.stringify(redactedResponse)}\n`;
    stdoutChunks.push(serialized);
    deps.stdout?.write(serialized);
    return {
      exitCode,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      response: redactedResponse,
    };
  };

  const [group, action] = argv;
  const helpTopic = extractHelpTopic(argv);
  const commandName =
    helpTopic !== undefined
      ? "help"
      : group === "--version" || group === "-V" || group === "version"
        ? "version"
        : group && action
          ? `${group}.${action}`
          : group || "dtdoc";

  try {
    if (helpTopic !== undefined) {
      const spec = HELP_TOPICS[helpTopic];
      if (!spec) {
        throw new CliError(
          "INVALID_ARGUMENT",
          `不支持的帮助主题：${helpTopic}。可用主题：${Object.keys(HELP_TOPICS).join(", ")}`,
        );
      }
      return emitResponse(
        {
          ok: true,
          command: "help",
          data: { ...spec },
        },
        0,
      );
    }

    if (group === "--version" || group === "-V" || group === "version") {
      if (argv.length > 1) {
        throw new CliError(
          "INVALID_ARGUMENT",
          `version 不支持额外参数：${argv[1]}`,
        );
      }
      const meta = readPackageMeta();
      return emitResponse(
        {
          ok: true,
          command: "version",
          data: {
            name: meta.name,
            version: meta.version,
            nodeVersion: process.version,
          },
        },
        0,
      );
    }

    if (group === "auth") {
      const response = await handleAuthCommand(action, argv, {
        config,
        redactor,
        deps,
        emitStderr,
      });
      return emitResponse(response, 0);
    }

    if (group === "doc") {
      const response = await handleDocCommand(action, argv, {
        config,
        redactor,
        deps,
      });
      return emitResponse(response, 0);
    }

    if (group === "whiteboard") {
      const response = await handleWhiteboardCommand(action, argv, deps);
      return emitResponse(response, 0);
    }

    throw new CliError(
      "INVALID_ARGUMENT",
      `不支持的命令：${argv.join(" ") || "(空)"}`,
    );
  } catch (err) {
    if (err instanceof CliError) {
      const errorResponse: CliErrorResponse = {
        ok: false,
        command: commandName,
        errorCode: err.errorCode,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      };
      emitStderr(`[dtdoc] ${err.errorCode}: ${err.message}`);
      return emitResponse(errorResponse, getExitCodeForError(err.errorCode));
    }

    const fallbackMessage =
      err instanceof Error ? err.message : "发生未知内部错误";
    const errorResponse: CliErrorResponse = {
      ok: false,
      command: commandName,
      errorCode: "PROTOCOL_ERROR",
      message: fallbackMessage,
    };
    emitStderr(`[dtdoc] PROTOCOL_ERROR: ${fallbackMessage}`);
    return emitResponse(errorResponse, getExitCodeForError("PROTOCOL_ERROR"));
  }
}
