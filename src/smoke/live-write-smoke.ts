import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadWebSession, parseCookieHeader } from "../auth/session-store.js";
import type { ErrorCode } from "../cli/errors.js";
import {
  runCli,
  type CliDependencies,
  type CliRunResult,
  type OutputWriter,
} from "../cli/run-cli.js";
import { resolveRuntimeConfig } from "../config/runtime.js";
import { MAX_DOCUMENT_TITLE_LENGTH } from "../doc/rename-pipeline.js";
import {
  extractSensitiveCookieValues,
  SecretRedactor,
} from "../security/redaction.js";
import { isPlainObject } from "../utils/guards.js";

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

export interface LiveWriteSmokeReport {
  ok: boolean;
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

const UNREDACTED_SECRET_PATTERNS: RegExp[] = [
  /\b(?:doc_atoken|XSRF-TOKEN|x-xsrf-token|a-token|accessToken|access_token)\s*[:=]\s*(?!<REDACTED>)[^\s;,"'{}<>]{6,}/i,
  /"(?:doc_atoken|XSRF-TOKEN|x-xsrf-token|a-token|accessToken|access_token)"\s*:\s*"(?!<REDACTED>)[^"]{6,}"/i,
  /[?&](?:token|accessToken|access_token)=(?!<REDACTED>)[^&\s"'<>]{6,}/i,
];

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

  return { targetRef, allowWrite, force, restore, help };
}

function collectKnownSecretValues(
  env: NodeJS.ProcessEnv,
  redactor: SecretRedactor,
): string[] {
  const config = resolveRuntimeConfig(env);
  const literals = new Set<string>();

  if (config.cookieEnv) {
    redactor.registerCookieHeader(config.cookieEnv);
    for (const secret of extractSensitiveCookieValues(
      parseCookieHeader(config.cookieEnv),
      config.cookieEnv,
    )) {
      literals.add(secret);
    }
  }

  try {
    const session = loadWebSession(
      config.sessionPath,
      config.cookieEnv,
      redactor,
    );
    if (session) {
      for (const secret of extractSensitiveCookieValues(
        session.cookies,
        session.cookieHeader,
      )) {
        literals.add(secret);
      }
      if (session.xsrfToken && session.xsrfToken.trim().length >= 4) {
        literals.add(session.xsrfToken.trim());
      }
    }
  } catch {
    // 会话缺失或损坏交由 auth status 步骤统一报错
  }

  return [...literals];
}

function detectSecretLeak(
  rawText: string,
  knownSecrets: readonly string[],
): string | undefined {
  for (const secret of knownSecrets) {
    if (rawText.includes(secret)) {
      return "输出包含未脱敏的本地网页会话 Cookie 或令牌明文";
    }
  }
  for (const pattern of UNREDACTED_SECRET_PATTERNS) {
    if (pattern.test(rawText)) {
      return "输出包含疑似未脱敏凭据模式（token/accessToken/XSRF-TOKEN）";
    }
  }
  return undefined;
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
  // eslint-disable-next-line no-control-regex
  const cleanedBase = originalTitle.replace(/[\u0000-\u001f\u007f]/g, "").trim() || "dtdoc";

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
      "用法: npm run smoke:live:write -- [<url|nodeId>] --allow-write [--force] [--no-restore]",
      "说明: 未传 <url|nodeId> 时自动读取 DTDOC_SMOKE_DOC 或本地 .env.local。",
      "      流程覆盖 doc rename 往返闭环（finally 无条件还原原标题）及正文全语法覆写与服务端快照压缩回归。",
      "      --no-restore 仅保留正文测试夹具，文档标题仍始终自动恢复为原名。",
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
  const hasOpaqueBlocks = Boolean(beforeData.hasOpaqueBlocks);
  if (hasOpaqueBlocks && !opts.force) {
    const message =
      "目标文档包含保留块（Opaque Block），已中止写入；确认可清除时再传 --force。";
    emitStderr(`[smoke:live:write] ${message}`);
    return emitReport(
      {
        ok: false,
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

  try {
    // 3A. doc rename --dry-run 预检
    const renameDry = await invokeDtdoc([
      "doc",
      "rename",
      targetRef,
      "--title",
      tempTitle,
      "--expected-title",
      originalTitle,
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
        "--title",
        tempTitle,
        "--expected-title",
        originalTitle,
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
          markFailure(
            rd.exitCode || 1,
            !rd.response.ok ? rd.response.errorCode : "PROTOCOL_ERROR",
            `回读失败：${!rd.response.ok ? rd.response.message : rd.stderr}`,
          );
          break;
        }
        compactedData = rd.response.data;
        if (compactedData.appliedDeltaCount === 0) {
          break;
        }
        if (attempt < maxCompactionAttempts) {
          await sleep(pollIntervalMs);
        }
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
          "--title",
          originalTitle,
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

  if (secretLeakDetected) {
    mismatches.push("输出检测到未脱敏凭据泄露");
  }

  const ok =
    failureExitCode === 0 &&
    !secretLeakDetected &&
    mismatches.length === 0 &&
    renameSummary.dryRunOk &&
    renameSummary.applied &&
    renameSummary.verified &&
    renameSummary.restored &&
    renameSummary.restoreVerified;

  const finalExitCode = ok ? 0 : failureExitCode || (secretLeakDetected ? 6 : 1);

  const report: LiveWriteSmokeReport = {
    ok,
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
    rename: renameSummary,
    secretLeakDetected,
    ...(failureErrorCode ? { errorCode: failureErrorCode } : {}),
    ...(failureMessage ? { message: failureMessage } : {}),
    ...(mismatches.length > 0 ? { mismatches } : {}),
  };

  return emitReport(report, finalExitCode);
}
