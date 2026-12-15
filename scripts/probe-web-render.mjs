#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * 严格只读的钉钉 Web 前端真机渲染探针（Desensitized Web Render Probe）：
 * - 仅用于开发/评审阶段的真机渲染双验收（阅读态与可选 `--edit` 编辑态），绝不修改文档内容。
 * - 自动从命令行参数、`DTDOC_SMOKE_DOC` 或本地 gitignored `.env.local` 读取目标文档，复用已保存 `dtdoc` 网页会话。
 * - 结合纯 HTTP 压缩快照摘要与 `playwright-core` 禁用缓存硬刷新后的 DOM 计算样式（`backgroundColor`、`color`、`fontWeight` 等），
 *   并在输出前统一脱敏真实 `nodeId`、文档 URL 与所有会话凭据。
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

const USAGE = [
  "用法: node scripts/probe-web-render.mjs [<url|nodeId>] [--block-id <id>] [--edit] [--wait-ms <ms>] [--headed] [--help]",
  "说明: 严格只读的脱敏 Web 渲染探针，用于真机阅读态/编辑态禁用缓存硬刷新计算样式验收。",
  "      未传 <url|nodeId> 时自动读取 DTDOC_SMOKE_DOC 或本地 .env.local。",
  "选项:",
  "  --doc <url|nodeId>  显式指定沙盒文档节点引用",
  "  --block-id <id>     仅采集指定块（默认采集全部表格块）",
  "  --edit              在阅读态采集后尝试切换到编辑态再采集一次（严格只读，不输入内容）",
  "  --wait-ms <ms>      页面加载后额外等待渲染稳定的毫秒数（默认 4000）",
  "  --headed            有头模式拉起本机 Chrome（默认无头 headless）",
  "  --env-dir <dir>     指定读取 .env.local 的目录（默认仓库根目录）",
  "  --help, -h          显示帮助",
].join("\n");

function loadEnvLocalValue(envDir, key) {
  const envPath = path.join(envDir, ".env.local");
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
    if (line.slice(0, eqIdx).trim() !== key) {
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
  let blockId;
  let edit = false;
  let headless = true;
  let waitMs = 4000;
  let envDir = repoRoot;
  let help = false;
  let error;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--edit") {
      edit = true;
    } else if (token === "--headed") {
      headless = false;
    } else if (token === "--headless=false") {
      headless = false;
    } else if (token === "--block-id") {
      blockId = argv[i + 1]?.trim() || undefined;
      i += 1;
    } else if (token.startsWith("--block-id=")) {
      blockId = token.slice("--block-id=".length).trim() || undefined;
    } else if (token === "--doc") {
      targetRef = argv[i + 1]?.trim() || undefined;
      i += 1;
    } else if (token.startsWith("--doc=")) {
      targetRef = token.slice("--doc=".length).trim() || undefined;
    } else if (token === "--env-dir") {
      envDir = argv[i + 1]?.trim() || repoRoot;
      i += 1;
    } else if (token.startsWith("--env-dir=")) {
      envDir = token.slice("--env-dir=".length).trim() || repoRoot;
    } else if (token === "--wait-ms") {
      const parsed = Number(argv[i + 1]);
      if (!Number.isFinite(parsed) || parsed < 0) {
        error = "无效的 --wait-ms 参数，必须为非负数字。";
      } else {
        waitMs = parsed;
      }
      i += 1;
    } else if (token.startsWith("--wait-ms=")) {
      const parsed = Number(token.slice("--wait-ms=".length));
      if (!Number.isFinite(parsed) || parsed < 0) {
        error = "无效的 --wait-ms 参数，必须为非负数字。";
      } else {
        waitMs = parsed;
      }
    } else if (token.startsWith("-")) {
      error = `未知参数：${token}`;
    } else if (!targetRef) {
      targetRef = token.trim() || undefined;
    }
  }

  if (!targetRef) {
    targetRef =
      process.env.DTDOC_SMOKE_DOC?.trim() ||
      loadEnvLocalValue(envDir, "DTDOC_SMOKE_DOC");
  }

  return { targetRef, blockId, edit, headless, waitMs, envDir, help, error };
}

