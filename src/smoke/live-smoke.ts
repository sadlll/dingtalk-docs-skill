import { loadWebSession, parseCookieHeader } from "../auth/session-store.js";
import type { CliSuccessResponse, ErrorCode, TransportKind } from "../cli/errors.js";
import {
  runCli,
  type CliDependencies,
  type CliRunResult,
  type OutputWriter,
} from "../cli/run-cli.js";
import { resolveRuntimeConfig } from "../config/runtime.js";
import {
  extractSensitiveCookieValues,
  SecretRedactor,
} from "../security/redaction.js";

/**
 * 手工线上冒烟校验（Live Smoke）核心执行器：
 * 仅执行严格只读与 --dry-run 探测（绝不触发远端写入或 WebSocket 建连），
 * 用于开发者按需验证本机网页会话与钉钉线上文字文档（adoc）接口协议是否正常。
 */

export interface LiveSmokeStepResult {
  name: string;
  ok: boolean;
  transport?: TransportKind;
  durationMs: number;
  summary: string;
  errorCode?: ErrorCode;
  details?: Record<string, unknown>;
}

export interface LiveSmokeReport {
  ok: boolean;
  mutated: false;
  targetRef?: string;
  nodeId?: string;
  title?: string;
  revision?: number;
  blockCount?: number;
  opaqueBlockCount?: number;
  hasOpaqueBlocks?: boolean;
  durationMs: number;
  secretLeakDetected: boolean;
  errorCode?: ErrorCode;
  message?: string;
  steps: LiveSmokeStepResult[];
}

export interface LiveSmokeOptions {
  env?: NodeJS.ProcessEnv;
  stdout?: OutputWriter;
  stderr?: OutputWriter;
  fetchImpl?: CliDependencies["fetchImpl"];
  webSocketImpl?: CliDependencies["webSocketImpl"];
}

export interface LiveSmokeRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  report: LiveSmokeReport;
}

interface ParsedSmokeArgs {
  targetRef?: string;
  skipOverwriteDryRun: boolean;
  help: boolean;
}

const UNREDACTED_SECRET_PATTERNS: RegExp[] = [
  /\b(?:doc_atoken|XSRF-TOKEN|x-xsrf-token|a-token|accessToken|access_token)\s*[:=]\s*(?!<REDACTED>)[^\s;,"'{}<>]{6,}/i,
  /"(?:doc_atoken|XSRF-TOKEN|x-xsrf-token|a-token|accessToken|access_token)"\s*:\s*"(?!<REDACTED>)[^"]{6,}"/i,
  /[?&](?:token|accessToken|access_token)=(?!<REDACTED>)[^&\s"'<>]{6,}/i,
];

function parseSmokeArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
): ParsedSmokeArgs {
  let targetRef: string | undefined;
  let skipOverwriteDryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--skip-overwrite-dry-run") {
      skipOverwriteDryRun = true;
      continue;
    }
    if (token === "--doc") {
      targetRef = argv[i + 1]?.trim() || undefined;
      i += 1;
      continue;
    }
    if (token.startsWith("--doc=")) {
      targetRef = token.slice("--doc=".length).trim() || undefined;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    if (!targetRef) {
      targetRef = token.trim() || undefined;
    }
  }

  if (!targetRef) {
    targetRef = env.DTDOC_SMOKE_DOC?.trim() || undefined;
  }

  return { targetRef, skipOverwriteDryRun, help };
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

function assertSuccessResponse(
  cliResult: CliRunResult,
  expectedCommand: string,
): { ok: true; response: CliSuccessResponse } | { ok: false; errorCode: ErrorCode; message: string; details?: Record<string, unknown> } {
  if (cliResult.exitCode !== 0 || !cliResult.response.ok) {
    if (!cliResult.response.ok) {
      return {
        ok: false,
        errorCode: cliResult.response.errorCode,
        message: cliResult.response.message,
        details: cliResult.response.details,
      };
    }
    return {
      ok: false,
      errorCode: "PROTOCOL_ERROR",
      message: `命令 ${expectedCommand} 返回非零退出码 ${cliResult.exitCode}`,
    };
  }
  if (cliResult.response.command !== expectedCommand) {
    return {
      ok: false,
      errorCode: "PROTOCOL_ERROR",
      message: `预期 command=${expectedCommand}，实际为 ${cliResult.response.command}`,
    };
  }
  return { ok: true, response: cliResult.response };
}

