import crypto from "node:crypto";
import type { JsonMlElement, PluginPartInit } from "../types.js";
import { buildCalloutMetadata, type CalloutAlertType } from "./callout.js";
import { TEXT_DIAGRAM_PLUGIN_TYPE } from "./normalize.js";

/**
 * Markdown → 文字文档（adoc）规范 JSONML 文档块转换器：
 * - 为每个顶层文档块生成唯一 uuid（默认 crypto.randomUUID()）
 * - 文本采用钉钉三层规范结构：["span", {"data-type":"text"}, ["span", {"data-type":"leaf", ...marks}, "..."]]
 * - 列表按钉钉扁平 p + attrs.list 规范输出（支持无序/有序/任务列表与缩进层级）
 * - 围栏代码块支持 ```mermaid 路由为钉钉原生文本绘图卡片 + 插件 part 初始化载荷，普通语言保留 ["code", ...]
 */

export interface MarkdownToAdocOptions {
  generateUuid?: () => string;
}

export interface MarkdownToAdocResult {
  blocks: JsonMlElement[];
  pluginParts: PluginPartInit[];
}

export interface TextMarks {
  bold?: true;
  italic?: true;
  strike?: true;
}

export interface ParseMarkdownInlinesOptions {
  defaultMarks?: TextMarks;
}

type InlineToken =
  | { kind: "leaf"; text: string; marks: TextMarks }
  | { kind: "inlineCode"; code: string }
  | { kind: "link"; href: string; label: string; marks: TextMarks }
  | { kind: "br" };

function hasAnyMark(marks: TextMarks): boolean {
  return Boolean(marks.bold || marks.italic || marks.strike);
}

function sameMarks(a: TextMarks, b: TextMarks): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.strike) === Boolean(b.strike)
  );
}

function buildLeafNode(text: string, marks: TextMarks): JsonMlElement {
  const attrs: Record<string, unknown> = { "data-type": "leaf" };
  if (marks.bold) {
    attrs.bold = true;
  }
  if (marks.italic) {
    attrs.italic = true;
  }
  if (marks.strike) {
    attrs.strike = true;
  }
  return ["span", attrs, text];
}