const FALLBACK_QUERY_TOKEN_RE =
  /([?&](?:token|access_token|accessToken|cookie|xsrf|csrf|doc_atoken|auth|code|ticket)=)[^&\s"'<>]+/gi;
const FALLBACK_HEADER_OR_ASSIGNMENT_RE =
  /\b(doc_atoken|XSRF-TOKEN|x-xsrf-token|csrf_token|csrfToken|x-csrf-token|a-token|x:a_token|accessToken|access_token|DINGTALK_COOKIE)\s*([:=])\s*([^\s;,"'{}<>]+)/gi;
const FALLBACK_COOKIE_LINE_RE =
  /(\b(?:cookie|set-cookie|authorization)\s*:\s*)([^\r\n]+)/gi;
const FALLBACK_BEARER_RE = /(\bBearer\s+)[^\s"'<>]+/gi;
const NODE_URL_RE =
  /https?:\/\/alidocs\.dingtalk\.com\/i\/nodes\/[A-Za-z0-9_-]+/g;
const NODE_PATH_RE = /\/i\/nodes\/[A-Za-z0-9_-]+/g;

const errorRedactionState = {
  redactor: undefined,
  nodeId: undefined,
};

function redactText(input, redactor, nodeId) {
  let output = typeof input === "string" ? input : String(input ?? "");
  if (redactor && typeof redactor.redactString === "function") {
    output = redactor.redactString(output);
  } else {
    output = output
      .replace(FALLBACK_QUERY_TOKEN_RE, "$1<REDACTED>")
      .replace(FALLBACK_COOKIE_LINE_RE, "$1<REDACTED>")
      .replace(FALLBACK_HEADER_OR_ASSIGNMENT_RE, "$1$2<REDACTED>")
      .replace(FALLBACK_BEARER_RE, "$1<REDACTED>");
  }
  output = output
    .replace(NODE_URL_RE, "https://alidocs.dingtalk.com/i/nodes/<NODE_ID>")
    .replace(NODE_PATH_RE, "/i/nodes/<NODE_ID>");
  if (nodeId && nodeId.length >= 4) {
    output = output.split(nodeId).join("<NODE_ID>");
  }
  return output;
}

function sanitizeOutput(value, redactor, nodeId) {
  const redacted =
    redactor && typeof redactor.redactValue === "function"
      ? redactor.redactValue(value)
      : value;
  return redactText(JSON.stringify(redacted, null, 2), redactor, nodeId);
}

async function resolveDocFrame(page) {
  const named = page.frame({ name: "wiki-doc-iframe" });
  if (named) {
    return named;
  }
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) {
      continue;
    }
    const hasDocContent = await frame
      .evaluate(() =>
        Boolean(
          document.querySelector(
            "table, [data-block-id], [data-uuid], [data-id], [contenteditable='true']",
          ),
        ),
      )
      .catch(() => false);
    if (hasDocContent) {
      return frame;
    }
  }
  return page.mainFrame();
}

async function clickExactEditButtonInTarget(target) {
  const exactRoleBtn = target
    .getByRole("button", { name: "编辑", exact: true })
    .first();
  const clickedByRole = await exactRoleBtn
    .click({ timeout: 4000 })
    .then(() => true)
    .catch(() => false);
  if (clickedByRole) {
    return true;
  }

  // 安全兜底：仅匹配 button / [role="button"] 且去除首尾空白后文本严格等于「编辑」的按钮，避免误点「可编辑」「编辑权限」
  const fallbackBtn = target
    .locator('button, [role="button"]')
    .filter({ hasText: /^\s*编辑\s*$/ })
    .first();
  return fallbackBtn
    .click({ timeout: 2500 })
    .then(() => true)
    .catch(() => false);
}

async function clickExactEditButton(page) {
  if (await clickExactEditButtonInTarget(page)) {
    return true;
  }
  const docFrame = await resolveDocFrame(page);
  if (docFrame !== page.mainFrame()) {
    return clickExactEditButtonInTarget(docFrame);
  }
  return false;
}

async function waitForDocHydrated(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const docFrame = await resolveDocFrame(page);
    const ready = await docFrame
      .evaluate(() => {
        const hasNodes = Boolean(
          document.querySelector(
            "table, [data-block-id], [data-uuid], [data-id], [data-node-id], .ne-viewer-body, .lake-content, [contenteditable='true']",
          ),
        );
        const textLen = (document.body?.innerText || "").trim().length;
        return hasNodes && textLen > 0;
      })
      .catch(() => false);
    if (ready) {
      return docFrame;
    }
    await page.waitForTimeout(400);
  }
  return resolveDocFrame(page);
}

async function waitForEditableMode(page, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const docFrame = await resolveDocFrame(page);
    const editable = await docFrame
      .evaluate(() => Boolean(document.querySelector('[contenteditable="true"]')))
      .catch(() => false);
    if (editable) {
      return true;
    }
    await page.waitForTimeout(350);
  }
  return false;
}

