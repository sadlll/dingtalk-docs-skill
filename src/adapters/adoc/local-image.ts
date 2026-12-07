import fs from "node:fs";
import path from "node:path";
import { CliError } from "../../cli/errors.js";
import type { UploadedPngMediaResult } from "../../transport/oss-image-uploader.js";
import { isPlainObject } from "../../utils/guards.js";
import type { JsonMlElement, NormalizedBlock } from "../types.js";
import {
  getElementAttrs,
  getElementChildren,
  isJsonMlElement,
  type AdocBuildContext,
} from "./jsonml.js";

/**
 * 本地 PNG 内联图片（/tp）Markdown 解析、同步 Fail-Fast 预检、
 * Slate 规范 p > img JSONML 构建与写后回读校验模块。
 */

export const DEFAULT_MAX_LOCAL_PNG_BYTES = 20 * 1024 * 1024; // 20 MiB

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const REMOTE_URL_SCHEME_RE = /^(?:https?:|data:|ftp:|blob:|file:)/i;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;
const TASK_LIST_RE = /^([ \t]*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET_LIST_RE = /^([ \t]*)[-*+]\s+(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d+)\.\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

export interface ParsedMarkdownImage {
  alt: string;
  rawPath: string;
}

export interface InspectedLocalPng {
  filePath: string;
  fileName: string;
  size: number;
  width: number;
  height: number;
}

export interface PendingLocalImage extends InspectedLocalPng {
  blockId: string;
  imgUuid: string;
  alt: string;
  imgAttrs: Record<string, unknown>;
  resourceId?: string;
  resourceUrl?: string;
}

export function parseMarkdownImageAt(
  input: string,
  start: number,
): (ParsedMarkdownImage & { end: number }) | undefined {
  if (input[start] !== "!" || input[start + 1] !== "[") {
    return undefined;
  }

  let depth = 1;
  let i = start + 2;
  while (i < input.length && depth > 0) {
    if (input[i] === "\\") {
      i += 2;
      continue;
    }
    if (input[i] === "[") {
      depth += 1;
    } else if (input[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
    i += 1;
  }
  if (depth !== 0 || input[i + 1] !== "(") {
    return undefined;
  }

  const alt = input.slice(start + 2, i).replace(/\\([\\[\]()])/g, "$1");
  let j = i + 2;
  while (j < input.length && (input[j] === " " || input[j] === "\t")) {
    j += 1;
  }

  let rawPath = "";
  if (input[j] === "<") {
    j += 1;
    const destStart = j;
    while (j < input.length && input[j] !== ">" && input[j] !== "\n") {
      if (input[j] === "\\") {
        j += 2;
        continue;
      }
      j += 1;
    }
    if (input[j] !== ">") {
      return undefined;
    }
    rawPath = input.slice(destStart, j).trim();
    j += 1;
  } else {
    const destStart = j;
    let parenDepth = 0;
    while (j < input.length) {
      const ch = input[j]!;
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        j += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          break;
        }
        parenDepth -= 1;
        j += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        break;
      }
      j += 1;
    }
    rawPath = input.slice(destStart, j).trim();
  }

  // 跳过路径后的空白与可选标题（"title" / 'title' / (title)）
  while (j < input.length && (input[j] === " " || input[j] === "\t")) {
    j += 1;
  }

  if (j < input.length && input[j] !== ")") {
    const quote = input[j]!;
    if (quote === '"' || quote === "'" || quote === "(") {
      const closeChar = quote === "(" ? ")" : quote;
      j += 1;
      while (j < input.length && input[j] !== closeChar) {
        if (input[j] === "\\") {
          j += 2;
          continue;
        }
        j += 1;
      }
      if (input[j] !== closeChar) {
        return undefined;
      }
      j += 1;
      while (j < input.length && (input[j] === " " || input[j] === "\t")) {
        j += 1;
      }
    }
  }

  if (input[j] !== ")") {
    return undefined;
  }

  return { alt, rawPath, end: j + 1 };
}

export function tryParseStandaloneMarkdownImage(
  line: string,
): ParsedMarkdownImage | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("![")) {
    return undefined;
  }
  const parsed = parseMarkdownImageAt(trimmed, 0);
  if (!parsed || parsed.end !== trimmed.length) {
    return undefined;
  }
  return { alt: parsed.alt, rawPath: parsed.rawPath };
}

/**
 * 检测单行或段落文本中是否包含未转义、不在行内代码中的 Markdown 图片语法 ![...](...)
 */
export function containsInlineMarkdownImage(input: string): boolean {
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (input[i + ticks] === "`") {
        ticks += 1;
      }
      const fence = "`".repeat(ticks);
      const closeIdx = input.indexOf(fence, i + ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "!" && input[i + 1] === "[") {
      if (parseMarkdownImageAt(input, i)) {
        return true;
      }
    }
    i += 1;
  }
  return false;
}

export function createInlineImageRejectedError(): CliError {
  return new CliError(
    "INVALID_ARGUMENT",
    "不支持在文本段落、标题、列表、表格或高亮块中混排图片，请将本地 PNG 图片语法 ![alt](path) 置于顶层独立段落中。",
  );
}

