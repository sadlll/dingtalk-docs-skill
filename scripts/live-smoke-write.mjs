#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 独立手工线上写入与服务端快照压缩回归脚本（Opt-in Live Write Smoke）：
 * - 绝不由 `npm test` 或 CI 自动执行；必须显式传入 `--allow-write` 才会执行远端写入。
 * - 默认优先读取命令行参数 / 环境变量 `DTDOC_SMOKE_DOC`，若未设置则自动读取本地 gitignored `.env.local`。
 * - 写入覆盖全部受支持块与行内语法（含 inlineCode、Markdown 链接、<br>、表格、高亮块、Mermaid、公式），
 *   等待钉钉服务端完成快照压缩（`appliedDeltaCount === 0`）并断言 100% 块存活与内容无损。
 * - 默认在测试结束后自动恢复原文档内容（仅当原文档无保留块时，传 `--no-restore` 可保留测试夹具）。
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const dtdocBin = path.join(repoRoot, "dist", "bin", "dtdoc.js");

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
  "    A[\"输入 Markdown\"] --> B[\"WS Delta\"]",
  "    B --> C[\"服务端压缩快照\"]",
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

function loadEnvLocalValue(key) {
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

function parseArgs(argv) {
  let targetRef;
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
      targetRef = argv[i + 1]?.trim();
      i += 1;
    } else if (token.startsWith("--doc=")) {
      targetRef = token.slice("--doc=".length).trim();
    } else if (!token.startsWith("-") && !targetRef) {
      targetRef = token.trim();
    }
  }

  if (!targetRef) {
    targetRef =
      process.env.DTDOC_SMOKE_DOC?.trim() || loadEnvLocalValue("DTDOC_SMOKE_DOC");
  }

  return { targetRef, allowWrite, force, restore, help };
}