async function resetScrollTop(frame) {
  await frame
    .evaluate(() => {
      const candidates = [
        document.scrollingElement,
        ...Array.from(document.querySelectorAll("div, main, section")),
      ].filter((el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        const scrollableY =
          el === document.scrollingElement ||
          style.overflowY === "auto" ||
          style.overflowY === "scroll" ||
          style.overflowY === "overlay";
        return scrollableY && el.scrollHeight > el.clientHeight + 40;
      });
      for (const el of candidates) {
        el.scrollTop = 0;
      }
    })
    .catch(() => {});
}

async function advanceScroll(frame) {
  return frame
    .evaluate(() => {
      const candidates = [
        document.scrollingElement,
        ...Array.from(document.querySelectorAll("div, main, section")),
      ].filter((el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        const scrollableY =
          el === document.scrollingElement ||
          style.overflowY === "auto" ||
          style.overflowY === "scroll" ||
          style.overflowY === "overlay";
        return scrollableY && el.scrollHeight > el.clientHeight + 40;
      });
      candidates.sort(
        (a, b) =>
          b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
      );
      const scroller = candidates[0];
      if (!scroller) {
        return false;
      }
      const beforeTop = scroller.scrollTop;
      const delta = Math.max(400, Math.round(scroller.clientHeight * 0.75));
      scroller.scrollTop = Math.min(scroller.scrollHeight, beforeTop + delta);
      return scroller.scrollTop > beforeTop + 2;
    })
    .catch(() => false);
}

function tableFingerprint(table) {
  const cellSig = table.cells
    .map((c) => `${c.row}:${c.gridColumn ?? c.column}:${c.rowSpan}x${c.colSpan}:${c.textPreview}`)
    .join("|");
  return `${table.blockId || ""}#${table.rowCount}#${cellSig}`;
}

