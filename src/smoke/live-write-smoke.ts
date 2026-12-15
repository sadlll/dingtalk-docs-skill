import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ErrorCode } from "../cli/errors.js";
import {
  runCli,
  type CliDependencies,
  type CliRunResult,
  type OutputWriter,
} from "../cli/run-cli.js";
import {
  CONTROL_CHAR_PATTERN,
  MAX_DOCUMENT_TITLE_LENGTH,
} from "../doc/rename-pipeline.js";
import { SecretRedactor } from "../security/redaction.js";
import { isPlainObject } from "../utils/guards.js";
import { collectKnownSecretValues, detectSecretLeak } from "./secret-leak.js";

/**
 * 独立手工线上写入与服务端快照压缩回归执行器（Opt-in Live Write Smoke）：
 * - 绝不由 `npm test` 或 CI 自动执行；必须显式传入 `--allow-write` 才会执行远端写入。
 * - 集成 `doc rename` 往返闭环（`--dry-run` 预检 → 改名为临时标题并回读核验 → `finally` 无条件恢复原标题并回读核验），
 *   确保即便正文写入或压缩阶段中途失败也不会污染沙盒文档原名。
 * - 写入覆盖全部受支持块与行内语法，等待钉钉服务端完成快照压缩（`appliedDeltaCount === 0`）并断言 100% 块存活与内容无损，
 *   默认在测后恢复原文档正文（传 `--no-restore` 仅保留正文夹具，文档标题仍始终自动恢复）。
 */

export interface LiveWriteSmokeRenameSummary {
  originalTitle: string;
  tempTitle: string;
  dryRunOk: boolean;
  applied: boolean;
  verified: boolean;
  restored: boolean;
  restoreVerified: boolean;
  restoreError?: string;
}

export type LiveWriteSmokeSuiteName = "core" | "inline" | "table-style";

export interface LiveWriteSmokeSuiteResult {
  ok: boolean;
  compacted: boolean;
  cleanedUp: boolean;
  revision?: number;
  baseVersion?: number;
  appliedDeltaCount?: number;
  cleanupError?: string;
  mismatches?: string[];
}

export interface LiveWriteSmokeReport {
  ok: boolean;
  suites?: LiveWriteSmokeSuiteName[];
  suiteResults?: Partial<Record<LiveWriteSmokeSuiteName, LiveWriteSmokeSuiteResult>>;
  compacted?: boolean;
  testedRevision?: number;
  baseVersion?: number;
  appliedDeltaCount?: number;
  expectedBlockCount?: number;
  actualBlockCount?: number;
  blockTypes?: Record<string, number>;
  restored?: boolean;
  restoredRevision?: number;
  rename?: LiveWriteSmokeRenameSummary;
  secretLeakDetected: boolean;
  errorCode?: ErrorCode;
  message?: string;
  mismatches?: string[];
}

export interface LiveWriteSmokeOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: OutputWriter;
  stderr?: OutputWriter;
  fetchImpl?: CliDependencies["fetchImpl"];
  webSocketImpl?: CliDependencies["webSocketImpl"];
  pollIntervalMs?: number;
  maxCompactionAttempts?: number;
  repoRoot?: string;
}

export interface LiveWriteSmokeRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  report: LiveWriteSmokeReport;
}

interface ParsedWriteSmokeArgs {
  targetRef?: string;
  allowWrite: boolean;
  force: boolean;
  restore: boolean;
  help: boolean;
  suites: LiveWriteSmokeSuiteName[];
  suiteError?: string;
}

const ALL_SUITES: readonly LiveWriteSmokeSuiteName[] = [
  "core",
  "inline",
  "table-style",
];

function parseSuiteList(
  raw: string | undefined,
): { suites: LiveWriteSmokeSuiteName[]; suiteError?: string } {
  if (raw === undefined) {
    return { suites: ["core"] };
  }
  const tokens = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return {
      suites: [],
      suiteError: "无效的 --suite 参数：请指定 core、inline、table-style 或 all。",
    };
  }
  const resolved: LiveWriteSmokeSuiteName[] = [];
  const addSuite = (name: LiveWriteSmokeSuiteName): void => {
    if (!resolved.includes(name)) {
      resolved.push(name);
    }
  };
  for (const token of tokens) {
    if (token === "all") {
      for (const s of ALL_SUITES) {
        addSuite(s);
      }
      continue;
    }
    if (token === "core" || token === "inline" || token === "table-style") {
      addSuite(token);
      continue;
    }
    return {
      suites: [],
      suiteError: `未知的 --suite 套件 "${token}"（仅支持 core、inline、table-style、all）。`,
    };
  }
  return { suites: resolved };
}

const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_MAX_COMPACTION_ATTEMPTS = 18;
const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const PRIMARY_SMOKE_TITLE_SUFFIX = " [dtdoc-smoke]";
const FALLBACK_SMOKE_TITLE_SUFFIX = " [dtdoc-smoke-2]";
const CONTROL_CHAR_GLOBAL_PATTERN = new RegExp(CONTROL_CHAR_PATTERN.source, "g");

const ALL_SYNTAX_FIXTURE = [
  "# Live Write Compaction Smoke `v2.1`",
  "",
  "常规段落：**加粗**、*斜体*、~~删除线~~、`inlineCode`、[规范文档](https://example.com/spec) 与行内公式 $E=mc^2$。",
  "",
  "$$",
  "a^2 + b^2 = c^2",
  "$$",
  "",
  "> [!IMPORTANT]",
  "> 高亮块内包含 `0x32` 与 [设计链接](https://example.com/callout)。",
  ">",
  "> - 列表项一：`item_alpha`",
  "> - 列表项二：`item_beta`",
  "",
  "| 模块 | 版本与模式 | 参考链接 |",
  "| --- | --- | --- |",
  "| **解析器** | `v2.1`<br>`ModeA` | [parser.ts#L54](https://example.com/repo/parser.ts#L54) |",
  "| **校验器** | `v2.2` | [validator.ts#L10](https://example.com/repo/validator.ts#L10) |",
  "",
  "```mermaid",
  "flowchart LR",
  '    A["输入 Markdown"] --> B["WS Delta"]',
  '    B --> C["服务端压缩快照"]',
  "```",
  "",
  "```ts",
  "export const smokeOk = true;",
  "```",
  "",
  "- 无序项一",
  "- 无序项二",
  "",
  "1. 有序项一",
  "2. 有序项二",
].join("\n");