function tokensToJsonMlInlines(tokens: InlineToken[]): JsonMlElement[] {
  const result: JsonMlElement[] = [];
  let pendingLeaves: Array<{ text: string; marks: TextMarks }> = [];

  const flushLeaves = (): void => {
    if (pendingLeaves.length === 0) {
      return;
    }
    const merged: Array<{ text: string; marks: TextMarks }> = [];
    for (const leaf of pendingLeaves) {
      if (leaf.text.length === 0) {
        continue;
      }
      const prev = merged[merged.length - 1];
      if (prev && sameMarks(prev.marks, leaf.marks)) {
        prev.text += leaf.text;
      } else {
        merged.push({ text: leaf.text, marks: leaf.marks });
      }
    }
    pendingLeaves = [];
    if (merged.length > 0) {
      result.push([
        "span",
        { "data-type": "text" },
        ...merged.map((leaf) => buildLeafNode(leaf.text, leaf.marks)),
      ]);
    }
  };

  for (const token of tokens) {
    if (token.kind === "leaf") {
      pendingLeaves.push({ text: token.text, marks: token.marks });
      continue;
    }

    flushLeaves();

    if (token.kind === "inlineCode") {
      result.push(["inlineCode", {}, token.code]);
      continue;
    }

    if (token.kind === "link") {
      const labelTokens = tokenizeInline(token.label, token.marks);
      const isPlainLabel =
        labelTokens.length === 1 &&
        labelTokens[0]?.kind === "leaf" &&
        !hasAnyMark(labelTokens[0].marks);
      if (isPlainLabel && labelTokens[0]?.kind === "leaf") {
        result.push(["a", { href: token.href }, labelTokens[0].text]);
      } else if (labelTokens.length === 0) {
        result.push(["a", { href: token.href }, token.href]);
      } else {
        result.push(["a", { href: token.href }, ...tokensToJsonMlInlines(labelTokens)]);
      }
      continue;
    }

    if (token.kind === "br") {
      result.push(["br", {}]);
    }
  }

  flushLeaves();

  if (result.length === 0) {
    return [["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]]];
  }
  return result;
}

function findMatchingDelimiter(
  input: string,
  start: number,
  delimiter: string,
): number {
  let idx = start;
  while (idx <= input.length - delimiter.length) {
    if (input[idx] === "\\") {
      idx += 2;
      continue;
    }
    if (input.startsWith(delimiter, idx)) {
      // 对于单字符 * 或 _，避免误匹配成双字符分隔符的一部分
      if (delimiter.length === 1) {
        const prev = input[idx - 1];
        const next = input[idx + 1];
        if (prev === delimiter || next === delimiter) {
          idx += 1;
          continue;
        }
      }
      return idx;
    }
    idx += 1;
  }
  return -1;
}

function parseMarkdownLinkAt(
  input: string,
  start: number,
): { label: string; href: string; end: number } | undefined {
  if (input[start] !== "[") {
    return undefined;
  }
  let depth = 1;
  let i = start + 1;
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

  const label = input.slice(start + 1, i);
  let parenDepth = 1;
  let j = i + 2;
  while (j < input.length && parenDepth > 0) {
    if (input[j] === "\\") {
      j += 2;
      continue;
    }
    if (input[j] === "(") {
      parenDepth += 1;
    } else if (input[j] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        break;
      }
    }
    j += 1;
  }
  if (parenDepth !== 0) {
    return undefined;
  }

  const rawHref = input.slice(i + 2, j).trim();
  const href =
    rawHref.startsWith("<") && rawHref.endsWith(">")
      ? rawHref.slice(1, -1).trim()
      : rawHref;
  if (!href) {
    return undefined;
  }

  return { label, href, end: j + 1 };
}

function tokenizeInline(input: string, activeMarks: TextMarks): InlineToken[] {
  const tokens: InlineToken[] = [];
  let plainBuffer = "";
  let i = 0;

  const flushPlain = (): void => {
    if (plainBuffer.length > 0) {
      tokens.push({ kind: "leaf", text: plainBuffer, marks: { ...activeMarks } });
      plainBuffer = "";
    }
  };

  while (i < input.length) {
    const ch = input[i]!;

    // 1. 反斜杠转义
    if (ch === "\\" && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (/[\\`*_{}[\]()#+\-.!~|>]/.test(next)) {
        plainBuffer += next;
        i += 2;
        continue;
      }
    }

    // 2. 行内代码（支持单反引号与多反引号包裹）
    if (ch === "`") {
      let tickCount = 1;
      while (input[i + tickCount] === "`") {
        tickCount += 1;
      }
      const fence = "`".repeat(tickCount);
      const closeIdx = input.indexOf(fence, i + tickCount);
      if (closeIdx !== -1) {
        let code = input.slice(i + tickCount, closeIdx);
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        flushPlain();
        tokens.push({ kind: "inlineCode", code });
        i = closeIdx + tickCount;
        continue;
      }
      plainBuffer += fence;
      i += tickCount;
      continue;
    }

    // 3. 链接 [label](href)
    if (ch === "[") {
      const parsedLink = parseMarkdownLinkAt(input, i);
      if (parsedLink) {
        flushPlain();
        tokens.push({
          kind: "link",
          href: parsedLink.href,
          label: parsedLink.label,
          marks: { ...activeMarks },
        });
        i = parsedLink.end;
        continue;
      }
    }

    // 4. 加粗斜体 ***text*** 或 ___text___
    if (input.startsWith("***", i) || input.startsWith("___", i)) {
      const delim = input.slice(i, i + 3);
      const closeIdx = findMatchingDelimiter(input, i + 3, delim);
      if (closeIdx > i + 3) {
        flushPlain();
        const inner = input.slice(i + 3, closeIdx);
        tokens.push(
          ...tokenizeInline(inner, {
            ...activeMarks,
            bold: true,
            italic: true,
          }),
        );
        i = closeIdx + 3;
        continue;
      }
    }

    // 5. 加粗 **text** 或 __text__
    if (input.startsWith("**", i) || input.startsWith("__", i)) {
      const delim = input.slice(i, i + 2);
      const closeIdx = findMatchingDelimiter(input, i + 2, delim);
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = input.slice(i + 2, closeIdx);
        tokens.push(
          ...tokenizeInline(inner, {
            ...activeMarks,
            bold: true,
          }),
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 6. 删除线 ~~text~~
    if (input.startsWith("~~", i)) {
      const closeIdx = findMatchingDelimiter(input, i + 2, "~~");
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = input.slice(i + 2, closeIdx);
        tokens.push(
          ...tokenizeInline(inner, {
            ...activeMarks,
            strike: true,
          }),
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 7. 斜体 *text* 或 _text_
    if (ch === "*" || ch === "_") {
      const prev = i > 0 ? input[i - 1] : undefined;
      const next = input[i + 1];
      // 对于下划线，避免误把 snake_case 标识符中间的下划线当成斜体
      const isIntraWordUnderscore =
        ch === "_" && Boolean(prev && /[A-Za-z0-9]/.test(prev));
      if (!isIntraWordUnderscore && next && next !== ch && !/\s/.test(next)) {
        const closeIdx = findMatchingDelimiter(input, i + 1, ch);
        if (closeIdx > i + 1 && !/\s/.test(input[closeIdx - 1] ?? "")) {
          const afterClose = input[closeIdx + 1];
          const closeIntraWord =
            ch === "_" && Boolean(afterClose && /[A-Za-z0-9]/.test(afterClose));
          if (!closeIntraWord) {
            flushPlain();
            const inner = input.slice(i + 1, closeIdx);
            tokens.push(
              ...tokenizeInline(inner, {
                ...activeMarks,
                italic: true,
              }),
            );
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return tokens;
}

export function parseMarkdownInlines(
  text: string,
  options: ParseMarkdownInlinesOptions = {},
): JsonMlElement[] {
  const defaultMarks = options.defaultMarks ?? {};
  const lines = text.split("\n");
  const allTokens: InlineToken[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (idx > 0) {
      allTokens.push({ kind: "br" });
    }
    allTokens.push(...tokenizeInline(lines[idx] ?? "", defaultMarks));
  }
  return tokensToJsonMlInlines(allTokens);
}

function computeIndentLevel(rawIndent: string): number {
  let spaces = 0;
  for (const ch of rawIndent) {
    spaces += ch === "\t" ? 2 : 1;
  }
  return Math.floor(spaces / 2);
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})([^\n]*)$/;
const HR_RE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^[ \t]*>[ \t]?(.*)$/;
const ALERT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i;
const TASK_LIST_RE = /^([ \t]*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET_LIST_RE = /^([ \t]*)[-*+]\s+(.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d+)\.\s+(.*)$/;
const GFM_TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;
const CELL_BR_RE = /^<br\s*\/?>/i;

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  let k = index - 1;
  while (k >= 0 && text[k] === "\\") {
    backslashes += 1;
    k -= 1;
  }
  return backslashes % 2 === 1;
}

function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && !isEscapedAt(line, i)) {
      return true;
    }
  }
  return false;
}

function splitTableRowCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (
    trimmed.length > 0 &&
    trimmed.endsWith("|") &&
    !isEscapedAt(trimmed, trimmed.length - 1)
  ) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "|" && !isEscapedAt(trimmed, i)) {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i]!;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseGfmTableSeparatorRow(line: string): number | undefined {
  if (!hasUnescapedPipe(line)) {
    return undefined;
  }
  const cells = splitTableRowCells(line);
  if (cells.length === 0) {
    return undefined;
  }
  for (const cell of cells) {
    if (!GFM_TABLE_SEP_CELL_RE.test(cell)) {
      return undefined;
    }
  }
  return cells.length;
}

function isTableStartAt(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) {
    return false;
  }
  const headerLine = lines[index] ?? "";
  const separatorLine = lines[index + 1] ?? "";
  if (!hasUnescapedPipe(headerLine)) {
    return false;
  }
  const sepCols = parseGfmTableSeparatorRow(separatorLine);
  if (sepCols === undefined) {
    return false;
  }
  const headerCells = splitTableRowCells(headerLine);
  return headerCells.length === sepCols;
}

function preprocessTableCellMarkdown(rawCell: string): string {
  let out = "";
  let i = 0;

  while (i < rawCell.length) {
    const ch = rawCell[i]!;

    // 保留行内代码内的字面 <br>，按 GFM 4.10 将代码内的 \| 还原为 |
    if (ch === "`") {
      let tickCount = 1;
      while (rawCell[i + tickCount] === "`") {
        tickCount += 1;
      }
      const fence = "`".repeat(tickCount);
      const closeIdx = rawCell.indexOf(fence, i + tickCount);
      if (closeIdx !== -1) {
        const inner = rawCell
          .slice(i + tickCount, closeIdx)
          .replace(/\\\|/g, "|");
        out += `${fence}${inner}${fence}`;
        i = closeIdx + tickCount;
        continue;
      }
      out += fence;
      i += tickCount;
      continue;
    }

    // 保留反斜杠转义交由共享行内解析器处理（如 \|、\*、\\）
    if (ch === "\\" && i + 1 < rawCell.length) {
      out += rawCell.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "<") {
      const brMatch = CELL_BR_RE.exec(rawCell.slice(i));
      if (brMatch?.[0]) {
        out += "\n";
        i += brMatch[0].length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function measureVisibleDisplayUnits(preprocessedCell: string): number {
  const simplified = preprocessedCell
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1")
    .replace(/(\*\*\*|\*\*|__|~~|`)/g, "");

  let maxUnits = 0;
  for (const line of simplified.split("\n")) {
    let units = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0) ?? 0;
      units += code > 0xff ? 2 : 1;
    }
    if (units > maxUnits) {
      maxUnits = units;
    }
  }
  return maxUnits;
}

function estimateTableColsWidth(rows: readonly (readonly string[])[]): number[] {
  const colCount = rows[0]?.length ?? 0;
  if (colCount === 0) {
    return [];
  }

  const rawWidths: number[] = [];
  for (let col = 0; col < colCount; col += 1) {
    let maxUnits = 6;
    for (const row of rows) {
      const cell = row[col] ?? "";
      const units = measureVisibleDisplayUnits(cell);
      if (units > maxUnits) {
        maxUnits = units;
      }
    }
    rawWidths.push(Math.max(100, Math.min(480, Math.round(maxUnits * 10 + 48))));
  }

  if (colCount === 1) {
    return [Math.max(180, Math.min(660, rawWidths[0]!))];
  }

  const maxTotalWidth = 720;
  const totalRaw = rawWidths.reduce((sum, w) => sum + w, 0);
  if (totalRaw <= maxTotalWidth) {
    return rawWidths;
  }

  const minColWidth = 80;
  return rawWidths.map((w) =>
    Math.max(minColWidth, Math.round((w / totalRaw) * maxTotalWidth)),
  );
}

function buildSimpleTableBlock(
  rawRows: readonly (readonly string[])[],
  generateUuid: () => string,
): JsonMlElement {
  const preprocessedRows = rawRows.map((row) =>
    row.map((cell) => preprocessTableCellMarkdown(cell)),
  );
  const colsWidth = estimateTableColsWidth(preprocessedRows);

  const trNodes: JsonMlElement[] = preprocessedRows.map((row, rowIdx) => {
    const tcNodes: JsonMlElement[] = row.map((cellText) => {
      const inlines = parseMarkdownInlines(
        cellText,
        rowIdx === 0 ? { defaultMarks: { bold: true } } : undefined,
      );
      return [
        "tc",
        { uuid: generateUuid() },
        ["p", { uuid: generateUuid() }, ...inlines],
      ];
    });
    return ["tr", { uuid: generateUuid() }, ...tcNodes];
  });

  return ["table", { uuid: generateUuid(), colsWidth }, ...trNodes];
}

function isBlockBoundaryLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return (
    HEADING_RE.test(trimmed) ||
    FENCE_OPEN_RE.test(trimmed) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    TASK_LIST_RE.test(line) ||
    BULLET_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line)
  );
}

type ListKind = "bullet" | "ordered" | "task";

interface InternalMarkdownToAdocOptions extends MarkdownToAdocOptions {
  inCallout?: boolean;
}

function convertMarkdownToAdoc(
  markdown: string,
  options: InternalMarkdownToAdocOptions = {},
): MarkdownToAdocResult {
  const generateUuid = options.generateUuid ?? (() => crypto.randomUUID());
  const inCallout = Boolean(options.inCallout);
  const normalized = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const blocks: JsonMlElement[] = [];
  const pluginParts: PluginPartInit[] = [];

  let activeListKind: ListKind | undefined;
  let activeListId: string | undefined;
  const startedOrderedLevels = new Set<string>();

  const resetListContext = (): void => {
    activeListKind = undefined;
    activeListId = undefined;
    startedOrderedLevels.clear();
  };

  const ensureListId = (kind: ListKind): string => {
    if (activeListKind !== kind || !activeListId) {
      activeListKind = kind;
      activeListId = generateUuid();
      startedOrderedLevels.clear();
    }
    return activeListId;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    // 跳过空行
    if (trimmed.length === 0) {
      resetListContext();
      i += 1;
      continue;
    }

    // 1. 围栏代码块 ```lang ... ``` 或 ~~~lang ... ~~~
    const fenceOpen = FENCE_OPEN_RE.exec(trimmed);
    if (fenceOpen?.[1]) {
      resetListContext();
      const fenceMarker = fenceOpen[1];
      const fenceChar = fenceMarker[0]!;
      const fenceLen = fenceMarker.length;
      const rawSyntax = (fenceOpen[2] ?? "").trim().split(/\s+/)[0] || "";
      const syntax = rawSyntax || "plaintext";
      const codeLines: string[] = [];
      i += 1;

      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length) {
        const candidate = lines[i] ?? "";
        if (closeRe.test(candidate.trim())) {
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }

      const code = codeLines.join("\n");
      if (
        !inCallout &&
        rawSyntax.toLowerCase() === "mermaid" &&
        code.trim().length > 0
      ) {
        const blockUuid = generateUuid();
        const partUuid = generateUuid();
        blocks.push([
          "card",
          {
            cardType: "hetu",
            height: 28,
            metadata: {
              id: partUuid,
              type: TEXT_DIAGRAM_PLUGIN_TYPE,
            },
            uuid: blockUuid,
          },
          [
            "span",
            { "data-type": "text" },
            ["span", { "data-type": "leaf" }, ""],
          ],
        ]);
        pluginParts.push({
          partId: partUuid,
          partType: TEXT_DIAGRAM_PLUGIN_TYPE,
          data: {
            type: "mermaid",
            code,
          },
        });
        continue;
      }

      blocks.push([
        "code",
        {
          uuid: generateUuid(),
          syntax,
          code,
        },
      ]);
      continue;
    }

    // 2. 标题 h1–h6
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch?.[1]) {
      resetListContext();
      const level = headingMatch[1].length;
      const content = (headingMatch[2] ?? "").replace(/\s+#+\s*$/, "").trim();
      blocks.push([
        `h${level}`,
        { uuid: generateUuid() },
        ...parseMarkdownInlines(content),
      ]);
      i += 1;
      continue;
    }

    // 3. 水平分割线
    if (HR_RE.test(line)) {
      resetListContext();
      blocks.push(["hr", { uuid: generateUuid() }]);
      i += 1;
      continue;
    }

    // 4. 任务列表 - [ ] / - [x]
    const taskMatch = TASK_LIST_RE.exec(line);
    if (taskMatch) {
      const listId = ensureListId("task");
      const level = computeIndentLevel(taskMatch[1] ?? "");
      const isChecked = (taskMatch[2] ?? "").toLowerCase() === "x";
      const itemText = taskMatch[3] ?? "";
      blocks.push([
        "p",
        {
          uuid: generateUuid(),
          list: {
            listId,
            level,
            isOrdered: false,
            isTaskList: true,
            isChecked,
          },
        },
        ...parseMarkdownInlines(itemText),
      ]);
      i += 1;
      continue;
    }

    // 5. 无序列表 - / * / +
    const bulletMatch = BULLET_LIST_RE.exec(line);
    if (bulletMatch) {
      const listId = ensureListId("bullet");
      const level = computeIndentLevel(bulletMatch[1] ?? "");
      const itemText = bulletMatch[2] ?? "";
      blocks.push([
        "p",
        {
          uuid: generateUuid(),
          list: {
            listId,
            level,
            isOrdered: false,
          },
        },
        ...parseMarkdownInlines(itemText),
      ]);
      i += 1;
      continue;
    }

    // 6. 有序列表 1. / 2.
    const orderedMatch = ORDERED_LIST_RE.exec(line);
    if (orderedMatch) {
      const listId = ensureListId("ordered");
      const level = computeIndentLevel(orderedMatch[1] ?? "");
      const num = Number(orderedMatch[2] ?? "1");
      const itemText = orderedMatch[3] ?? "";
      const levelKey = `${listId}:${level}`;
      const listAttr: Record<string, unknown> = {
        listId,
        level,
        isOrdered: true,
      };
      if (!startedOrderedLevels.has(levelKey)) {
        listAttr.start = Number.isFinite(num) && num >= 1 ? num : 1;
        startedOrderedLevels.add(levelKey);
      }
      blocks.push([
        "p",
        {
          uuid: generateUuid(),
          list: listAttr,
        },
        ...parseMarkdownInlines(itemText),
      ]);
      i += 1;
      continue;
    }

    // 7. 引用块 > ... 与标准 Markdown Alert > [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]
    const quoteMatch = BLOCKQUOTE_RE.exec(line);
    if (quoteMatch) {
      resetListContext();
      const quoteLines: string[] = [quoteMatch[1] ?? ""];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        const nextQuote = BLOCKQUOTE_RE.exec(nextLine);
        if (!nextQuote) {
          break;
        }
        quoteLines.push(nextQuote[1] ?? "");
        i += 1;
      }

      const alertMatch = !inCallout
        ? ALERT_HEADER_RE.exec((quoteLines[0] ?? "").trim())
        : null;
      if (alertMatch?.[1]) {
        const alertType = alertMatch[1].toUpperCase() as CalloutAlertType;
        const firstLineRest = (alertMatch[2] ?? "").trim();
        const bodyLines =
          firstLineRest.length > 0
            ? [firstLineRest, ...quoteLines.slice(1)]
            : quoteLines.slice(1);
        const innerResult = convertMarkdownToAdoc(bodyLines.join("\n"), {
          generateUuid,
          inCallout: true,
        });
        if (innerResult.pluginParts.length > 0) {
          pluginParts.push(...innerResult.pluginParts);
        }
        const innerBlocks: JsonMlElement[] =
          innerResult.blocks.length > 0
            ? innerResult.blocks
            : [
                [
                  "p",
                  { uuid: generateUuid() },
                  [
                    "span",
                    { "data-type": "text" },
                    ["span", { "data-type": "leaf" }, ""],
                  ],
                ],
              ];
        blocks.push([
          "container",
          {
            subType: "colorBlocks",
            metadata: buildCalloutMetadata(alertType),
            uuid: generateUuid(),
          },
          ...innerBlocks,
        ]);
        continue;
      }

      blocks.push([
        "p",
        { uuid: generateUuid(), quote: true },
        ...parseMarkdownInlines(quoteLines.join("\n")),
      ]);
      continue;
    }

    // 8. GFM 简单表格（表头行 + 分隔行 + 数据行；高亮块内部不生成原生表格）
    if (!inCallout && isTableStartAt(lines, i)) {
      resetListContext();
      const headerCells = splitTableRowCells(line);
      const colCount = headerCells.length;
      const tableRows: string[][] = [headerCells];
      i += 2;

      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (
          nextLine.trim().length === 0 ||
          isBlockBoundaryLine(nextLine) ||
          !hasUnescapedPipe(nextLine)
        ) {
          break;
        }
        const rawCells = splitTableRowCells(nextLine);
        const normalizedRow = Array.from(
          { length: colCount },
          (_, colIdx) => rawCells[colIdx] ?? "",
        );
        tableRows.push(normalizedRow);
        i += 1;
      }

      blocks.push(buildSimpleTableBlock(tableRows, generateUuid));
      continue;
    }

    // 9. 普通段落（合并连续非边界行）
    resetListContext();
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i] ?? "";
      if (
        isBlockBoundaryLine(nextLine) ||
        (!inCallout && isTableStartAt(lines, i))
      ) {
        break;
      }
      paraLines.push(nextLine);
      i += 1;
    }

    blocks.push([
      "p",
      { uuid: generateUuid() },
      ...parseMarkdownInlines(paraLines.join("\n")),
    ]);
  }

  return { blocks, pluginParts };
}

export function markdownToAdoc(
  markdown: string,
  options: MarkdownToAdocOptions = {},
): MarkdownToAdocResult {
  return convertMarkdownToAdoc(markdown, options);
}

export function markdownToAdocBlocks(
  markdown: string,
  options: MarkdownToAdocOptions = {},
): JsonMlElement[] {
  return markdownToAdoc(markdown, options).blocks;
}