export async function runLiveSmoke(
  argv: string[],
  options: LiveSmokeOptions = {},
): Promise<LiveSmokeRunResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const redactor = new SecretRedactor();
  const knownSecrets = collectKnownSecretValues(env, redactor);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  const emitStderr = (line: string): void => {
    const safeLine = redactor.redactString(line);
    const chunk = safeLine.endsWith("\n") ? safeLine : `${safeLine}\n`;
    stderrChunks.push(chunk);
    options.stderr?.write(chunk);
  };

  const emitReport = (
    report: LiveSmokeReport,
    exitCode: number,
  ): LiveSmokeRunResult => {
    // 先对结构化报告递归脱敏再序列化，避免字符串替换破坏 JSON 语法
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

  const parsed = parseSmokeArgs(argv, env);

  if (parsed.help) {
    const usage = [
      "用法：npm run smoke:live -- <alidocs URL 或 nodeId> [--skip-overwrite-dry-run]",
      "      npm run smoke:live -- --doc <alidocs URL 或 nodeId> [--skip-overwrite-dry-run]",
      "环境变量：DTDOC_SMOKE_DOC=<alidocs URL 或 nodeId>（可选）",
      "说明：仅执行只读探活与 --dry-run 校验，绝不触发远端写入或 WebSocket 建连。",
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
        mutated: false,
        durationMs: Date.now() - startedAt,
        secretLeakDetected: false,
        message: usage,
        steps: [],
      },
    };
  }

  if (!parsed.targetRef) {
    const message =
      "缺少测试文档节点引用。用法：npm run smoke:live -- <alidocs URL 或 nodeId>（或设置环境变量 DTDOC_SMOKE_DOC）。";
    emitStderr(`[dtdoc-smoke] ${message}`);
    return emitReport(
      {
        ok: false,
        mutated: false,
        durationMs: Date.now() - startedAt,
        secretLeakDetected: false,
        errorCode: "INVALID_NODE_REF",
        message,
        steps: [],
      },
      2,
    );
  }

  const targetRef = parsed.targetRef;
  const steps: LiveSmokeStepResult[] = [];
  let secretLeakDetected = false;

  const cliDeps: CliDependencies = {
    env,
    fetchImpl: options.fetchImpl,
    webSocketImpl: options.webSocketImpl,
  };

  const runStep = async <T>(
    stepName: string,
    cliArgv: string[],
    expectedCommand: string,
    validate: (res: CliSuccessResponse) => { ok: true; value: T; summary: string } | { ok: false; reason: string },
  ): Promise<
    | { ok: true; value: T; step: LiveSmokeStepResult }
    | { ok: false; exitCode: number; errorCode: ErrorCode; message: string; step: LiveSmokeStepResult }
  > => {
    const stepStarted = Date.now();
    const cliResult = await runCli(cliArgv, cliDeps);
    const durationMs = Date.now() - stepStarted;

    const leakReason = detectSecretLeak(
      `${cliResult.stdout}\n${cliResult.stderr}`,
      knownSecrets,
    );
    if (leakReason) {
      secretLeakDetected = true;
      const step: LiveSmokeStepResult = {
        name: stepName,
        ok: false,
        transport: cliResult.response.ok ? cliResult.response.transport : undefined,
        durationMs,
        summary: leakReason,
        errorCode: "PROTOCOL_ERROR",
      };
      steps.push(step);
      emitStderr(`[dtdoc-smoke] FAIL ${stepName}: ${leakReason}`);
      return {
        ok: false,
        exitCode: 6,
        errorCode: "PROTOCOL_ERROR",
        message: `${stepName}: ${leakReason}`,
        step,
      };
    }

    const baseCheck = assertSuccessResponse(cliResult, expectedCommand);
    if (!baseCheck.ok) {
      const step: LiveSmokeStepResult = {
        name: stepName,
        ok: false,
        durationMs,
        summary: baseCheck.message,
        errorCode: baseCheck.errorCode,
        ...(baseCheck.details ? { details: baseCheck.details } : {}),
      };
      steps.push(step);
      emitStderr(
        `[dtdoc-smoke] FAIL ${stepName} (${baseCheck.errorCode}): ${baseCheck.message}`,
      );
      return {
        ok: false,
        exitCode: cliResult.exitCode || 1,
        errorCode: baseCheck.errorCode,
        message: baseCheck.message,
        step,
      };
    }

    if (baseCheck.response.transport !== "http") {
      const reason = `预期只读/预览传输通道 transport="http"，实际为 ${String(baseCheck.response.transport ?? "(空)")}`;
      const step: LiveSmokeStepResult = {
        name: stepName,
        ok: false,
        transport: baseCheck.response.transport,
        durationMs,
        summary: reason,
        errorCode: "PROTOCOL_ERROR",
      };
      steps.push(step);
      emitStderr(`[dtdoc-smoke] FAIL ${stepName}: ${reason}`);
      return {
        ok: false,
        exitCode: 6,
        errorCode: "PROTOCOL_ERROR",
        message: reason,
        step,
      };
    }

    const validated = validate(baseCheck.response);
    if (!validated.ok) {
      const step: LiveSmokeStepResult = {
        name: stepName,
        ok: false,
        transport: baseCheck.response.transport,
        durationMs,
        summary: validated.reason,
        errorCode: "PROTOCOL_ERROR",
      };
      steps.push(step);
      emitStderr(`[dtdoc-smoke] FAIL ${stepName}: ${validated.reason}`);
      return {
        ok: false,
        exitCode: 6,
        errorCode: "PROTOCOL_ERROR",
        message: validated.reason,
        step,
      };
    }

    const step: LiveSmokeStepResult = {
      name: stepName,
      ok: true,
      transport: baseCheck.response.transport,
      durationMs,
      summary: validated.summary,
    };
    steps.push(step);
    emitStderr(`[dtdoc-smoke] PASS ${stepName} (${durationMs}ms): ${validated.summary}`);
    return { ok: true, value: validated.value, step };
  };

  let nodeId: string | undefined;
  let title: string | undefined;
  let revision: number | undefined;
  let blockCount: number | undefined;
  let opaqueBlockCount: number | undefined;
  let hasOpaqueBlocks: boolean | undefined;

  const failReport = (
    exitCode: number,
    errorCode: ErrorCode,
    message: string,
  ): LiveSmokeRunResult =>
    emitReport(
      {
        ok: false,
        mutated: false,
        targetRef,
        ...(nodeId ? { nodeId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(revision !== undefined ? { revision } : {}),
        ...(blockCount !== undefined ? { blockCount } : {}),
        ...(opaqueBlockCount !== undefined ? { opaqueBlockCount } : {}),
        ...(hasOpaqueBlocks !== undefined ? { hasOpaqueBlocks } : {}),
        durationMs: Date.now() - startedAt,
        secretLeakDetected,
        errorCode,
        message,
        steps,
      },
      exitCode,
    );

  // Step 1: auth status
  const authStep = await runStep("auth.status", ["auth", "status"], "auth.status", (res) => {
    const data = res.data;
    if (data.authenticated !== true) {
      return { ok: false, reason: "auth.status 返回 authenticated !== true" };
    }
    const source = typeof data.source === "string" ? data.source : "unknown";
    if (source !== "file" && source !== "env") {
      return { ok: false, reason: `未知会话来源 source=${source}` };
    }
    return {
      ok: true,
      value: { source },
      summary: `网页会话有效（source=${source}, cookies=${String(data.cookieCount ?? "?")}）`,
    };
  });
  if (!authStep.ok) {
    return failReport(authStep.exitCode, authStep.errorCode, authStep.message);
  }

  // Step 2: doc read --with-ids
  const readWithIdsStep = await runStep(
    "doc.read.withIds",
    ["doc", "read", targetRef, "--with-ids"],
    "doc.read",
    (res) => {
      const data = res.data;
      if (!res.nodeId || typeof res.nodeId !== "string") {
        return { ok: false, reason: "缺少 nodeId" };
      }
      if (data.contentType !== "adoc") {
        return {
          ok: false,
          reason: `预期 contentType="adoc"，实际为 ${String(data.contentType)}`,
        };
      }
      if (typeof data.revision !== "number" || !Number.isInteger(data.revision) || data.revision < 0) {
        return { ok: false, reason: `无效 revision：${String(data.revision)}` };
      }
      if (data.format !== "markdown" || data.withIds !== true) {
        return { ok: false, reason: "未按预期返回 markdown + withIds=true" };
      }
      if (typeof data.markdown !== "string" || !Array.isArray(data.blocks)) {
        return { ok: false, reason: "缺少 markdown 字符串或 blocks 数组" };
      }
      const blkCount = typeof data.blockCount === "number" ? data.blockCount : data.blocks.length;
      const opqCount = typeof data.opaqueBlockCount === "number" ? data.opaqueBlockCount : 0;
      const hasOpq = Boolean(data.hasOpaqueBlocks);
      const docTitle = typeof data.title === "string" ? data.title : "";

      return {
        ok: true,
        value: {
          nodeId: res.nodeId,
          title: docTitle,
          revision: data.revision,
          blockCount: blkCount,
          opaqueBlockCount: opqCount,
          hasOpaqueBlocks: hasOpq,
        },
        summary: `读取成功 nodeId=${res.nodeId}, revision=${data.revision}, blocks=${blkCount}, opaque=${opqCount}`,
      };
    },
  );
  if (!readWithIdsStep.ok) {
    return failReport(
      readWithIdsStep.exitCode,
      readWithIdsStep.errorCode,
      readWithIdsStep.message,
    );
  }

  nodeId = readWithIdsStep.value.nodeId;
  title = readWithIdsStep.value.title;
  revision = readWithIdsStep.value.revision;
  blockCount = readWithIdsStep.value.blockCount;
  opaqueBlockCount = readWithIdsStep.value.opaqueBlockCount;
  hasOpaqueBlocks = readWithIdsStep.value.hasOpaqueBlocks;

  // Step 3: doc read --format json
  const readJsonStep = await runStep(
    "doc.read.json",
    ["doc", "read", targetRef, "--format", "json"],
    "doc.read",
    (res) => {
      const data = res.data;
      if (data.format !== "json" || !Array.isArray(data.blocks)) {
        return { ok: false, reason: "预期 format=json 且包含 blocks 数组" };
      }
      if (typeof data.revision !== "number" || data.revision < revision!) {
        return {
          ok: false,
          reason: `JSON 读取 revision=${String(data.revision)} 落后于首次读取 revision=${revision}`,
        };
      }
      if (typeof data.blockCount === "number" && data.blockCount !== data.blocks.length) {
        return {
          ok: false,
          reason: `blockCount=${data.blockCount} 与 blocks.length=${data.blocks.length} 不一致`,
        };
      }
      return {
        ok: true,
        value: { revision: data.revision },
        summary: `JSON 结构化块模型校验通过（revision=${data.revision}, blocks=${data.blocks.length}）`,
      };
    },
  );
  if (!readJsonStep.ok) {
    return failReport(
      readJsonStep.exitCode,
      readJsonStep.errorCode,
      readJsonStep.message,
    );
  }
  revision = readJsonStep.value.revision;

  // Step 4: doc update --mode append --dry-run
  const appendDryRunStep = await runStep(
    "doc.update.append.dryRun",
    [
      "doc",
      "update",
      targetRef,
      "--mode",
      "append",
      "--revision",
      String(revision),
      "--content",
      "[dtdoc live smoke dry-run probe]",
      "--dry-run",
    ],
    "doc.update",
    (res) => {
      const data = res.data;
      if (data.mode !== "append" || data.dryRun !== true || data.applied !== false) {
        return { ok: false, reason: "append --dry-run 返回状态异常（预期 dryRun=true, applied=false）" };
      }
      if (typeof data.baseRevision !== "number" || data.baseRevision !== revision) {
        return {
          ok: false,
          reason: `baseRevision=${String(data.baseRevision)} 与预期 ${revision} 不一致`,
        };
      }
      if (!Array.isArray(data.addedBlocks) || data.addedBlocks.length < 1) {
        return { ok: false, reason: "append --dry-run 未生成 addedBlocks 预览" };
      }
      if (typeof data.operationCount !== "number" || data.operationCount < 1) {
        return { ok: false, reason: "append --dry-run operationCount 无效" };
      }
      return {
        ok: true,
        value: { operationCount: data.operationCount },
        summary: `append --dry-run 预览通过（baseRevision=${data.baseRevision}, ops=${data.operationCount}, applied=false）`,
      };
    },
  );
  if (!appendDryRunStep.ok) {
    return failReport(
      appendDryRunStep.exitCode,
      appendDryRunStep.errorCode,
      appendDryRunStep.message,
    );
  }

  // Step 5: doc update --mode overwrite --dry-run（可选跳过，默认执行以校验保留块风险评估）
  if (!parsed.skipOverwriteDryRun) {
    const overwriteDryRunStep = await runStep(
      "doc.update.overwrite.dryRun",
      [
        "doc",
        "update",
        targetRef,
        "--mode",
        "overwrite",
        "--revision",
        String(revision),
        "--content",
        "# dtdoc live smoke dry-run probe",
        "--dry-run",
      ],
      "doc.update",
      (res) => {
        const data = res.data;
        if (data.mode !== "overwrite" || data.dryRun !== true || data.applied !== false) {
          return { ok: false, reason: "overwrite --dry-run 返回状态异常（预期 dryRun=true, applied=false）" };
        }
        const riskSummary =
          typeof data.riskSummary === "object" && data.riskSummary !== null
            ? (data.riskSummary as Record<string, unknown>)
            : undefined;
        if (!riskSummary) {
          return { ok: false, reason: "overwrite --dry-run 缺少 riskSummary" };
        }
        if (Boolean(riskSummary.affectsOpaqueBlocks) !== hasOpaqueBlocks) {
          return {
            ok: false,
            reason: `riskSummary.affectsOpaqueBlocks=${String(riskSummary.affectsOpaqueBlocks)} 与读取结果 hasOpaqueBlocks=${String(hasOpaqueBlocks)} 不一致`,
          };
        }
        if (Boolean(data.requiresForce) !== hasOpaqueBlocks) {
          return {
            ok: false,
            reason: `requiresForce=${String(data.requiresForce)} 与 hasOpaqueBlocks=${String(hasOpaqueBlocks)} 不一致`,
          };
        }
        return {
          ok: true,
          value: { requiresForce: Boolean(data.requiresForce) },
          summary: `overwrite --dry-run 风险预览通过（affectsOpaqueBlocks=${String(hasOpaqueBlocks)}, requiresForce=${String(data.requiresForce)}, applied=false）`,
        };
      },
    );
    if (!overwriteDryRunStep.ok) {
      return failReport(
        overwriteDryRunStep.exitCode,
        overwriteDryRunStep.errorCode,
        overwriteDryRunStep.message,
      );
    }
  }

  return emitReport(
    {
      ok: true,
      mutated: false,
      targetRef,
      nodeId,
      title,
      revision,
      blockCount,
      opaqueBlockCount,
      hasOpaqueBlocks,
      durationMs: Date.now() - startedAt,
      secretLeakDetected,
      steps,
    },
    0,
  );
}