const EXPECTED_CONTENT_NEEDLES = [
  "`v2.1`",
  "`inlineCode`",
  "[规范文档](https://example.com/spec)",
  "[parser.ts#L54](https://example.com/repo/parser.ts#L54)",
  "$E=mc^2$",
  "flowchart LR",
] as const;

function loadEnvLocalValue(
  repoRoot: string,
  key: string,
): string | undefined {
  const envPath = path.join(repoRoot, ".env.local");
  if (!fs.existsSync(envPath)) {
    return undefined;
  }
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const k = line.slice(0, eqIdx).trim();
    if (k !== key) {
      continue;
    }
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val || undefined;
  }
  return undefined;
}

function parseWriteSmokeArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
  repoRoot: string,
): ParsedWriteSmokeArgs {
  let targetRef: string | undefined;
  let allowWrite = false;
  let force = false;
  let restore = true;
  let help = false;
  let suiteRaw: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--allow-write") {
      allowWrite = true;
    } else if (token === "--force") {
      force = true;
    } else if (token === "--no-restore") {
      restore = false;
    } else if (token === "--suite") {
      suiteRaw = argv[i + 1] ?? "";
      i += 1;
    } else if (token.startsWith("--suite=")) {
      suiteRaw = token.slice("--suite=".length);
    } else if (token === "--doc") {
      targetRef = argv[i + 1]?.trim() || undefined;
      i += 1;
    } else if (token.startsWith("--doc=")) {
      targetRef = token.slice("--doc=".length).trim() || undefined;
    } else if (!token.startsWith("-") && !targetRef) {
      targetRef = token.trim() || undefined;
    }
  }

  if (!targetRef) {
    targetRef =
      env.DTDOC_SMOKE_DOC?.trim() ||
      loadEnvLocalValue(repoRoot, "DTDOC_SMOKE_DOC");
  }

  const { suites, suiteError } = parseSuiteList(suiteRaw);
  return { targetRef, allowWrite, force, restore, help, suites, suiteError };
}

function truncateSafeUtf16(input: string, maxLength: number): string {
  if (input.length <= maxLength) {
    return input;
  }
  if (maxLength <= 0) {
    return "";
  }
  let end = maxLength;
  const lastCodeUnit = input.charCodeAt(end - 1);
  // 避免截断 UTF-16 高代理项
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return input.slice(0, end).trimEnd();
}

export function buildTempSmokeTitle(originalTitle: string): string {
  const cleanedBase =
    originalTitle.replace(CONTROL_CHAR_GLOBAL_PATTERN, "").trim() || "dtdoc";

  const buildCandidate = (suffix: string): string => {
    const maxPrefixLen = MAX_DOCUMENT_TITLE_LENGTH - suffix.length;
    const prefix = truncateSafeUtf16(cleanedBase, maxPrefixLen) || "dtdoc";
    return `${prefix}${suffix}`.trim();
  };

  const primary = buildCandidate(PRIMARY_SMOKE_TITLE_SUFFIX);
  if (primary !== originalTitle) {
    return primary;
  }
  return buildCandidate(FALLBACK_SMOKE_TITLE_SUFFIX);
}

