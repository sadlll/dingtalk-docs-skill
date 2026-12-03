#!/usr/bin/env node
import { getExitCodeForError } from "../cli/errors.js";
import { runCli } from "../cli/run-cli.js";
import { SecretRedactor } from "../security/redaction.js";

/**
 * dtdoc 可执行 CLI 入口：
 * - stdout 始终输出结构化 JSON；
 * - stderr 仅输出脱敏后的提示与错误摘要；
 * - 进程退出码由统一错误码映射决定。
 */
async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin.isTTY ? undefined : process.stdin,
  });
  process.exitCode = result.exitCode;
}

main().catch((err: unknown) => {
  const redactor = new SecretRedactor();
  redactor.registerCookieHeader(process.env.DINGTALK_COOKIE);
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = redactor.redactString(rawMessage);
  const errorPayload = {
    ok: false,
    command: "dtdoc",
    errorCode: "PROTOCOL_ERROR" as const,
    message: safeMessage,
  };
  process.stderr.write(`[dtdoc] PROTOCOL_ERROR: ${safeMessage}\n`);
  process.stdout.write(`${JSON.stringify(errorPayload)}\n`);
  process.exitCode = getExitCodeForError("PROTOCOL_ERROR");
});