async function evaluateDomSnapshotInFrame(frame, targetBlockId) {
  return frame.evaluate((requestedBlockId) => {
    const truncate = (text) => {
      const normalized = (text || "").replace(/\s+/g, " ").trim();
      return normalized.length <= 40 ? normalized : `${normalized.slice(0, 37)}...`;
    };

    const readTableSnapshot = (tableEl, index, matchedBlockId) => {
      const rows = Array.from(tableEl.querySelectorAll("tr"));
      const cells = [];
      const rowCellCounts = [];
      let hiddenCellCount = 0;
      const occupied = [];

      for (let r = 0; r < rows.length; r += 1) {
        const rowCells = Array.from(rows[r].querySelectorAll("td, th"));
        let visibleInRow = 0;
        let logicalCol = 0;
        for (let c = 0; c < rowCells.length; c += 1) {
          const td = rowCells[c];
          const tdStyle = window.getComputedStyle(td);
          if (td.hidden || tdStyle.display === "none") {
            hiddenCellCount += 1;
            continue;
          }
          visibleInRow += 1;
          while (occupied[r]?.[logicalCol]) {
            logicalCol += 1;
          }
          const colSpan = td.colSpan || 1;
          const rowSpan = td.rowSpan || 1;
          for (let dr = 0; dr < rowSpan; dr += 1) {
            if (!occupied[r + dr]) {
              occupied[r + dr] = [];
            }
            for (let dc = 0; dc < colSpan; dc += 1) {
              occupied[r + dr][logicalCol + dc] = true;
            }
          }

          const textNodeEl =
            td.querySelector('span[data-type="leaf"], a, code, p, span') || td;
          const textStyle = window.getComputedStyle(textNodeEl);
          cells.push({
            row: r + 1,
            column: visibleInRow,
            gridColumn: logicalCol + 1,
            colSpan,
            rowSpan,
            textPreview: truncate(td.innerText || td.textContent || ""),
            backgroundColor: tdStyle.backgroundColor,
            color: textStyle.color,
            fontWeight: textStyle.fontWeight,
            fontStyle: textStyle.fontStyle,
            textDecorationLine: textStyle.textDecorationLine,
          });
          logicalCol += colSpan;
        }
        rowCellCounts.push(visibleInRow);
      }
      return {
        tableIndex: index,
        ...(matchedBlockId ? { blockId: matchedBlockId } : {}),
        rowCount: rows.length,
        rowCellCounts,
        cellCount: cells.length,
        ...(hiddenCellCount > 0 ? { hiddenCellCount } : {}),
        cells,
      };
    };

    const isEditable = Boolean(
      document.querySelector('[contenteditable="true"]'),
    );

    if (requestedBlockId) {
      const esc = CSS.escape(requestedBlockId);
      const byAttr = document.querySelector(
        `[data-block-id="${esc}"], [data-uuid="${esc}"], [data-id="${esc}"], [id="${esc}"]`,
      );
      if (byAttr) {
        const nestedTable = byAttr.tagName === "TABLE" ? byAttr : byAttr.querySelector("table");
        if (nestedTable) {
          return {
            matchedByBlockId: true,
            isEditable,
            tables: [readTableSnapshot(nestedTable, 0, requestedBlockId)],
          };
        }
        const style = window.getComputedStyle(byAttr);
        return {
          matchedByBlockId: true,
          isEditable,
          block: {
            blockId: requestedBlockId,
            tagName: byAttr.tagName.toLowerCase(),
            textPreview: truncate(byAttr.innerText || byAttr.textContent || ""),
            backgroundColor: style.backgroundColor,
            color: style.color,
            fontWeight: style.fontWeight,
            fontStyle: style.fontStyle,
            textDecorationLine: style.textDecorationLine,
          },
          tables: [],
        };
      }
    }

    const tables = Array.from(document.querySelectorAll("table")).map((tableEl, idx) => {
      const host = tableEl.closest("[data-block-id], [data-uuid], [data-id]");
      const hostId =
        host?.getAttribute("data-block-id") ||
        host?.getAttribute("data-uuid") ||
        host?.getAttribute("data-id") ||
        undefined;
      return readTableSnapshot(tableEl, idx, hostId);
    });
    return {
      matchedByBlockId: false,
      isEditable,
      tables,
    };
  }, targetBlockId ?? null);
}