export function inspectLocalPngFile(
  rawPath: string,
  contentBaseDir?: string,
  maxBytes = DEFAULT_MAX_LOCAL_PNG_BYTES,
): InspectedLocalPng {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "本地 PNG 图片路径不能为空。",
    );
  }

  if (REMOTE_URL_SCHEME_RE.test(trimmed) || trimmed.startsWith("//")) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `不支持远程图片 URL 或 data URI（${trimmed}），请提供本地 PNG 文件路径。`,
      { rawPath: trimmed },
    );
  }

  const baseDir = contentBaseDir ?? process.cwd();
  const resolvedPath = path.resolve(baseDir, trimmed);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    throw new CliError(
      "INVALID_ARGUMENT",
      `本地 PNG 文件不存在或无法访问：${trimmed}`,
      { rawPath: trimmed },
    );
  }

  if (!stat.isFile()) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `指定的图片路径不是常规文件（可能是目录）：${trimmed}`,
      { rawPath: trimmed },
    );
  }

  if (stat.size <= 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `本地 PNG 文件为空（0 字节）：${path.basename(resolvedPath)}`,
      { rawPath: trimmed, size: stat.size },
    );
  }

  if (stat.size > maxBytes) {
    const limitMiB = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    throw new CliError(
      "INVALID_ARGUMENT",
      `本地 PNG 文件体积超限（${stat.size} 字节，上限 ${limitMiB} MiB）：${path.basename(resolvedPath)}`,
      { rawPath: trimmed, size: stat.size, maxBytes },
    );
  }

  const header = Buffer.alloc(24);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    fd = fs.openSync(resolvedPath, "r");
    bytesRead = fs.readSync(fd, header, 0, header.length, 0);
  } catch (err) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `读取本地 PNG 文件头失败：${err instanceof Error ? err.message : String(err)}`,
      { rawPath: trimmed },
    );
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }

  if (
    bytesRead < PNG_SIGNATURE.length ||
    !header.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `文件不是有效的 PNG 图片（文件头魔数校验失败）：${path.basename(resolvedPath)}`,
      { rawPath: trimmed },
    );
  }

  if (bytesRead < 24) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `PNG 文件损坏：缺少完整的 IHDR 尺寸头（${path.basename(resolvedPath)}）。`,
      { rawPath: trimmed },
    );
  }

  const ihdrLength = header.readUInt32BE(8);
  const ihdrType = header.subarray(12, 16).toString("ascii");
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);

  if (
    ihdrLength !== 13 ||
    ihdrType !== "IHDR" ||
    width <= 0 ||
    height <= 0 ||
    width > 0x7fffffff ||
    height > 0x7fffffff
  ) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `PNG 文件 IHDR 像素尺寸无效（width=${width}, height=${height}）：${path.basename(resolvedPath)}`,
      { rawPath: trimmed, width, height },
    );
  }

  return {
    filePath: resolvedPath,
    fileName: path.basename(resolvedPath),
    size: stat.size,
    width,
    height,
  };
}

function createEmptyTextSpan(): JsonMlElement {
  return [
    "span",
    { "data-type": "text" },
    ["span", { "data-type": "leaf" }, ""],
  ];
}

/**
 * 构建符合钉钉 Slate 内联边界不变式的 p > [empty text span, img, empty text span] 节点，
 * 并将待上传本地 PNG 描述符登记到 buildContext.pendingImages。
 */
export function createPendingImageParagraphNode(
  parsed: ParsedMarkdownImage,
  buildContext: AdocBuildContext,
): JsonMlElement {
  const inspected = inspectLocalPngFile(
    parsed.rawPath,
    buildContext.contentBaseDir,
  );
  const blockUuid = buildContext.generateUuid();
  const imgUuid = buildContext.generateUuid();

  const imgAttrs: Record<string, unknown> = {
    uuid: imgUuid,
    name: inspected.fileName,
    size: inspected.size,
    width: inspected.width,
    height: inspected.height,
    src: "",
    extraData: {
      resourceId: "",
      metaData: {
        size: inspected.size,
        originWidth: inspected.width,
        originHeight: inspected.height,
        format: "png",
        ratio: 1,
      },
    },
  };

  if (buildContext.pendingImages) {
    buildContext.pendingImages.push({
      blockId: blockUuid,
      imgUuid,
      alt: parsed.alt,
      ...inspected,
      imgAttrs,
    });
  }

  return [
    "p",
    { uuid: blockUuid },
    createEmptyTextSpan(),
    ["img", imgAttrs, createEmptyTextSpan()],
    createEmptyTextSpan(),
  ];
}

export function applyUploadedImageResult(
  pending: PendingLocalImage,
  uploaded: UploadedPngMediaResult,
): void {
  pending.imgAttrs.src = uploaded.resourceUrl;
  const extraData = isPlainObject(pending.imgAttrs.extraData)
    ? pending.imgAttrs.extraData
    : {};
  extraData.resourceId = uploaded.resourceId;
  pending.imgAttrs.extraData = extraData;
  pending.resourceId = uploaded.resourceId;
  pending.resourceUrl = uploaded.resourceUrl;
}