function runDtdoc(args) {
  try {
    const out = execFileSync(process.execPath, [dtdocBin, ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, json: JSON.parse(out.trim()) };
  } catch (err) {
    const out = String(err.stdout || "").trim();
    let json = null;
    try {
      json = out ? JSON.parse(out) : null;
    } catch {
      // ignore
    }
    return { exitCode: err.status ?? 1, json, stderr: String(err.stderr || "").trim() };
  }
}

function countBlockTypes(blocks) {
  const counts = {};
  for (const b of blocks || []) {
    counts[b.type] = (counts[b.type] || 0) + 1;
  }
  return counts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "用法: npm run smoke:live:write -- [<url|nodeId>] --allow-write [--force] [--no-restore]\n" +
        "说明: 未传 <url|nodeId> 时自动读取 DTDOC_SMOKE_DOC 或本地 .env.local。\n",
    );
    return;
  }

  if (!fs.existsSync(dtdocBin)) {
    process.stderr.write("[smoke:live:write] 缺少 dist/bin/dtdoc.js，请先执行 npm run build。\n");
    process.exitCode = 1;
    return;
  }

  if (!opts.allowWrite) {
    process.stderr.write(
      "[smoke:live:write] 为防止误覆写文档，本脚本必须显式传入 --allow-write 才可执行。\n",
    );
    process.exitCode = 2;
    return;
  }

  if (!opts.targetRef) {
    process.stderr.write(
      "[smoke:live:write] 缺少沙盒测试文档参数：请传入 <url|nodeId> 或在 .env.local 设置 DTDOC_SMOKE_DOC。\n",
    );
    process.exitCode = 2;
    return;
  }

  // 1. 认证探活
  const auth = runDtdoc(["auth", "status"]);
  if (!auth.json?.ok || auth.json?.data?.authenticated !== true) {
    process.stderr.write("[smoke:live:write] 网页会话无效，请先执行 dtdoc auth login。\n");
    process.exitCode = 3;
    return;
  }

  // 2. 读取原文档状态（若含保留块且未传 --force，直接安全退出）
  const before = runDtdoc(["doc", "read", opts.targetRef, "--format", "json", "--omit-raw"]);
  if (!before.json?.ok) {
    process.stderr.write(`[smoke:live:write] 写前读取失败：${before.json?.message || before.stderr}\n`);
    process.exitCode = before.exitCode || 1;
    return;
  }
  if (before.json.data.hasOpaqueBlocks && !opts.force) {
    process.stderr.write(
      "[smoke:live:write] 目标文档包含保留块（Opaque Block），已中止写入；确认可清除时再传 --force。\n",
    );
    process.exitCode = 4;
    return;
  }

  const originalMarkdown = before.json.data.markdown || "";
  const canRestore =
    opts.restore && !before.json.data.hasOpaqueBlocks && originalMarkdown.trim().length > 0;
  const baseRevision = before.json.data.revision;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dtdoc-live-write-"));
  const fixturePath = path.join(tmpDir, "fixture.md");
  fs.writeFileSync(fixturePath, ALL_SYNTAX_FIXTURE, "utf8");

  try {
    // 3. Dry-run 获取预期块清单
    const dryArgs = [
      "doc",
      "update",
      opts.targetRef,
      "--mode",
      "overwrite",
      "--content-file",
      fixturePath,
      "--revision",
      String(baseRevision),
      ...(opts.force ? ["--force"] : []),
      "--dry-run",
    ];
    const dry = runDtdoc(dryArgs);
    if (!dry.json?.ok) {
      process.stderr.write(`[smoke:live:write] dry-run 失败：${dry.json?.message}\n`);
      process.exitCode = dry.exitCode || 1;
      return;
    }
    const expectedBlocks = dry.json.data.addedBlocks || [];
    const expectedCounts = countBlockTypes(expectedBlocks);

    // 4. 正式写入
    const writeArgs = [
      "doc",
      "update",
      opts.targetRef,
      "--mode",
      "overwrite",
      "--content-file",
      fixturePath,
      "--revision",
      String(baseRevision),
      ...(opts.force ? ["--force"] : []),
      "--yes",
    ];
    const upd = runDtdoc(writeArgs);
    if (!upd.json?.ok || upd.json?.data?.verified !== true) {
      process.stderr.write(
        `[smoke:live:write] 写入或写后校验失败：${upd.json?.errorCode || "UNKNOWN"} - ${upd.json?.message || ""}\n`,
      );
      process.exitCode = upd.exitCode || 1;
      return;
    }

    // 5. 等待服务端快照压缩并独立回读核验（钉钉异步压缩通常在 1–20 秒内完成）
    let compacted = null;
    for (let attempt = 1; attempt <= 18; attempt += 1) {
      const rd = runDtdoc(["doc", "read", opts.targetRef, "--format", "json", "--omit-raw"]);
      if (!rd.json?.ok) {
        process.stderr.write(`[smoke:live:write] 回读失败：${rd.json?.message}\n`);
        process.exitCode = 1;
        return;
      }
      compacted = rd.json.data;
      if (compacted.appliedDeltaCount === 0) {
        break;
      }
      await sleep(1500);
    }

    const actualCounts = countBlockTypes(compacted.blocks);
    const mismatches = [];
    if (compacted.appliedDeltaCount !== 0) {
      mismatches.push(`未在超时前完成服务端快照压缩（appliedDeltaCount=${compacted.appliedDeltaCount}）`);
    }
    if (compacted.blockCount !== expectedBlocks.length) {
      mismatches.push(`总块数不匹配：预期 ${expectedBlocks.length}，实际 ${compacted.blockCount}`);
    }
    for (const type of new Set([...Object.keys(expectedCounts), ...Object.keys(actualCounts)])) {
      if ((expectedCounts[type] || 0) !== (actualCounts[type] || 0)) {
        mismatches.push(
          `块类型 ${type} 不匹配：预期 ${expectedCounts[type] || 0}，实际 ${actualCounts[type] || 0}`,
        );
      }
    }
    for (const needle of [
      "`v2.1`",
      "`inlineCode`",
      "[规范文档](https://example.com/spec)",
      "[parser.ts#L54](https://example.com/repo/parser.ts#L54)",
      "$E=mc^2$",
      "flowchart LR",
    ]) {
      if (!String(compacted.markdown || "").includes(needle)) {
        mismatches.push(`回读正文缺失预期内容：${needle}`);
      }
    }

    // 6. 自动恢复原文档内容（仅当开启 --restore 且原文档无保留块）
    let restoredRevision = null;
    if (canRestore) {
      const restorePath = path.join(tmpDir, "restore.md");
      fs.writeFileSync(restorePath, originalMarkdown, "utf8");
      const restoreRes = runDtdoc([
        "doc",
        "update",
        opts.targetRef,
        "--mode",
        "overwrite",
        "--content-file",
        restorePath,
        "--revision",
        String(compacted.revision),
        "--yes",
      ]);
      if (restoreRes.json?.ok) {
        restoredRevision = restoreRes.json.data.newRevision;
      } else {
        mismatches.push(`测试后恢复原文档失败：${restoreRes.json?.message || "unknown"}`);
      }
    }

    const report = {
      ok: mismatches.length === 0,
      compacted: compacted.appliedDeltaCount === 0,
      testedRevision: compacted.revision,
      baseVersion: compacted.baseVersion,
      appliedDeltaCount: compacted.appliedDeltaCount,
      expectedBlockCount: expectedBlocks.length,
      actualBlockCount: compacted.blockCount,
      blockTypes: actualCounts,
      restored: restoredRevision !== null,
      ...(restoredRevision !== null ? { restoredRevision } : {}),
      ...(mismatches.length > 0 ? { mismatches } : {}),
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`[smoke:live:write] 未预期错误：${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
