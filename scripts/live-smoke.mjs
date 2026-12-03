#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * 独立手工线上冒烟脚本（Manual Live Smoke）：
 * 仅在开发者显式执行 `npm run smoke:live -- <url|nodeId>` 或设置 `DTDOC_SMOKE_DOC` 时运行，
 * 绝不由 `npm test` 自动触发。全程仅执行严格只读与 `--dry-run` 探测，零写入、零凭据泄露。
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const distSmokeEntry = path.join(repoRoot, "dist", "smoke", "live-smoke.js");

async function main() {
  if (!fs.existsSync(distSmokeEntry)) {
    const message =
      "尚未编译产物（缺少 dist/smoke/live-smoke.js），请先执行 npm run build。";
    process.stderr.write(`[dtdoc-smoke] ${message}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, mutated: false, errorCode: "PROTOCOL_ERROR", message }, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const { runLiveSmoke } = await import(pathToFileURL(distSmokeEntry).href);
  const result = await runLiveSmoke(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exitCode = result.exitCode;
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[dtdoc-smoke] 未预期错误：${message}\n`);
  process.exitCode = 1;
});
