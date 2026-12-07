import crypto from "node:crypto";
import type { JsonMlElement, PluginPartInit } from "../types.js";
import {
  createCalloutContainerNode,
  type CalloutAlertType,
} from "./callout.js";
import {
  createFormulaTagNode,
  tryFindInlineFormulaEnd,
  tryParseBlockFormula,
} from "./formula.js";
import type { AdocBuildContext } from "./jsonml.js";
import {
  createInlineImageRejectedError,
  createPendingImageParagraphNode,
  parseMarkdownImageAt,
  tryParseStandaloneMarkdownImage,
  type PendingLocalImage,
} from "./local-image.js";
import {
  buildSimpleTableBlock,
  hasUnescapedPipe,
  isTableStartAt,
  splitTableRowCells,
} from "./table.js";
import {
  createTextDiagramCardNode,
  resolveTextDiagramLanguage,
} from "./text-diagram.js";
import {
  createWhiteboardCardNode,
  isWhiteboardFenceLanguage,
  parseAndValidateWhiteboardSpec,
} from "./whiteboard.js";

/**
 * Markdown → 文字文档（adoc）规范 JSONML 文档块转换器：
 * - 为每个顶层文档块生成唯一 uuid（默认 crypto.randomUUID()）
 * - 文本采用钉钉三层规范结构：["span", {"data-type":"text"}, ["span", {"data-type":"leaf", ...marks}, "..."]]
 * - 列表按钉钉扁平 p + attrs.list 规范输出（支持无序/有序/任务列表与缩进层级）
 * - 围栏代码块支持 ```mermaid 及显式文本绘图语言路由为钉钉原生文本绘图卡片 + 插件 part 初始化载荷，普通语言保留 ["code", ...]
 * - 数学公式支持行内 $...$ 与独立公式段 $$...$$ 路由为钉钉原生公式标签 + 插件 part 初始化载荷
 */

export interface MarkdownToAdocOptions {
  generateUuid?: () => string;
  contentBaseDir?: string;
}

export interface ParseMarkdownInlinesOptions {
  defaultMarks?: TextMarks;
  buildContext?: AdocBuildContext;
  generateUuid?: () => string;
  pluginParts?: PluginPartInit[];
}

export interface MarkdownToAdocResult {
  blocks: JsonMlElement[];
  pluginParts: PluginPartInit[];
  pendingImages: PendingLocalImage[];
}

export interface TextMarks {
  bold?: true;
  italic?: true;
  strike?: true;
}

type InlineToken =
  | { kind: "leaf"; text: string; marks: TextMarks }
  | { kind: "inlineCode"; code: string }
  | { kind: "formula"; formula: string }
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

function createEmptyTextSpan(): JsonMlElement {
  return [
    "span",
    { "data-type": "text" },
    ["span", { "data-type": "leaf" }, ""],
  ];
}

function isTextSpanElement(element: JsonMlElement): boolean {
  if (element[0] !== "span") {
    return false;
  }
  const attrs = element[1];
  return (
    Boolean(attrs) &&
    typeof attrs === "object" &&
    !Array.isArray(attrs) &&
    (attrs as Record<string, unknown>)["data-type"] === "text"
  );
}

