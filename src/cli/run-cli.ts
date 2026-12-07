import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  normalizeAndValidateDocumentTitle,
} from "../doc/rename-pipeline.js";
import {
  executeDocumentUpdate,
  isUpdateMode,
  VALID_UPDATE_MODES,
  type InsertPosition,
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
}

function parseDocReadArgs(args: string[]): ParsedDocReadArgs {
  let rawNodeRef: string | undefined;
  let format: DocReadFormat = "markdown";
  let withIds = false;
  let omitRaw = false;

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
      "缺少文档节点引用参数，用法：dtdoc doc read <url|nodeId> [--format markdown|json] [--with-ids] [--omit-raw]",
    );
  }

  return { rawNodeRef, format, withIds, omitRaw };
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
  };
}

interface ParsedDocRenameArgs {
  rawNodeRef: string;
  rawTitle: string;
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
  if (rawTitle === undefined) {
    throw new CliError("INVALID_ARGUMENT", "缺少必填参数 --title <newTitle>。", {
      flag: "--title",
    });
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

async function resolveUpdateMarkdownContent(
  parsedArgs: ParsedDocUpdateArgs,
  stdin: StdinInput | undefined,
): Promise<string> {
  if (parsedArgs.mode === "delete") {
    return "";
  }
  if (parsedArgs.content !== undefined) {
    return parsedArgs.content;
  }
  if (parsedArgs.contentFile !== undefined) {
    try {
      return fs.readFileSync(parsedArgs.contentFile, "utf8");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new CliError(
        "INVALID_ARGUMENT",
        `无法读取 --content-file 指定的文件（${parsedArgs.contentFile}）：${reason}`,
        { contentFile: parsedArgs.contentFile },
      );
    }
  }
  const fromStdin = await readStdinText(stdin);
  if (fromStdin === undefined) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "缺少更新内容：请通过 --content <text>、--content-file <path> 或标准输入（stdin）提供 Markdown 内容。",
    );
  }
  return fromStdin;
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
  const { config, redactor, deps } = context;

  if (action === "read") {
    const parsedArgs = parseDocReadArgs(argv.slice(2));
    const nodeRef = parseNodeRef(parsedArgs.rawNodeRef);
    const { httpClient } = createAuthenticatedHttpClient(context);

    const result = await readDocumentNode({
      nodeId: nodeRef.nodeId,
      httpClient,
      registry: deps.adapterRegistry,
    });

    const markdown = result.document.renderMarkdown({
      withIds: parsedArgs.withIds,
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

    if (parsedArgs.format === "json") {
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

    const markdownContent = await resolveUpdateMarkdownContent(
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
    const normalizedTitle = normalizeAndValidateDocumentTitle(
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
  const commandName =
    group === "--version" || group === "-V" || group === "version"
      ? "version"
      : group && action
        ? `${group}.${action}`
        : group || "dtdoc";

  try {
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