function findFirstImgElement(node: JsonMlElement): JsonMlElement | undefined {
  if (node[0] === "img") {
    return node;
  }
  for (const child of getElementChildren(node)) {
    if (isJsonMlElement(child)) {
      const found = findFirstImgElement(child);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

export function verifyUploadedImagesInReadBack(
  readBackBlocks: readonly NormalizedBlock[],
  uploadedImages: readonly PendingLocalImage[],
): string[] {
  if (uploadedImages.length === 0) {
    return [];
  }

  const byId = new Map(readBackBlocks.map((blk) => [blk.blockId, blk]));
  const reasons: string[] = [];

  for (const expected of uploadedImages) {
    const block = byId.get(expected.blockId);
    if (!block) {
      reasons.push(`回读文档缺少新增图片块 uuid=${expected.blockId}`);
      continue;
    }
    const imgEl = findFirstImgElement(block.raw);
    if (!imgEl) {
      reasons.push(`回读图片块 uuid=${expected.blockId} 中缺少 img 节点`);
      continue;
    }
    const attrs = getElementAttrs(imgEl);
    const actualSrc = typeof attrs.src === "string" ? attrs.src : "";
    const extraData = isPlainObject(attrs.extraData) ? attrs.extraData : undefined;
    const actualResourceId =
      extraData && typeof extraData.resourceId === "string"
        ? extraData.resourceId
        : "";

    if (!expected.resourceUrl || actualSrc !== expected.resourceUrl) {
      reasons.push(
        `回读图片块 uuid=${expected.blockId} 的 img.src 不匹配（预期 "${expected.resourceUrl ?? ""}"，实际 "${actualSrc}"）`,
      );
    }
    if (!expected.resourceId || actualResourceId !== expected.resourceId) {
      reasons.push(
        `回读图片块 uuid=${expected.blockId} 的 img.extraData.resourceId 不匹配（预期 "${expected.resourceId ?? ""}"，实际 "${actualResourceId}"）`,
      );
    }
  }

  return reasons;
}

function isNextLineBlockBoundary(lines: readonly string[], index: number): boolean {
  if (index >= lines.length) {
    return true;
  }
  const line = lines[index] ?? "";
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (
    HEADING_RE.test(trimmed) ||
    FENCE_OPEN_RE.test(trimmed) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    TASK_LIST_RE.test(line) ||
    BULLET_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line) ||
    trimmed.startsWith("$$") ||
    tryParseStandaloneMarkdownImage(line) !== undefined
  ) {
    return true;
  }
  // 表格起始检查（当前行含 | 且下一行为分隔行）
  if (
    line.includes("|") &&
    index + 1 < lines.length &&
    TABLE_SEP_RE.test(lines[index + 1] ?? "")
  ) {
    return true;
  }
  return false;
}

/**
 * 写前同步 Fail-Fast 预检（在发起任何远端 HTTP/WS 请求之前执行）：
 * 扫描 Markdown 中的所有非围栏代码块图片引用，拒绝远程 URL、图文混排、非法路径与非 PNG 文件。
 */
export function preflightLocalImagesInMarkdown(
  markdown: string,
  options: { contentBaseDir?: string; maxBytes?: number } = {},
): void {
  if (!markdown.includes("![")) {
    return;
  }

  const lines = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let i = 0;
  let prevWasPlainParagraphLine = false;
  let inTable = false;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      prevWasPlainParagraphLine = false;
      inTable = false;
      i += 1;
      continue;
    }

    // 跳过围栏代码块
    const fenceOpen = FENCE_OPEN_RE.exec(trimmed);
    if (fenceOpen?.[1]) {
      prevWasPlainParagraphLine = false;
      inTable = false;
      const fenceChar = fenceOpen[1][0]!;
      const fenceLen = fenceOpen[1].length;
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      i += 1;
      while (i < lines.length) {
        if (closeRe.test((lines[i] ?? "").trim())) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // 独立图片段落行
    const standalone = tryParseStandaloneMarkdownImage(line);
    if (standalone) {
      if (prevWasPlainParagraphLine || !isNextLineBlockBoundary(lines, i + 1)) {
        throw createInlineImageRejectedError();
      }
      inspectLocalPngFile(
        standalone.rawPath,
        options.contentBaseDir,
        options.maxBytes,
      );
      prevWasPlainParagraphLine = false;
      inTable = false;
      i += 1;
      continue;
    }

    // 非独立图片行中出现 Markdown 图片语法 -> 图文混排 / 标题 / 列表 / 引用 / 高亮块 / 表格内图片一律拒绝
    if (containsInlineMarkdownImage(line)) {
      throw createInlineImageRejectedError();
    }

    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1] ?? "")
    ) {
      inTable = true;
      prevWasPlainParagraphLine = false;
      i += 2;
      continue;
    }

    if (inTable) {
      if (line.includes("|") && !isNextLineBlockBoundary(lines, i)) {
        prevWasPlainParagraphLine = false;
        i += 1;
        continue;
      }
      inTable = false;
    }

    prevWasPlainParagraphLine = !isNextLineBlockBoundary(lines, i);
    i += 1;
  }
}