function tokensToJsonMlInlines(
  tokens: InlineToken[],
  buildContext?: AdocBuildContext,
  generateUuid: () => string = buildContext?.generateUuid ??
    (() => crypto.randomUUID()),
  flankInlineElements = true,
): JsonMlElement[] {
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

  const ensureLeadingTextSpan = (): void => {
    if (!flankInlineElements) {
      return;
    }
    const last = result[result.length - 1];
    if (!last || !isTextSpanElement(last)) {
      result.push(createEmptyTextSpan());
    }
  };

  for (const token of tokens) {
    if (token.kind === "leaf") {
      pendingLeaves.push({ text: token.text, marks: token.marks });
      continue;
    }

    flushLeaves();

    if (token.kind === "inlineCode") {
      ensureLeadingTextSpan();
      result.push([
        "inlineCode",
        { uuid: generateUuid() },
        [
          "span",
          { "data-type": "text" },
          ["span", { "data-type": "leaf" }, token.code],
        ],
      ]);
      continue;
    }

    if (token.kind === "formula") {
      if (buildContext) {
        ensureLeadingTextSpan();
        result.push(createFormulaTagNode(token.formula, buildContext));
      } else {
        pendingLeaves.push({ text: `$${token.formula}$`, marks: {} });
      }
      continue;
    }

    if (token.kind === "link") {
      ensureLeadingTextSpan();
      const labelTokens = tokenizeInline(
        token.label,
        token.marks,
        Boolean(buildContext),
      );
      const linkChildren: JsonMlElement[] =
        labelTokens.length === 0
          ? [
              [
                "span",
                { "data-type": "text" },
                ["span", { "data-type": "leaf" }, token.href],
              ],
            ]
          : tokensToJsonMlInlines(
              labelTokens,
              buildContext,
              generateUuid,
              false,
            );
      result.push([
        "a",
        { href: token.href, uuid: generateUuid() },
        ...linkChildren,
      ]);
      continue;
    }

    if (token.kind === "br") {
      ensureLeadingTextSpan();
      result.push([
        "br",
        { type: "textWrapping" },
        createEmptyTextSpan(),
      ]);
    }
  }

  flushLeaves();

  if (result.length === 0) {
    return [createEmptyTextSpan()];
  }
  if (flankInlineElements && !isTextSpanElement(result[result.length - 1]!)) {
    result.push(createEmptyTextSpan());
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

function tokenizeInline(
  input: string,
  activeMarks: TextMarks,
  enableFormula: boolean,
): InlineToken[] {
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

    // 1. 反斜杠转义（含 \$）
    if (ch === "\\" && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (/[\\`*_{}[\]()#+\-.!~|>$]/.test(next)) {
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

    // 3. 行内数学公式 $...$（优先于链接与强调，避免公式内 _ / * / [] 被误解析）
    if (enableFormula && ch === "$") {
      const closeIdx = tryFindInlineFormulaEnd(input, i);
      if (closeIdx > i + 1) {
        flushPlain();
        tokens.push({
          kind: "formula",
          formula: input.slice(i + 1, closeIdx),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    // 3.5 行内图片语法 ![alt](path)（不允许图文混排，必须置于顶层独立段落）
    if (ch === "!" && input[i + 1] === "[") {
      if (parseMarkdownImageAt(input, i)) {
        throw createInlineImageRejectedError();
      }
    }

    // 4. 链接 [label](href)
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

    // 5. 加粗斜体 ***text*** 或 ___text___
    if (input.startsWith("***", i) || input.startsWith("___", i)) {
      const delim = input.slice(i, i + 3);
      const closeIdx = findMatchingDelimiter(input, i + 3, delim);
      if (closeIdx > i + 3) {
        flushPlain();
        const inner = input.slice(i + 3, closeIdx);
        tokens.push(
          ...tokenizeInline(
            inner,
            {
              ...activeMarks,
              bold: true,
              italic: true,
            },
            enableFormula,
          ),
        );
        i = closeIdx + 3;
        continue;
      }
    }

    // 6. 加粗 **text** 或 __text__
    if (input.startsWith("**", i) || input.startsWith("__", i)) {
      const delim = input.slice(i, i + 2);
      const closeIdx = findMatchingDelimiter(input, i + 2, delim);
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = input.slice(i + 2, closeIdx);
        tokens.push(
          ...tokenizeInline(
            inner,
            {
              ...activeMarks,
              bold: true,
            },
            enableFormula,
          ),
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 7. 删除线 ~~text~~
    if (input.startsWith("~~", i)) {
      const closeIdx = findMatchingDelimiter(input, i + 2, "~~");
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = input.slice(i + 2, closeIdx);
        tokens.push(
          ...tokenizeInline(
            inner,
            {
              ...activeMarks,
              strike: true,
            },
            enableFormula,
          ),
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 8. 斜体 *text* 或 _text_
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
              ...tokenizeInline(
                inner,
                {
                  ...activeMarks,
                  italic: true,
                },
                enableFormula,
              ),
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

function resolveInlineBuildContext(
  options: ParseMarkdownInlinesOptions,
): AdocBuildContext | undefined {
  if (options.buildContext) {
    return options.buildContext;
  }
  if (options.pluginParts) {
    return {
      pluginParts: options.pluginParts,
      generateUuid: options.generateUuid ?? (() => crypto.randomUUID()),
    };
  }
  return undefined;
}

export function parseMarkdownInlines(
  text: string,
  options: ParseMarkdownInlinesOptions = {},
): JsonMlElement[] {
  const defaultMarks = options.defaultMarks ?? {};
  const buildContext = resolveInlineBuildContext(options);
  const enableFormula = Boolean(buildContext);
  const lines = text.split("\n");
  const allTokens: InlineToken[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (idx > 0) {
      allTokens.push({ kind: "br" });
    }
    allTokens.push(...tokenizeInline(lines[idx] ?? "", defaultMarks, enableFormula));
  }
  const generateUuid =
    buildContext?.generateUuid ??
    options.generateUuid ??
    (() => crypto.randomUUID());
  return tokensToJsonMlInlines(allTokens, buildContext, generateUuid, true);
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

function isBlockBoundaryLine(line: string, inCallout = false): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return (
    HEADING_RE.test(trimmed) ||
    FENCE_OPEN_RE.test(trimmed) ||
    (!inCallout && HR_RE.test(line)) ||
    BLOCKQUOTE_RE.test(line) ||
    TASK_LIST_RE.test(line) ||
    BULLET_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line)
  );
}

type ListKind = "bullet" | "ordered" | "task";

function convertMarkdownBlocks(
  markdown: string,
  buildContext: AdocBuildContext,
  inCallout: boolean,
): JsonMlElement[] {
  const normalized = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const blocks: JsonMlElement[] = [];
  const inlineOptions: ParseMarkdownInlinesOptions = { buildContext };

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
      activeListId = buildContext.generateUuid();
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
      if (!inCallout && isWhiteboardFenceLanguage(rawSyntax)) {
        const whiteboardSpec = parseAndValidateWhiteboardSpec(code);
        blocks.push(createWhiteboardCardNode(whiteboardSpec, buildContext));
        continue;
      }

      const diagramLang = !inCallout
        ? resolveTextDiagramLanguage(rawSyntax)
        : undefined;
      if (diagramLang && code.trim().length > 0) {
        blocks.push(createTextDiagramCardNode(diagramLang, code, buildContext));
        continue;
      }

      blocks.push([
        "code",
        {
          uuid: buildContext.generateUuid(),
          syntax,
          code,
        },
      ]);
      continue;
    }

    // 1.5 独立数学公式段 $$...$$（单行与多行）
    const blockFormula = tryParseBlockFormula(lines, i);
    if (blockFormula) {
      resetListContext();
      blocks.push([
        "p",
        { uuid: buildContext.generateUuid() },
        createEmptyTextSpan(),
        createFormulaTagNode(blockFormula.formula, buildContext),
        createEmptyTextSpan(),
      ]);
      i = blockFormula.nextIndex;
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
        { uuid: buildContext.generateUuid() },
        ...parseMarkdownInlines(content, inlineOptions),
      ]);
      i += 1;
      continue;
    }

    // 3. 水平分割线（高亮块内部不生成原生 hr，避免超出简单高亮块白名单）
    if (!inCallout && HR_RE.test(line)) {
      resetListContext();
      blocks.push(["hr", { uuid: buildContext.generateUuid() }]);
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
          uuid: buildContext.generateUuid(),
          list: {
            listId,
            level,
            isOrdered: false,
            isTaskList: true,
            isChecked,
          },
        },
        ...parseMarkdownInlines(itemText, inlineOptions),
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
          uuid: buildContext.generateUuid(),
          list: {
            listId,
            level,
            isOrdered: false,
          },
        },
        ...parseMarkdownInlines(itemText, inlineOptions),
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
          uuid: buildContext.generateUuid(),
          list: listAttr,
        },
        ...parseMarkdownInlines(itemText, inlineOptions),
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
        const innerBlocks = convertMarkdownBlocks(
          bodyLines.join("\n"),
          buildContext,
          true,
        );
        blocks.push(
          createCalloutContainerNode(alertType, innerBlocks, buildContext),
        );
        continue;
      }

      blocks.push([
        "p",
        { uuid: buildContext.generateUuid(), quote: true },
        ...parseMarkdownInlines(quoteLines.join("\n"), inlineOptions),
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
          isBlockBoundaryLine(nextLine, inCallout) ||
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

      blocks.push(
        buildSimpleTableBlock(tableRows, buildContext, parseMarkdownInlines),
      );
      continue;
    }

    // 8.5 独立本地 PNG 图片段落 ![alt](path)（仅顶层允许，不支持高亮块内或图文混排）
    const standaloneImage = tryParseStandaloneMarkdownImage(line);
    if (standaloneImage) {
      if (inCallout) {
        throw createInlineImageRejectedError();
      }
      const nextLine = i + 1 < lines.length ? (lines[i + 1] ?? "") : undefined;
      if (
        nextLine !== undefined &&
        !isBlockBoundaryLine(nextLine, inCallout) &&
        !isTableStartAt(lines, i + 1) &&
        !tryParseBlockFormula(lines, i + 1) &&
        !tryParseStandaloneMarkdownImage(nextLine)
      ) {
        throw createInlineImageRejectedError();
      }
      resetListContext();
      blocks.push(createPendingImageParagraphNode(standaloneImage, buildContext));
      i += 1;
      continue;
    }

    // 9. 普通段落（合并连续非边界行）
    resetListContext();
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i] ?? "";
      if (
        isBlockBoundaryLine(nextLine, inCallout) ||
        (!inCallout && isTableStartAt(lines, i)) ||
        tryParseBlockFormula(lines, i)
      ) {
        break;
      }
      paraLines.push(nextLine);
      i += 1;
    }

    blocks.push([
      "p",
      { uuid: buildContext.generateUuid() },
      ...parseMarkdownInlines(paraLines.join("\n"), inlineOptions),
    ]);
  }

  return blocks;
}

export function markdownToAdoc(
  markdown: string,
  options: MarkdownToAdocOptions = {},
): MarkdownToAdocResult {
  const buildContext: AdocBuildContext = {
    generateUuid: options.generateUuid ?? (() => crypto.randomUUID()),
    pluginParts: [],
    contentBaseDir: options.contentBaseDir,
    pendingImages: [],
  };
  const blocks = convertMarkdownBlocks(markdown, buildContext, false);
  return {
    blocks,
    pluginParts: buildContext.pluginParts,
    pendingImages: buildContext.pendingImages ?? [],
  };
}

export function markdownToAdocBlocks(
  markdown: string,
  options: MarkdownToAdocOptions = {},
): JsonMlElement[] {
  return markdownToAdoc(markdown, options).blocks;
}