async function collectComputedDomSnapshot(page, targetBlockId) {
  const docFrame = await waitForDocHydrated(page, 15000);
  await resetScrollTop(docFrame);
  await docFrame.waitForTimeout(300).catch(() => {});

  const collectedTables = [];
  const seenKeys = new Set();
  let lastSnapshot = await evaluateDomSnapshotInFrame(docFrame, targetBlockId);

  const recordTables = (snap) => {
    for (const tbl of snap.tables || []) {
      const key = tableFingerprint(tbl);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        collectedTables.push({ ...tbl, tableIndex: collectedTables.length });
      }
    }
  };
  recordTables(lastSnapshot);

  if (!lastSnapshot.matchedByBlockId) {
    for (let step = 0; step < 24; step += 1) {
      const moved = await advanceScroll(docFrame);
      if (!moved) {
        break;
      }
      await docFrame.waitForTimeout(300).catch(() => {});
      lastSnapshot = await evaluateDomSnapshotInFrame(docFrame, targetBlockId);
      recordTables(lastSnapshot);
      if (lastSnapshot.matchedByBlockId) {
        return {
          frameName:
            docFrame === page.mainFrame()
              ? "main"
              : docFrame.name() || "child-frame",
          ...lastSnapshot,
        };
      }
    }
  }

  if (
    docFrame !== page.mainFrame() &&
    collectedTables.length === 0 &&
    !lastSnapshot.matchedByBlockId
  ) {
    const mainSnapshot = await evaluateDomSnapshotInFrame(
      page.mainFrame(),
      targetBlockId,
    );
    if (mainSnapshot.tables.length > 0 || mainSnapshot.matchedByBlockId) {
      return {
        frameName: "main",
        ...mainSnapshot,
      };
    }
  }

  return {
    frameName:
      docFrame === page.mainFrame() ? "main" : docFrame.name() || "child-frame",
    matchedByBlockId: lastSnapshot.matchedByBlockId,
    isEditable: lastSnapshot.isEditable,
    ...(lastSnapshot.block ? { block: lastSnapshot.block } : {}),
    tables: collectedTables,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  if (opts.error) {
    const safeError = redactText(opts.error);
    process.stderr.write(`[probe-web-render] ${safeError}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: "INVALID_ARGUMENT", message: safeError }, null, 2)}\n`,
    );
    process.exitCode = 2;
    return;
  }

  if (!opts.targetRef) {
    const message =
      "缺少沙盒测试文档参数：请传入 <url|nodeId> 或在 .env.local 设置 DTDOC_SMOKE_DOC。";
    process.stderr.write(`[probe-web-render] ${message}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: "INVALID_NODE_REF", message }, null, 2)}\n`,
    );
    process.exitCode = 2;
    return;
  }

  const distRunCli = path.join(repoRoot, "dist", "cli", "run-cli.js");
  if (!fs.existsSync(distRunCli)) {
    const message =
      "尚未编译产物（缺少 dist/cli/run-cli.js），请先执行 npm run build。";
    process.stderr.write(`[probe-web-render] ${message}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: "PROTOCOL_ERROR", message }, null, 2)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const { runCli } = await import(pathToFileURL(distRunCli).href);
  const { resolveRuntimeConfig } = await import(
    pathToFileURL(path.join(repoRoot, "dist", "config", "runtime.js")).href
  );
  const { loadWebSession } = await import(
    pathToFileURL(path.join(repoRoot, "dist", "auth", "session-store.js")).href
  );
  const { parseNodeRef } = await import(
    pathToFileURL(path.join(repoRoot, "dist", "doc", "node-ref.js")).href
  );
  const { SecretRedactor } = await import(
    pathToFileURL(path.join(repoRoot, "dist", "security", "redaction.js")).href
  );

  const redactor = new SecretRedactor();
  errorRedactionState.redactor = redactor;
  const config = resolveRuntimeConfig(process.env);
  if (config.cookieEnv) {
    redactor.registerCookieHeader(config.cookieEnv);
  }

  let nodeId;
  try {
    ({ nodeId } = parseNodeRef(opts.targetRef));
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const safeMessage = redactText(rawMessage, redactor);
    process.stderr.write(`[probe-web-render] ${safeMessage}\n`);
    process.stdout.write(
      `${sanitizeOutput(
        { ok: false, errorCode: "INVALID_NODE_REF", message: safeMessage },
        redactor,
      )}\n`,
    );
    process.exitCode = 2;
    return;
  }
  errorRedactionState.nodeId = nodeId;

  const session = loadWebSession(config.sessionPath, config.cookieEnv, redactor);
  if (!session || !session.hasAuthCookie) {
    const message = "未检测到有效网页会话，请先执行 dtdoc auth login。";
    process.stderr.write(`[probe-web-render] ${message}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: "AUTH_EXPIRED", message }, null, 2)}\n`,
    );
    process.exitCode = 3;
    return;
  }

  // 1. 纯 HTTP 读取压缩快照摘要
  const readRes = await runCli(
    ["doc", "read", opts.targetRef, "--format", "json", "--omit-raw"],
    { env: process.env },
  );
  if (readRes.exitCode !== 0 || !readRes.response.ok) {
    const errPayload = {
      ok: false,
      errorCode: !readRes.response.ok ? readRes.response.errorCode : "PROTOCOL_ERROR",
      message: !readRes.response.ok ? readRes.response.message : "纯 HTTP 读取失败",
    };
    process.stdout.write(`${sanitizeOutput(errPayload, redactor, nodeId)}\n`);
    process.exitCode = readRes.exitCode || 1;
    return;
  }

  const docData = readRes.response.data;
  const allBlocks = Array.isArray(docData.blocks) ? docData.blocks : [];
  const selectedBlocks = opts.blockId
    ? allBlocks.filter((b) => b.blockId === opts.blockId)
    : allBlocks.filter((b) => b.type === "table");

  const jsonmlSummary = {
    revision: docData.revision,
    baseVersion: docData.baseVersion,
    appliedDeltaCount: docData.appliedDeltaCount,
    snapshotCompacted: docData.appliedDeltaCount === 0,
    totalBlockCount: docData.blockCount,
    selectedBlocks: selectedBlocks.map((b) => ({
      index: b.index,
      blockId: b.blockId,
      type: b.type,
      opaque: b.opaque,
      ...(b.opaqueSubtype ? { opaqueSubtype: b.opaqueSubtype } : {}),
      ...(b.opaqueSummary ? { opaqueSummary: b.opaqueSummary } : {}),
      ...(b.table ? { table: b.table } : {}),
    })),
  };

  // 2. 启动本机 Chrome，禁用缓存硬刷新后采集阅读态（及可选编辑态）计算样式
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: "chrome",
    headless: opts.headless,
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
    });
    const baseHost = new URL(config.alidocsBaseUrl).hostname;
    const cookiesToInject = session.cookies
      .filter((c) => c.name && c.value)
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain || baseHost,
        path: c.path || "/",
        httpOnly: Boolean(c.httpOnly),
        secure: c.secure !== false,
      }));
    if (cookiesToInject.length > 0) {
      await context.addCookies(cookiesToInject);
    }

    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });

    const targetUrl = `${config.alidocsBaseUrl}/i/nodes/${nodeId}`;
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(opts.waitMs);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(opts.waitMs);

    const readModeDom = await collectComputedDomSnapshot(page, opts.blockId);

    let editModeDom;
    if (opts.edit) {
      const clicked = await clickExactEditButton(page);
      if (clicked) {
        await waitForEditableMode(page, Math.max(10000, opts.waitMs * 2));
        await page.waitForTimeout(Math.min(opts.waitMs, 2000));
      }
      editModeDom = {
        toggledEditButton: clicked,
        ...(await collectComputedDomSnapshot(page, opts.blockId)),
      };
    }

    const report = {
      ok: true,
      mutated: false,
      nodeId: "<NODE_ID>",
      cacheDisabled: true,
      ...(opts.blockId ? { filterBlockId: opts.blockId } : {}),
      compactedJsonml: jsonmlSummary,
      webRender: {
        readMode: readModeDom,
        ...(editModeDom ? { editMode: editModeDom } : {}),
      },
    };

    process.stdout.write(`${sanitizeOutput(report, redactor, nodeId)}\n`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = redactText(
    rawMessage,
    errorRedactionState.redactor,
    errorRedactionState.nodeId,
  );
  const errPayload = {
    ok: false,
    errorCode: "PROTOCOL_ERROR",
    message: safeMessage,
  };
  process.stderr.write(`[probe-web-render] 未预期错误：${safeMessage}\n`);
  process.stdout.write(
    `${sanitizeOutput(errPayload, errorRedactionState.redactor, errorRedactionState.nodeId)}\n`,
  );
  process.exitCode = 1;
});