function countBlockTypes(blocks: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!Array.isArray(blocks)) {
    return counts;
  }
  for (const item of blocks) {
    if (isPlainObject(item) && typeof item.type === "string") {
      counts[item.type] = (counts[item.type] ?? 0) + 1;
    }
  }
  return counts;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runLiveWriteSmoke(
  argv: string[],
  options: LiveWriteSmokeOptions = {},
): Promise<LiveWriteSmokeRunResult> {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxCompactionAttempts = Math.max(
    1,
    options.maxCompactionAttempts ?? DEFAULT_MAX_COMPACTION_ATTEMPTS,
  );

  const redactor = new SecretRedactor();
  const knownSecrets = collectKnownSecretValues(env, redactor);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let secretLeakDetected = false;

  const emitStderr = (line: string): void => {
    const safeLine = redactor.redactString(line);
    const chunk = safeLine.endsWith("\n") ? safeLine : `${safeLine}\n`;
    stderrChunks.push(chunk);
    options.stderr?.write(chunk);
  };

  const emitReport = (
    report: LiveWriteSmokeReport,
    exitCode: number,
  ): LiveWriteSmokeRunResult => {
    const safeReport = redactor.redactValue(report);
    const serialized = `${JSON.stringify(safeReport, null, 2)}\n`;
    stdoutChunks.push(serialized);
    options.stdout?.write(serialized);
    return {
      exitCode,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      report: safeReport,
    };
  };

  const cliDeps: CliDependencies = {
    env,
    fetchImpl: options.fetchImpl,
    webSocketImpl: options.webSocketImpl,
  };

  const invokeDtdoc = async (args: string[]): Promise<CliRunResult> => {
    const res = await runCli(args, cliDeps);
    const leakReason = detectSecretLeak(
      `${res.stdout}\n${res.stderr}`,
      knownSecrets,
    );
    if (leakReason) {
      secretLeakDetected = true;
      emitStderr(`[smoke:live:write] 检测到凭据泄露：${leakReason}`);
    }
    return res;
  };

  const opts = parseWriteSmokeArgs(argv, env, repoRoot);

  if (opts.help) {
    const usage = [
      "用法: npm run smoke:live:write -- [<url|nodeId>] --allow-write [--suite core|inline|table-style|all] [--force] [--no-restore]",
      "说明: 未传 <url|nodeId> 时自动读取 DTDOC_SMOKE_DOC 或本地 .env.local。",
      "      --suite 支持逗号分隔组合（默认 core）：",
      "        - core        doc rename 往返闭环（finally 还原原标题）+ 全语法覆写与压缩回归",
      "        - inline      临时追加段落/表格并验证 --mode inline 压缩存活（finally 删除临时块）",
      "        - table-style 临时追加表格并验证 --mode table-style 设色/清色压缩存活（finally 删除临时块）",
      "        - all         依次执行 core,inline,table-style",
      "      --no-restore 仅保留 core 正文测试夹具，文档标题与临时探针块仍始终自动恢复/清理。",
    ].join("\n");
    const output = `${usage}\n`;
    stdoutChunks.push(output);
    options.stdout?.write(output);
    return {
      exitCode: 0,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
      report: {
        ok: true,
        secretLeakDetected: false,
        message: usage,
      },
    };
  }

  if (opts.suiteError) {
    emitStderr(`[smoke:live:write] ${opts.suiteError}`);
    return emitReport(
      {
        ok: false,
        secretLeakDetected,
        errorCode: "INVALID_ARGUMENT",
        message: opts.suiteError,
      },
      2,
    );
  }

  if (!opts.allowWrite) {
    const message =
      "为防止误覆写文档，本脚本必须显式传入 --allow-write 才可执行。";
    emitStderr(`[smoke:live:write] ${message}`);
    return emitReport(
      {
        ok: false,
        secretLeakDetected,
        errorCode: "INVALID_ARGUMENT",
        message,
      },
      2,
    );
  }

  if (!opts.targetRef) {
    const message =
      "缺少沙盒测试文档参数：请传入 <url|nodeId> 或在 .env.local 设置 DTDOC_SMOKE_DOC。";
    emitStderr(`[smoke:live:write] ${message}`);
    return emitReport(
      {
        ok: false,
        secretLeakDetected,
        errorCode: "INVALID_NODE_REF",
        message,
      },
      2,
    );
  }

  const targetRef = opts.targetRef;

  // 1. 认证探活
  const auth = await invokeDtdoc(["auth", "status"]);
  if (
    auth.exitCode !== 0 ||
    !auth.response.ok ||
    auth.response.data.authenticated !== true
  ) {
    const message = "网页会话无效，请先执行 dtdoc auth login。";
    emitStderr(`[smoke:live:write] ${message}`);
    return emitReport(
      {
        ok: false,
        secretLeakDetected,
        errorCode: !auth.response.ok ? auth.response.errorCode : "AUTH_EXPIRED",
        message,
      },
      3,
    );
  }

  // 2. 读取原文档状态（若含保留块且未传 --force，直接安全退出）
  const before = await invokeDtdoc([
    "doc",
    "read",
    targetRef,
    "--format",
    "json",
    "--omit-raw",
  ]);
  if (before.exitCode !== 0 || !before.response.ok) {
    const message = `写前读取失败：${!before.response.ok ? before.response.message : before.stderr}`;
    emitStderr(`[smoke:live:write] ${message}`);
    return emitReport(
      {
        ok: false,
        secretLeakDetected,
        errorCode: !before.response.ok
          ? before.response.errorCode
          : "PROTOCOL_ERROR",
        message,
      },
      before.exitCode || 1,
    );
  }

  const beforeData = before.response.data;
  const runCore = opts.suites.includes("core");
  const hasOpaqueBlocks = Boolean(beforeData.hasOpaqueBlocks);
  if (runCore && hasOpaqueBlocks && !opts.force) {
    const message =
      "目标文档包含保留块（Opaque Block），已中止写入；确认可清除时再传 --force。";
    emitStderr(`[smoke:live:write] ${message}`);
    return emitReport(
      {
        ok: false,
        suites: opts.suites,
        secretLeakDetected,
        errorCode: "UNSUPPORTED_OVERWRITE_RISK",
        message,
      },
      4,
    );
  }

  const originalTitle =
    typeof beforeData.title === "string" ? beforeData.title : "";
  const originalMarkdown =
    typeof beforeData.markdown === "string" ? beforeData.markdown : "";
  const canRestoreBody =
    opts.restore && !hasOpaqueBlocks && originalMarkdown.trim().length > 0;
  const baseRevision =
    typeof beforeData.revision === "number" ? beforeData.revision : 0;

  const tempTitle = buildTempSmokeTitle(originalTitle);
  const renameSummary: LiveWriteSmokeRenameSummary = {
    originalTitle,
    tempTitle,
    dryRunOk: false,
    applied: false,
    verified: false,
    restored: false,
    restoreVerified: false,
  };

  let renamedToTemp = false;
  const mismatches: string[] = [];
  let failureExitCode = 0;
  let failureErrorCode: ErrorCode | undefined;
  let failureMessage: string | undefined;

  let compactedData: Record<string, unknown> | undefined;
  let expectedBlockCount: number | undefined;
  let actualCounts: Record<string, number> | undefined;
  let restoredRevision: number | null = null;
  const suiteResults: Partial<
    Record<LiveWriteSmokeSuiteName, LiveWriteSmokeSuiteResult>
  > = {};

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-live-write-"));
  const fixturePath = path.join(tmpDir, "fixture.md");
  fs.writeFileSync(fixturePath, ALL_SYNTAX_FIXTURE, "utf8");

  const markFailure = (
    exitCode: number,
    errorCode: ErrorCode,
    message: string,
  ): void => {
    failureExitCode = exitCode || 1;
    failureErrorCode = errorCode;
    failureMessage = message;
    emitStderr(`[smoke:live:write] ${message}`);
  };

  const waitForCompactedRead = async (): Promise<
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; exitCode: number; errorCode: ErrorCode; message: string }
  > => {
    let lastData: Record<string, unknown> | undefined;
    for (let attempt = 1; attempt <= maxCompactionAttempts; attempt += 1) {
      const rd = await invokeDtdoc([
        "doc",
        "read",
        targetRef,
        "--format",
        "json",
        "--omit-raw",
      ]);
      if (rd.exitCode !== 0 || !rd.response.ok) {
        return {
          ok: false,
          exitCode: rd.exitCode || 1,
          errorCode: !rd.response.ok ? rd.response.errorCode : "PROTOCOL_ERROR",
          message: `回读失败：${!rd.response.ok ? rd.response.message : rd.stderr}`,
        };
      }
      lastData = rd.response.data;
      if (lastData.appliedDeltaCount === 0) {
        return { ok: true, data: lastData };
      }
      if (attempt < maxCompactionAttempts) {
        await sleep(pollIntervalMs);
      }
    }
    return lastData
      ? { ok: true, data: lastData }
      : {
          ok: false,
          exitCode: 1,
          errorCode: "PROTOCOL_ERROR",
          message: "回读未返回有效数据",
        };
  };

  const extractBlocks = (
    data: Record<string, unknown>,
  ): Array<Record<string, unknown>> =>
    Array.isArray(data.blocks)
      ? data.blocks.filter((b): b is Record<string, unknown> => isPlainObject(b))
      : [];

  const cleanupTempBlocks = async (
    tempBlockIds: readonly string[],
  ): Promise<{ cleanedUp: boolean; cleanupError?: string }> => {
    if (tempBlockIds.length === 0) {
      return { cleanedUp: true };
    }
    const errors: string[] = [];
    for (const blockId of [...tempBlockIds].reverse()) {
      try {
        const readRes = await invokeDtdoc([
          "doc",
          "read",
          targetRef,
          "--format",
          "json",
          "--omit-raw",
        ]);
        if (readRes.exitCode !== 0 || !readRes.response.ok) {
          errors.push(`清理前读取失败（${blockId}）`);
          continue;
        }
        const currentBlocks = extractBlocks(readRes.response.data);
        const stillExists = currentBlocks.some((b) => b.blockId === blockId);
        if (!stillExists) {
          continue;
        }
        const rev =
          typeof readRes.response.data.revision === "number"
            ? readRes.response.data.revision
            : undefined;
        const delArgs = [
          "doc",
          "update",
          targetRef,
          "--mode",
          "delete",
          "--block-id",
          blockId,
          ...(rev !== undefined ? ["--revision", String(rev)] : []),
          "--force",
          "--yes",
        ];
        const delRes = await invokeDtdoc(delArgs);
        if (delRes.exitCode !== 0 || !delRes.response.ok) {
          const msg = !delRes.response.ok
            ? `${delRes.response.errorCode}: ${delRes.response.message}`
            : `exitCode=${delRes.exitCode}`;
          errors.push(`删除临时块 ${blockId} 失败：${msg}`);
        }
      } catch (err) {
        errors.push(
          `删除临时块 ${blockId} 异常：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const finalRead = await waitForCompactedRead();
    if (finalRead.ok) {
      const remaining = extractBlocks(finalRead.data)
        .map((b) => (typeof b.blockId === "string" ? b.blockId : ""))
        .filter((id) => tempBlockIds.includes(id));
      if (remaining.length > 0) {
        errors.push(`清理后仍残留临时块：${remaining.join(", ")}`);
      }
    }

    if (errors.length > 0) {
      const cleanupError = errors.join("；");
      emitStderr(`[smoke:live:write] ${cleanupError}`);
      return { cleanedUp: false, cleanupError };
    }
    return { cleanedUp: true };
  };

  const runInlineSuite = async (): Promise<LiveWriteSmokeSuiteResult> => {
    const suiteMismatches: string[] = [];
    const tempBlockIds: string[] = [];
    let lastCompacted: Record<string, unknown> | undefined;

    try {
      const initialRead = await waitForCompactedRead();
      if (!initialRead.ok) {
        suiteMismatches.push(`inline 预读失败：${initialRead.message}`);
        return {
          ok: false,
          compacted: false,
          cleanedUp: true,
          mismatches: suiteMismatches,
        };
      }
      const existingIds = new Set(
        extractBlocks(initialRead.data)
          .map((b) => (typeof b.blockId === "string" ? b.blockId : ""))
          .filter(Boolean),
      );
      const rev0 =
        typeof initialRead.data.revision === "number"
          ? initialRead.data.revision
          : 0;

      const seedContent = [
        "[dtdoc-smoke-inline] 段内原词",
        "",
        "| 列一 | 列二 |",
        "| --- | --- |",
        "| 单元格原词 | 保留 |",
      ].join("\n");
      const appendRes = await invokeDtdoc([
        "doc",
        "update",
        targetRef,
        "--mode",
        "append",
        "--content",
        seedContent,
        "--revision",
        String(rev0),
        "--yes",
      ]);
      if (appendRes.exitCode !== 0 || !appendRes.response.ok) {
        suiteMismatches.push(
          `inline 探针块追加失败：${!appendRes.response.ok ? appendRes.response.message : appendRes.stderr}`,
        );
        return {
          ok: false,
          compacted: false,
          cleanedUp: true,
          mismatches: suiteMismatches,
        };
      }

      const afterAppend = await waitForCompactedRead();
      if (!afterAppend.ok) {
        suiteMismatches.push(`inline 追加后回读失败：${afterAppend.message}`);
        return {
          ok: false,
          compacted: false,
          cleanedUp: true,
          mismatches: suiteMismatches,
        };
      }
      lastCompacted = afterAppend.data;
      const newBlocks = extractBlocks(afterAppend.data).filter(
        (b) => typeof b.blockId === "string" && !existingIds.has(b.blockId),
      );
      for (const b of newBlocks) {
        if (typeof b.blockId === "string") {
          tempBlockIds.push(b.blockId);
        }
      }
      const paraBlock = newBlocks.find(
        (b) => b.type === "paragraph" && typeof b.blockId === "string",
      );
      const tableBlock = newBlocks.find(
        (b) => b.type === "table" && typeof b.blockId === "string",
      );
      if (!paraBlock || !tableBlock) {
        suiteMismatches.push("inline 未找到追加的探针段落或表格块");
        return {
          ok: false,
          compacted: afterAppend.data.appliedDeltaCount === 0,
          cleanedUp: false,
          mismatches: suiteMismatches,
        };
      }

      const paraId = paraBlock.blockId as string;
      const tableId = tableBlock.blockId as string;

      // 1. 段尾追加
      const rev1 =
        typeof afterAppend.data.revision === "number"
          ? afterAppend.data.revision
          : rev0 + 1;
      const step1 = await invokeDtdoc([
        "doc",
        "update",
        targetRef,
        "--mode",
        "inline",
        "--block-id",
        paraId,
        "--content",
        "（已追加）",
        "--revision",
        String(rev1),
        "--yes",
      ]);
      if (step1.exitCode !== 0 || !step1.response.ok) {
        suiteMismatches.push(
          `inline 段尾追加失败：${!step1.response.ok ? step1.response.message : step1.stderr}`,
        );
      }

      const afterStep1 = await waitForCompactedRead();
      if (!afterStep1.ok) {
        suiteMismatches.push(`inline 段尾追加回读失败：${afterStep1.message}`);
      } else {
        lastCompacted = afterStep1.data;
        const p1 = extractBlocks(afterStep1.data).find((b) => b.blockId === paraId);
        if (
          afterStep1.data.appliedDeltaCount !== 0 ||
          typeof p1?.text !== "string" ||
          !p1.text.includes("段内原词（已追加）")
        ) {
          suiteMismatches.push(
            `inline 段尾追加压缩核验失败（appliedDeltaCount=${String(afterStep1.data.appliedDeltaCount)}，text=${String(p1?.text ?? "")}）`,
          );
        }
      }

      // 2. 段内替换
      if (suiteMismatches.length === 0 && lastCompacted) {
        const rev2 =
          typeof lastCompacted.revision === "number"
            ? lastCompacted.revision
            : rev1 + 1;
        const step2 = await invokeDtdoc([
          "doc",
          "update",
          targetRef,
          "--mode",
          "inline",
          "--block-id",
          paraId,
          "--match",
          "段内原词",
          "--content",
          "段内新词",
          "--revision",
          String(rev2),
          "--yes",
        ]);
        if (step2.exitCode !== 0 || !step2.response.ok) {
          suiteMismatches.push(
            `inline 段内替换失败：${!step2.response.ok ? step2.response.message : step2.stderr}`,
          );
        }
        const afterStep2 = await waitForCompactedRead();
        if (!afterStep2.ok) {
          suiteMismatches.push(`inline 段内替换回读失败：${afterStep2.message}`);
        } else {
          lastCompacted = afterStep2.data;
          const p2 = extractBlocks(afterStep2.data).find((b) => b.blockId === paraId);
          if (
            afterStep2.data.appliedDeltaCount !== 0 ||
            typeof p2?.text !== "string" ||
            !p2.text.includes("段内新词（已追加）")
          ) {
            suiteMismatches.push(
              `inline 段内替换压缩核验失败（appliedDeltaCount=${String(afterStep2.data.appliedDeltaCount)}，text=${String(p2?.text ?? "")}）`,
            );
          }
        }
      }

      // 3. 表格单元格替换
      if (suiteMismatches.length === 0 && lastCompacted) {
        const rev3 =
          typeof lastCompacted.revision === "number"
            ? lastCompacted.revision
            : rev1 + 2;
        const step3 = await invokeDtdoc([
          "doc",
          "update",
          targetRef,
          "--mode",
          "inline",
          "--block-id",
          tableId,
          "--row",
          "2",
          "--column",
          "1",
          "--match",
          "单元格原词",
          "--content",
          "单元格新词",
          "--revision",
          String(rev3),
          "--yes",
        ]);
        if (step3.exitCode !== 0 || !step3.response.ok) {
          suiteMismatches.push(
            `inline 表格单元格替换失败：${!step3.response.ok ? step3.response.message : step3.stderr}`,
          );
        }
        const afterStep3 = await waitForCompactedRead();
        if (!afterStep3.ok) {
          suiteMismatches.push(`inline 表格替换回读失败：${afterStep3.message}`);
        } else {
          lastCompacted = afterStep3.data;
          const t3 = extractBlocks(afterStep3.data).find((b) => b.blockId === tableId);
          const cells =
            isPlainObject(t3?.table) && Array.isArray(t3.table.cells)
              ? t3.table.cells
              : [];
          const cell21 = cells.find(
            (c): c is Record<string, unknown> =>
              isPlainObject(c) && c.row === 2 && c.column === 1,
          );
          if (
            afterStep3.data.appliedDeltaCount !== 0 ||
            cell21?.textPreview !== "单元格新词"
          ) {
            suiteMismatches.push(
              `inline 表格单元格压缩核验失败（appliedDeltaCount=${String(afterStep3.data.appliedDeltaCount)}，cell(2,1)=${String(cell21?.textPreview ?? "")}）`,
            );
          }
        }
      }
    } catch (err) {
      suiteMismatches.push(
        `inline 套件异常：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      const cleanup = await cleanupTempBlocks(tempBlockIds);
      if (!cleanup.cleanedUp && cleanup.cleanupError) {
        suiteMismatches.push(cleanup.cleanupError);
      }
    }

    const appliedDeltaCount =
      typeof lastCompacted?.appliedDeltaCount === "number"
        ? lastCompacted.appliedDeltaCount
        : undefined;
    const compacted = appliedDeltaCount === 0;
    const cleanedUp = !suiteMismatches.some(
      (m) => m.includes("删除临时块") || m.includes("残留临时块"),
    );
    return {
      ok: suiteMismatches.length === 0 && compacted && cleanedUp,
      compacted,
      cleanedUp,
      ...(typeof lastCompacted?.revision === "number"
        ? { revision: lastCompacted.revision }
        : {}),
      ...(typeof lastCompacted?.baseVersion === "number"
        ? { baseVersion: lastCompacted.baseVersion }
        : {}),
      ...(appliedDeltaCount !== undefined ? { appliedDeltaCount } : {}),
      ...(suiteMismatches.length > 0 ? { mismatches: suiteMismatches } : {}),
    };
  };

  const runTableStyleSuite = async (): Promise<LiveWriteSmokeSuiteResult> => {
    const suiteMismatches: string[] = [];
    const tempBlockIds: string[] = [];
    let lastCompacted: Record<string, unknown> | undefined;

    try {
      const initialRead = await waitForCompactedRead();
      if (!initialRead.ok) {
        suiteMismatches.push(`table-style 预读失败：${initialRead.message}`);
        return {
          ok: false,
          compacted: false,
          cleanedUp: true,
          mismatches: suiteMismatches,
        };
      }
      const existingIds = new Set(
        extractBlocks(initialRead.data)
          .map((b) => (typeof b.blockId === "string" ? b.blockId : ""))
          .filter(Boolean),
      );
      const rev0 =
        typeof initialRead.data.revision === "number"
          ? initialRead.data.revision
          : 0;

      const seedTable = [
        "| 项 | 状态 |",
        "| --- | --- |",
        "| 表格着色探针 | 待验 |",
      ].join("\n");
      const appendRes = await invokeDtdoc([
        "doc",
        "update",
        targetRef,
        "--mode",
        "append",
        "--content",
        seedTable,
        "--revision",
        String(rev0),
        "--yes",
      ]);
      if (appendRes.exitCode !== 0 || !appendRes.response.ok) {
        suiteMismatches.push(
          `table-style 探针表格追加失败：${!appendRes.response.ok ? appendRes.response.message : appendRes.stderr}`,
        );
        return {
          ok: false,
          compacted: false,
          cleanedUp: true,
          mismatches: suiteMismatches,
        };
      }

      const afterAppend = await waitForCompactedRead();
      if (!afterAppend.ok) {
        suiteMismatches.push(`table-style 追加后回读失败：${afterAppend.message}`);
        return {
          ok: false,
          compacted: false,
          cleanedUp: true,
          mismatches: suiteMismatches,
        };
      }
      lastCompacted = afterAppend.data;
      const newBlocks = extractBlocks(afterAppend.data).filter(
        (b) => typeof b.blockId === "string" && !existingIds.has(b.blockId),
      );
      for (const b of newBlocks) {
        if (typeof b.blockId === "string") {
          tempBlockIds.push(b.blockId);
        }
      }
      const tableBlock = newBlocks.find(
        (b) => b.type === "table" && typeof b.blockId === "string",
      );
      if (!tableBlock) {
        suiteMismatches.push("table-style 未找到追加的探针表格块");
        return {
          ok: false,
          compacted: afterAppend.data.appliedDeltaCount === 0,
          cleanedUp: false,
          mismatches: suiteMismatches,
        };
      }
      const tableId = tableBlock.blockId as string;

      // 1. 设色（原生语义色 blue + 任意 #RRGGBB 双维度）
      const rev1 =
        typeof afterAppend.data.revision === "number"
          ? afterAppend.data.revision
          : rev0 + 1;
      const setPayload = JSON.stringify({
        rules: [
          { row: 1, background: "blue", textColor: "blue" },
          {
            cell: { row: 2, column: 2 },
            background: "#E6F7FF",
            textColor: "#123456",
          },
        ],
      });
      const setRes = await invokeDtdoc([
        "doc",
        "update",
        targetRef,
        "--mode",
        "table-style",
        "--block-id",
        tableId,
        "--content",
        setPayload,
        "--revision",
        String(rev1),
        "--yes",
      ]);
      if (setRes.exitCode !== 0 || !setRes.response.ok) {
        suiteMismatches.push(
          `table-style 设色失败：${!setRes.response.ok ? setRes.response.message : setRes.stderr}`,
        );
      }

      const afterSet = await waitForCompactedRead();
      if (!afterSet.ok) {
        suiteMismatches.push(`table-style 设色后回读失败：${afterSet.message}`);
      } else {
        lastCompacted = afterSet.data;
        const styledBlock = extractBlocks(afterSet.data).find(
          (b) => b.blockId === tableId,
        );
        const cells =
          isPlainObject(styledBlock?.table) &&
          Array.isArray(styledBlock.table.cells)
            ? styledBlock.table.cells.filter(isPlainObject)
            : [];
        const findCell = (r: number, c: number) =>
          cells.find((cell) => cell.row === r && cell.column === c);
        const c11 = findCell(1, 1);
        const c12 = findCell(1, 2);
        const c21 = findCell(2, 1);
        const c22 = findCell(2, 2);
        if (
          afterSet.data.appliedDeltaCount !== 0 ||
          styledBlock?.opaque !== true ||
          c11?.background !== "#E8F2FE" ||
          c11?.textColor !== "#1564DC" ||
          c12?.background !== "#E8F2FE" ||
          c12?.textColor !== "#1564DC" ||
          c21?.background !== null ||
          c21?.textColor !== null ||
          c22?.background !== "#E6F7FF" ||
          c22?.textColor !== "#123456"
        ) {
          suiteMismatches.push(
            `table-style 设色压缩核验未通过（appliedDeltaCount=${String(afterSet.data.appliedDeltaCount)}，opaque=${String(styledBlock?.opaque)}）`,
          );
        }
      }

      // 2. 清色并验证回归无损简单表格
      if (suiteMismatches.length === 0 && lastCompacted) {
        const rev2 =
          typeof lastCompacted.revision === "number"
            ? lastCompacted.revision
            : rev1 + 1;
        const clearPayload = JSON.stringify({
          rules: [
            { row: 1, background: "none", textColor: "none" },
            { cell: { row: 2, column: 2 }, background: "none", textColor: "none" },
          ],
        });
        const clearRes = await invokeDtdoc([
          "doc",
          "update",
          targetRef,
          "--mode",
          "table-style",
          "--block-id",
          tableId,
          "--content",
          clearPayload,
          "--revision",
          String(rev2),
          "--yes",
        ]);
        if (clearRes.exitCode !== 0 || !clearRes.response.ok) {
          suiteMismatches.push(
            `table-style 清色失败：${!clearRes.response.ok ? clearRes.response.message : clearRes.stderr}`,
          );
        }

        const afterClear = await waitForCompactedRead();
        if (!afterClear.ok) {
          suiteMismatches.push(`table-style 清色后回读失败：${afterClear.message}`);
        } else {
          lastCompacted = afterClear.data;
          const clearedBlock = extractBlocks(afterClear.data).find(
            (b) => b.blockId === tableId,
          );
          const cells =
            isPlainObject(clearedBlock?.table) &&
            Array.isArray(clearedBlock.table.cells)
              ? clearedBlock.table.cells.filter(isPlainObject)
              : [];
          const allCleared =
            cells.length === 4 &&
            cells.every(
              (cell) => cell.background === null && cell.textColor === null,
            );
          if (
            afterClear.data.appliedDeltaCount !== 0 ||
            clearedBlock?.opaque !== false ||
            !allCleared
          ) {
            suiteMismatches.push(
              `table-style 清色压缩核验未通过（appliedDeltaCount=${String(afterClear.data.appliedDeltaCount)}，opaque=${String(clearedBlock?.opaque)}）`,
            );
          }
        }
      }
    } catch (err) {
      suiteMismatches.push(
        `table-style 套件异常：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      const cleanup = await cleanupTempBlocks(tempBlockIds);
      if (!cleanup.cleanedUp && cleanup.cleanupError) {
        suiteMismatches.push(cleanup.cleanupError);
      }
    }

    const appliedDeltaCount =
      typeof lastCompacted?.appliedDeltaCount === "number"
        ? lastCompacted.appliedDeltaCount
        : undefined;
    const compacted = appliedDeltaCount === 0;
    const cleanedUp = !suiteMismatches.some(
      (m) => m.includes("删除临时块") || m.includes("残留临时块"),
    );
    return {
      ok: suiteMismatches.length === 0 && compacted && cleanedUp,
      compacted,
      cleanedUp,
      ...(typeof lastCompacted?.revision === "number"
        ? { revision: lastCompacted.revision }
        : {}),
      ...(typeof lastCompacted?.baseVersion === "number"
        ? { baseVersion: lastCompacted.baseVersion }
        : {}),
      ...(appliedDeltaCount !== undefined ? { appliedDeltaCount } : {}),
      ...(suiteMismatches.length > 0 ? { mismatches: suiteMismatches } : {}),
    };
  };

  try {
    if (runCore) {
      // 3A. doc rename --dry-run 预检（使用 --flag=value 形式，兼容 -- 开头的原标题）
      const renameDry = await invokeDtdoc([
        "doc",
        "rename",
        targetRef,
        `--title=${tempTitle}`,
        `--expected-title=${originalTitle}`,
        "--dry-run",
      ]);
      if (
        renameDry.exitCode !== 0 ||
        !renameDry.response.ok ||
        renameDry.response.data.dryRun !== true ||
        renameDry.response.data.applied !== false ||
        renameDry.response.data.unchanged !== false
      ) {
        const detail = !renameDry.response.ok
          ? renameDry.response.message
          : "返回字段不符合预期（预期 dryRun=true, applied=false, unchanged=false）";
        markFailure(
          renameDry.exitCode || 1,
          !renameDry.response.ok
            ? renameDry.response.errorCode
            : "PROTOCOL_ERROR",
          `doc rename --dry-run 失败：${detail}`,
        );
      } else {
        renameSummary.dryRunOk = true;
      }

      // 3B. doc rename 正式改名为临时标题并回读核验
      if (failureExitCode === 0) {
        const renameApply = await invokeDtdoc([
          "doc",
          "rename",
          targetRef,
          `--title=${tempTitle}`,
          `--expected-title=${originalTitle}`,
          "--yes",
        ]);
        if (!renameApply.response.ok) {
          if (renameApply.response.errorCode === "WRITE_VERIFICATION_FAILED") {
            // 远端可能已部分生效，进入 finally 尝试还原原标题
            renamedToTemp = true;
          }
          markFailure(
            renameApply.exitCode || 1,
            renameApply.response.errorCode,
            `doc rename 失败：${renameApply.response.errorCode} - ${renameApply.response.message}`,
          );
        } else {
          const rData = renameApply.response.data;
          const verif = isPlainObject(rData.verification)
            ? rData.verification
            : undefined;
          if (rData.applied === true) {
            renamedToTemp = true;
            renameSummary.applied = true;
          }
          if (
            rData.applied === true &&
            rData.verified === true &&
            verif?.readBackTitle === tempTitle
          ) {
            renameSummary.verified = true;
          } else {
            markFailure(
              6,
              "WRITE_VERIFICATION_FAILED",
              `doc rename 回读校验未通过：applied=${String(rData.applied)}, verified=${String(rData.verified)}, readBackTitle=${String(verif?.readBackTitle ?? "")}`,
            );
          }
        }
      }

      // 4. 正文 overwrite --dry-run 获取预期块清单
      let expectedBlocks: unknown[] = [];
      let expectedCounts: Record<string, number> = {};
      if (failureExitCode === 0) {
        const dry = await invokeDtdoc([
          "doc",
          "update",
          targetRef,
          "--mode",
          "overwrite",
          "--content-file",
          fixturePath,
          "--revision",
          String(baseRevision),
          ...(opts.force ? ["--force"] : []),
          "--dry-run",
        ]);
        if (dry.exitCode !== 0 || !dry.response.ok) {
          markFailure(
            dry.exitCode || 1,
            !dry.response.ok ? dry.response.errorCode : "PROTOCOL_ERROR",
            `dry-run 失败：${!dry.response.ok ? dry.response.message : dry.stderr}`,
          );
        } else {
          expectedBlocks = Array.isArray(dry.response.data.addedBlocks)
            ? dry.response.data.addedBlocks
            : [];
          expectedBlockCount = expectedBlocks.length;
          expectedCounts = countBlockTypes(expectedBlocks);
        }
      }

      // 5. 正文 overwrite 正式写入
      if (failureExitCode === 0) {
        const upd = await invokeDtdoc([
          "doc",
          "update",
          targetRef,
          "--mode",
          "overwrite",
          "--content-file",
          fixturePath,
          "--revision",
          String(baseRevision),
          ...(opts.force ? ["--force"] : []),
          "--yes",
        ]);
        if (
          upd.exitCode !== 0 ||
          !upd.response.ok ||
          upd.response.data.verified !== true
        ) {
          const errCode = !upd.response.ok
            ? upd.response.errorCode
            : "WRITE_VERIFICATION_FAILED";
          const errMsg = !upd.response.ok
            ? upd.response.message
            : "verified !== true";
          markFailure(
            upd.exitCode || 1,
            errCode,
            `写入或写后校验失败：${errCode} - ${errMsg}`,
          );
        }
      }

      // 6. 等待服务端快照压缩并独立回读核验
      if (failureExitCode === 0) {
        const compactedRead = await waitForCompactedRead();
        if (!compactedRead.ok) {
          markFailure(
            compactedRead.exitCode,
            compactedRead.errorCode,
            compactedRead.message,
          );
        } else {
          compactedData = compactedRead.data;
        }
      }

      if (failureExitCode === 0 && compactedData) {
        actualCounts = countBlockTypes(compactedData.blocks);
        const appliedDeltaCount =
          typeof compactedData.appliedDeltaCount === "number"
            ? compactedData.appliedDeltaCount
            : -1;
        const actualBlockCount =
          typeof compactedData.blockCount === "number"
            ? compactedData.blockCount
            : Array.isArray(compactedData.blocks)
              ? compactedData.blocks.length
              : 0;

        if (appliedDeltaCount !== 0) {
          mismatches.push(
            `未在超时前完成服务端快照压缩（appliedDeltaCount=${appliedDeltaCount}）`,
          );
        }
        if (compactedData.title !== tempTitle) {
          mismatches.push(
            `正文覆写后文档标题意外变更：预期 "${tempTitle}"，实际 "${String(compactedData.title ?? "")}"`,
          );
        }
        if (actualBlockCount !== expectedBlocks.length) {
          mismatches.push(
            `总块数不匹配：预期 ${expectedBlocks.length}，实际 ${actualBlockCount}`,
          );
        }
        for (const type of new Set([
          ...Object.keys(expectedCounts),
          ...Object.keys(actualCounts),
        ])) {
          if ((expectedCounts[type] ?? 0) !== (actualCounts[type] ?? 0)) {
            mismatches.push(
              `块类型 ${type} 不匹配：预期 ${expectedCounts[type] ?? 0}，实际 ${actualCounts[type] ?? 0}`,
            );
          }
        }
        const markdownText =
          typeof compactedData.markdown === "string"
            ? compactedData.markdown
            : "";
        for (const needle of EXPECTED_CONTENT_NEEDLES) {
          if (!markdownText.includes(needle)) {
            mismatches.push(`回读正文缺失预期内容：${needle}`);
          }
        }

        // 7. 自动恢复原文档正文（仅当开启 --restore 且原文档无保留块）
        if (canRestoreBody) {
          const restorePath = path.join(tmpDir, "restore.md");
          fs.writeFileSync(restorePath, originalMarkdown, "utf8");
          const compactedRevision =
            typeof compactedData.revision === "number"
              ? compactedData.revision
              : baseRevision;
          const restoreRes = await invokeDtdoc([
            "doc",
            "update",
            targetRef,
            "--mode",
            "overwrite",
            "--content-file",
            restorePath,
            "--revision",
            String(compactedRevision),
            "--yes",
          ]);
          if (
            restoreRes.exitCode === 0 &&
            restoreRes.response.ok &&
            typeof restoreRes.response.data.newRevision === "number"
          ) {
            restoredRevision = restoreRes.response.data.newRevision;
          } else {
            const msg = !restoreRes.response.ok
              ? restoreRes.response.message
              : "unknown";
            mismatches.push(`测试后恢复原文档失败：${msg}`);
          }
        }
      }
    }

    // 7B. 可选执行 inline / table-style 压缩回归套件（各自在 finally 内清理临时块）
    if (failureExitCode === 0 && opts.suites.includes("inline")) {
      const inlineResult = await runInlineSuite();
      suiteResults.inline = inlineResult;
      if (inlineResult.mismatches?.length) {
        mismatches.push(...inlineResult.mismatches);
      }
    }
    if (failureExitCode === 0 && opts.suites.includes("table-style")) {
      const tableStyleResult = await runTableStyleSuite();
      suiteResults["table-style"] = tableStyleResult;
      if (tableStyleResult.mismatches?.length) {
        mismatches.push(...tableStyleResult.mismatches);
      }
    }
  } catch (err) {
    const message = `未预期错误：${err instanceof Error ? err.message : String(err)}`;
    markFailure(1, "PROTOCOL_ERROR", message);
  } finally {
    // 8. 无条件恢复沙盒文档原标题并回读核验（无论中途是否失败、是否传 --no-restore）
    if (renamedToTemp) {
      try {
        const restoreRename = await invokeDtdoc([
          "doc",
          "rename",
          targetRef,
          `--title=${originalTitle}`,
          "--yes",
        ]);
        if (restoreRename.exitCode === 0 && restoreRename.response.ok) {
          const rData = restoreRename.response.data;
          const rVerif = isPlainObject(rData.verification)
            ? rData.verification
            : undefined;
          const verifiedByApply =
            rData.verified === true && rVerif?.readBackTitle === originalTitle;
          const verifiedByNoop =
            rData.unchanged === true && rData.oldTitle === originalTitle;
          if (verifiedByApply || verifiedByNoop) {
            renameSummary.restored = true;
            renameSummary.restoreVerified = true;
          } else {
            renameSummary.restored = Boolean(rData.applied || rData.unchanged);
            renameSummary.restoreVerified = false;
            const reason = `恢复原标题回读校验未通过：readBackTitle=${String(rVerif?.readBackTitle ?? rData.oldTitle ?? "")}`;
            renameSummary.restoreError = reason;
            mismatches.push(reason);
            emitStderr(`[smoke:live:write] ${reason}`);
          }
        } else {
          const reason = !restoreRename.response.ok
            ? `${restoreRename.response.errorCode}: ${restoreRename.response.message}`
            : `exitCode=${restoreRename.exitCode}`;
          renameSummary.restored = false;
          renameSummary.restoreVerified = false;
          renameSummary.restoreError = reason;
          mismatches.push(`恢复原文档标题失败：${reason}`);
          emitStderr(`[smoke:live:write] 恢复原文档标题失败：${reason}`);
        }
      } catch (restoreErr) {
        const reason =
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        renameSummary.restored = false;
        renameSummary.restoreVerified = false;
        renameSummary.restoreError = reason;
        mismatches.push(`恢复原文档标题异常：${reason}`);
        emitStderr(`[smoke:live:write] 恢复原文档标题异常：${reason}`);
      }
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (runCore) {
    const coreCompacted = compactedData?.appliedDeltaCount === 0;
    suiteResults.core = {
      ok:
        failureExitCode === 0 &&
        coreCompacted &&
        renameSummary.dryRunOk &&
        renameSummary.applied &&
        renameSummary.verified &&
        renameSummary.restored &&
        renameSummary.restoreVerified &&
        mismatches.length === 0,
      compacted: coreCompacted,
      cleanedUp: renameSummary.restoreVerified,
      ...(typeof compactedData?.revision === "number"
        ? { revision: compactedData.revision }
        : {}),
      ...(typeof compactedData?.baseVersion === "number"
        ? { baseVersion: compactedData.baseVersion }
        : {}),
      ...(typeof compactedData?.appliedDeltaCount === "number"
        ? { appliedDeltaCount: compactedData.appliedDeltaCount }
        : {}),
    };
  }

  if (secretLeakDetected) {
    mismatches.push("输出检测到未脱敏凭据泄露");
  }

  const allSelectedSuitesOk = opts.suites.every(
    (name) =>
      suiteResults[name]?.ok === true && suiteResults[name]?.cleanedUp === true,
  );

  const ok =
    failureExitCode === 0 &&
    !secretLeakDetected &&
    mismatches.length === 0 &&
    allSelectedSuitesOk &&
    (!runCore ||
      (renameSummary.dryRunOk &&
        renameSummary.applied &&
        renameSummary.verified &&
        renameSummary.restored &&
        renameSummary.restoreVerified));

  const finalExitCode = ok ? 0 : failureExitCode || (secretLeakDetected ? 6 : 1);

  const report: LiveWriteSmokeReport = {
    ok,
    suites: opts.suites,
    suiteResults,
    ...(compactedData
      ? {
          compacted: compactedData.appliedDeltaCount === 0,
          testedRevision:
            typeof compactedData.revision === "number"
              ? compactedData.revision
              : undefined,
          baseVersion:
            typeof compactedData.baseVersion === "number"
              ? compactedData.baseVersion
              : undefined,
          appliedDeltaCount:
            typeof compactedData.appliedDeltaCount === "number"
              ? compactedData.appliedDeltaCount
              : undefined,
          actualBlockCount:
            typeof compactedData.blockCount === "number"
              ? compactedData.blockCount
              : undefined,
        }
      : {}),
    ...(expectedBlockCount !== undefined ? { expectedBlockCount } : {}),
    ...(actualCounts ? { blockTypes: actualCounts } : {}),
    ...(compactedData ? { restored: restoredRevision !== null } : {}),
    ...(restoredRevision !== null ? { restoredRevision } : {}),
    ...(runCore ? { rename: renameSummary } : {}),
    secretLeakDetected,
    ...(failureErrorCode ? { errorCode: failureErrorCode } : {}),
    ...(failureMessage ? { message: failureMessage } : {}),
    ...(mismatches.length > 0 ? { mismatches } : {}),
  };

  return emitReport(report, finalExitCode);
}
