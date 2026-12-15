#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * 独立手工线上写入与服务端快照压缩回归脚本（Opt-in Live Write Smoke）：
 * - 绝不由 `npm test` 或 CI 自动执行；必须显式传入 `--allow-write` 才会执行远端写入。
 * - 默认优先读取命令行参数 / 环境变量 `DTDOC_SMOKE_DOC`，若未设置则自动读取本地 gitignored `.env.local`。
 * - 支持通过 `--suite core|inline|table-style|all`（默认 `core`，支持逗号分隔）按需执行全语法覆写/改名、
 *   段内更新或表格着色压缩回归，并在 `finally` 中自动恢复原标题与清理临时探针块。
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const distWriteSmokeEntry = path.join(
  repoRoot,
  "dist",
  "smoke",
  "live-write-smoke.js",
);

async function main() {
  if (!fs.existsSync(distWriteSmokeEntry)) {
    const message =
      "尚未编译产物（缺少 dist/smoke/live-write-smoke.js），请先执行 npm run build。";
    process.stderr.write(`[smoke:live:write] ${message}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, secretLeakDetected: false, errorCode: "PROTOCOL_ERROR", message }, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const { runLiveWriteSmoke } = await import(
    pathToFileURL(distWriteSmokeEntry).href
  );
  const result = await runLiveWriteSmoke(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    repoRoot,
  });
  process.exitCode = result.exitCode;
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[smoke:live:write] 未预期错误：${message}\n`);
  process.exitCode = 1;
});
