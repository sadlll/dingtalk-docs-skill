import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  NormalizedBlock,
  NormalizedDocument,
  RenderMarkdownOptions,
} from "../types.js";
import { resolveCalloutAlertType } from "./callout.js";

/**
 * 文字文档（adoc / application/x-alidocs-word）JSONML 规范化与 Markdown 渲染核心模块：
 * 将 JSONML body 树与同文档包插件 parts 规范化为文档块（Block）列表并渲染 Markdown，
 * 同时对无法无损转纯 Markdown 的复杂富文本块标记为保留块（Opaque Block）。
 */

export const ADOC_RAW_CONTENT_TYPE = "application/x-alidocs-word";
export const TEXT_DIAGRAM_PLUGIN_TYPE =
  "application/x-alidocs-plugin-text-diagram";
export const FORMULA_PLUGIN_TYPE = "application/x-alidocs-plugin-formula";

export interface NormalizeAdocOptions {
  mainPartId: string;
  rawContentType?: string;
  parts?: Record<string, AlidocsPackagePart>;
}

const LIST_BLOCK_TYPES = new Set([
  "bullet_list_item",
  "ordered_list_item",
  "task_list_item",
]);

const ALLOWED_CALLOUT_CHILD_TYPES = new Set([
  "paragraph",
  "heading",
  "bullet_list_item",
  "ordered_list_item",
  "task_list_item",
  "blockquote",
  "code",
  "hr",
]);

const KNOWN_SAFE_INLINE_TAGS = new Set(["span", "text", "inlineCode", "a", "br"]);

interface OpaqueDetection {
  type: string;
  reason: string;
}

function hasCommentAnchorAttr(attrs: Record<string, unknown>): boolean {
  for (const [key, val] of Object.entries(attrs)) {
    if (!/comment/i.test(key)) {
      continue;
    }
    if (Array.isArray(val) && val.length > 0) {
      return true;
    }
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
    if (typeof val === "boolean" && val) {
      return true;
    }
    if (isPlainObject(val) && Object.keys(val).length > 0) {
      return true;
    }
  }
  return false;
}

function hasFootnoteRefAttr(attrs: Record<string, unknown>): boolean {
  return Array.isArray(attrs.refs) && attrs.refs.length > 0;
}

type FormulaTagResolution =
  | { ok: true; formula: string }
  | { ok: false; opaque: OpaqueDetection };

function tryResolveFormulaTag(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
): FormulaTagResolution | undefined {
  if (
    attrs.tagType !== "hetu" ||
    !isPlainObject(attrs.metadata) ||
    attrs.metadata.type !== FORMULA_PLUGIN_TYPE
  ) {
    return undefined;
  }

  if (hasCommentAnchorAttr(attrs)) {
    return {
      ok: false,
      opaque: { type: "comment", reason: "comment_anchor" },
    };
  }
  if (hasFootnoteRefAttr(attrs)) {
    return {
      ok: false,
      opaque: { type: "footnote", reason: "footnote_ref" },
    };
  }

  const partId =
    typeof attrs.metadata.id === "string" ? attrs.metadata.id.trim() : "";
  const part = partId ? parts?.[partId] : undefined;
  if (
    part &&
    typeof part.type === "string" &&
    part.type.length > 0 &&
    part.type !== FORMULA_PLUGIN_TYPE
  ) {
    return {
      ok: false,
      opaque: { type: "formula", reason: "invalid_formula_part" },
    };
  }

  const partData = part && isPlainObject(part.data) ? part.data : undefined;
  const rawFormula =
    partData && typeof partData.formula === "string" ? partData.formula : "";

  if (rawFormula.trim().length === 0) {
    return {
      ok: false,
      opaque: { type: "formula", reason: "missing_formula_part" },
    };
  }

  return { ok: true, formula: rawFormula };
}

function detectOpaqueInElement(
  element: JsonMlElement,
  parts?: Record<string, AlidocsPackagePart>,
): OpaqueDetection | undefined {
  const attrs = getElementAttrs(element);
  if (hasCommentAnchorAttr(attrs)) {
    return { type: "comment", reason: "comment_anchor" };
  }
  if (hasFootnoteRefAttr(attrs)) {
    return { type: "footnote", reason: "footnote_ref" };
  }

  return detectOpaqueInChildren(getElementChildren(element), parts);
}

function detectOpaqueInChildren(
  children: unknown[],
  parts?: Record<string, AlidocsPackagePart>,
): OpaqueDetection | undefined {
  for (const child of children) {
    if (!isJsonMlElement(child)) {
      continue;
    }
    const tag = child[0];
    const attrs = getElementAttrs(child);

    if (tag === "img") {
      return { type: "img", reason: "inline_img" };
    }
    if (tag === "span" && attrs["data-type"] === "mention") {
      return { type: "mention", reason: "inline_mention" };
    }
    if (tag === "tag") {
      const formulaResolution = tryResolveFormulaTag(attrs, parts);
      if (formulaResolution) {
        if (!formulaResolution.ok) {
          return formulaResolution.opaque;
        }
        const nestedInFormula = detectOpaqueInChildren(
          getElementChildren(child),
          parts,
        );
        if (nestedInFormula) {
          return nestedInFormula;
        }
        continue;
      }
      const tagType = typeof attrs.tagType === "string" ? attrs.tagType : "";
      return tagType === "formula"
        ? { type: "formula", reason: "inline_formula" }
        : { type: "tag", reason: `inline_tag:${tagType || "unknown"}` };
    }
    if (tag.startsWith("cangjie-")) {
      return { type: tag, reason: `inline_cangjie:${tag}` };
    }
    if (
      tag === "a" &&
      isPlainObject(attrs.cardInfo) &&
      attrs.cardInfo.displayType === "card"
    ) {
      return { type: "card", reason: "inline_link_card" };
    }
    if (hasCommentAnchorAttr(attrs)) {
      return { type: "comment", reason: "comment_anchor" };
    }
    if (hasFootnoteRefAttr(attrs)) {
      return { type: "footnote", reason: "footnote_ref" };
    }
    if (!KNOWN_SAFE_INLINE_TAGS.has(tag)) {
      return { type: tag, reason: `unsupported_inline_tag:${tag}` };
    }

    const nested = detectOpaqueInChildren(getElementChildren(child), parts);
    if (nested) {
      return nested;
    }
  }

  return undefined;
}

function resolveOpaqueBlockClassification(
  tag: string,
  attrs: Record<string, unknown>,
): OpaqueDetection {
  if (tag === "table") {
    return attrs.sr === true
      ? { type: "columns", reason: "block_columns_layout" }
      : { type: "table", reason: "block_table" };
  }
  if (tag === "container") {
    return attrs.subType === "colorBlocks"
      ? { type: "callout", reason: "block_callout_container" }
      : { type: "container", reason: "block_container" };
  }
  if (
    tag === "card" ||
    tag === "embed" ||
    tag === "onlineVideo" ||
    tag === "toc" ||
    tag === "refblock" ||
    tag === "img" ||
    tag.startsWith("cangjie-")
  ) {
    return { type: tag, reason: `opaque_block_tag:${tag}` };
  }
  return { type: tag, reason: `unsupported_block_tag:${tag}` };
}

export function isJsonMlElement(value: unknown): value is JsonMlElement {
  return Array.isArray(value) && typeof value[0] === "string";
}

export function getElementAttrs(element: JsonMlElement): Record<string, unknown> {
  return isPlainObject(element[1]) ? element[1] : {};
}

export function getElementChildren(element: JsonMlElement): unknown[] {
  return isPlainObject(element[1]) ? element.slice(2) : element.slice(1);
}

function extractPlainText(
  children: unknown[],
  parts?: Record<string, AlidocsPackagePart>,
): string {
  const chunks: string[] = [];
  for (const child of children) {
    if (typeof child === "string") {
      chunks.push(child);
    } else if (isJsonMlElement(child)) {
      const tag = child[0];
      const attrs = getElementAttrs(child);
      if (tag === "br") {
        chunks.push("\n");
      } else if (tag === "code" && typeof attrs.code === "string") {
        chunks.push(attrs.code);
      } else if (tag === "tag") {
        const formulaResolution = tryResolveFormulaTag(attrs, parts);
        if (formulaResolution?.ok) {
          chunks.push(formulaResolution.formula);
        } else {
          chunks.push(extractPlainText(getElementChildren(child), parts));
        }
      } else {
        chunks.push(extractPlainText(getElementChildren(child), parts));
      }
    }
  }
  return chunks.join("");
}

function wrapInlineCode(codeText: string): string {
  const matches = codeText.match(/`+/g);
  const longest = matches
    ? matches.reduce((max, run) => Math.max(max, run.length), 0)
    : 0;
  const fence = "`".repeat(longest + 1);
  const needsPadding =
    longest > 0 && (codeText.startsWith("`") || codeText.endsWith("`"));
  return needsPadding ? `${fence} ${codeText} ${fence}` : `${fence}${codeText}${fence}`;
}

function wrapFencedCodeBlock(codeText: string, syntax: string): string {
  const matches = codeText.match(/`{3,}/g);
  const longest = matches
    ? matches.reduce((max, run) => Math.max(max, run.length), 0)
    : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  const lang = syntax && syntax !== "plaintext" ? syntax : "";
  return `${fence}${lang}\n${codeText}\n${fence}`;
}

function applyTextMarks(
  rawText: string,
  marks: Record<string, unknown>,
  stripBold = false,
): string {
  if (!rawText) {
    return "";
  }
  const hasBold = !stripBold && marks.bold === true;
  const hasItalic = marks.italic === true;
  const hasStrike = marks.strike === true || marks.dstrike === true;

  if (!hasBold && !hasItalic && !hasStrike) {
    return rawText;
  }

  // 保留首尾空白在标记之外，确保 CommonMark 合法渲染
  const leading = /^\s*/.exec(rawText)?.[0] ?? "";
  const trailing = /\s*$/.exec(rawText)?.[0] ?? "";
  const core = rawText.slice(leading.length, rawText.length - trailing.length);
  if (!core) {
    return rawText;
  }

  let formatted = core;
  if (hasStrike) {
    formatted = `~~${formatted}~~`;
  }
  if (hasItalic) {
    formatted = `*${formatted}*`;
  }
  if (hasBold) {
    formatted = `**${formatted}**`;
  }
  return `${leading}${formatted}${trailing}`;
}

interface RenderInlinesOptions {
  stripBold?: boolean;
  parts?: Record<string, AlidocsPackagePart>;
}

function renderInlines(
  children: unknown[],
  options?: RenderInlinesOptions,
): string {
  const chunks: string[] = [];
  const stripBold = Boolean(options?.stripBold);
  const parts = options?.parts;

  for (const child of children) {
    if (typeof child === "string") {
      chunks.push(child);
      continue;
    }
    if (!isJsonMlElement(child)) {
      continue;
    }

    const tag = child[0];
    const attrs = getElementAttrs(child);
    const subChildren = getElementChildren(child);

    if (tag === "span") {
      const dataType = attrs["data-type"];
      if (dataType === "text") {
        chunks.push(renderInlines(subChildren, options));
        continue;
      }
      if (dataType === "leaf") {
        const text = extractPlainText(subChildren, parts);
        chunks.push(applyTextMarks(text, attrs, stripBold));
        continue;
      }
      chunks.push(renderInlines(subChildren, options));
      continue;
    }

    if (tag === "text") {
      const text = extractPlainText(subChildren, parts);
      chunks.push(applyTextMarks(text, attrs, stripBold));
      continue;
    }

    if (tag === "inlineCode") {
      const codeText = extractPlainText(subChildren, parts);
      chunks.push(wrapInlineCode(codeText));
      continue;
    }

    if (tag === "tag") {
      const formulaResolution = tryResolveFormulaTag(attrs, parts);
      if (formulaResolution?.ok) {
        chunks.push(`$${formulaResolution.formula.trim()}$`);
        continue;
      }
    }

    if (tag === "a") {
      const href = typeof attrs.href === "string" ? attrs.href.trim() : "";
      const label = renderInlines(subChildren, options) || href;
      chunks.push(href ? `[${label}](${href})` : label);
      continue;
    }

    if (tag === "br") {
      chunks.push("\n");
      continue;
    }

    chunks.push(extractPlainText(subChildren, parts));
  }

  return chunks.join("");
}

function collectStandaloneFormula(
  children: unknown[],
  parts: Record<string, AlidocsPackagePart> | undefined,
  found: string[],
): boolean {
  for (const child of children) {
    if (typeof child === "string") {
      if (child.trim().length > 0) {
        return false;
      }
      continue;
    }
    if (!isJsonMlElement(child)) {
      continue;
    }
    const tag = child[0];
    const attrs = getElementAttrs(child);
    const subChildren = getElementChildren(child);

    if (tag === "tag") {
      const formulaResolution = tryResolveFormulaTag(attrs, parts);
      if (!formulaResolution?.ok) {
        return false;
      }
      found.push(formulaResolution.formula);
      if (found.length > 1) {
        return false;
      }
      continue;
    }
    if (tag === "span" || tag === "text") {
      if (!collectStandaloneFormula(subChildren, parts, found)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function extractStandaloneFormula(
  children: unknown[],
  parts: Record<string, AlidocsPackagePart> | undefined,
): string | undefined {
  const found: string[] = [];
  if (!collectStandaloneFormula(children, parts, found) || found.length !== 1) {
    return undefined;
  }
  return found[0];
}

function formatStandaloneFormula(formula: string): string {
  const trimmed = formula.trim();
  return trimmed.includes("\n") ? `$$\n${trimmed}\n$$` : `$$${trimmed}$$`;
}

function prefixBlockquote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function formatOpaquePlaceholder(blockId: string, type: string): string {
  return `<!-- block:${blockId} type:${type} -->`;
}

export function renderAdocMarkdown(
  blocks: readonly NormalizedBlock[],
  options: RenderMarkdownOptions = {},
): string {
  const withIds = Boolean(options.withIds);
  if (blocks.length === 0) {
    return "";
  }

  if (withIds) {
    return blocks
      .map((block) =>
        block.opaque
          ? formatOpaquePlaceholder(block.blockId, block.type)
          : `${formatOpaquePlaceholder(block.blockId, block.type)}\n${block.markdown}`,
      )
      .join("\n\n");
  }

  let output = "";
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const rendered = block.opaque
      ? formatOpaquePlaceholder(block.blockId, block.type)
      : block.markdown;

    if (i === 0) {
      output = rendered;
      continue;
    }

    const prev = blocks[i - 1]!;
    const bothLists =
      !prev.opaque &&
      !block.opaque &&
      LIST_BLOCK_TYPES.has(prev.type) &&
      LIST_BLOCK_TYPES.has(block.type);
    output += bothLists ? `\n${rendered}` : `\n\n${rendered}`;
  }

  return output;
}

const ALLOWED_TABLE_ATTR_KEYS = new Set([
  "uuid",
  "colsWidth",
  "colWidths",
  "width",
  "align",
  "tableLayout",
  "sr",
]);

const ALLOWED_TR_ATTR_KEYS = new Set(["uuid", "height"]);

const ALLOWED_TC_ATTR_KEYS = new Set([
  "uuid",
  "width",
  "align",
  "vAlign",
  "colSpan",
  "rowSpan",
]);

const ALLOWED_CELL_P_ATTR_KEYS = new Set([
  "uuid",
  "align",
  "textAlign",
  "dir",
]);

function isPositiveNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
  );
}

function isAllowedTableAttrs(
  attrs: Record<string, unknown>,
  colCount: number,
): boolean {
  if (attrs.sr === true) {
    return false;
  }
  if (hasCommentAnchorAttr(attrs) || hasFootnoteRefAttr(attrs)) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_TABLE_ATTR_KEYS.has(key)) {
      return false;
    }
    if (key === "sr" && val !== false) {
      return false;
    }
    if (key === "colsWidth" || key === "colWidths") {
      if (!isPositiveNumberArray(val) || val.length !== colCount) {
        return false;
      }
    }
    if (key === "width") {
      const validNum =
        typeof val === "number" && Number.isFinite(val) && val > 0;
      const validStr = typeof val === "string" && val.trim().length > 0;
      if (!validNum && !validStr) {
        return false;
      }
    }
    if (key === "align" || key === "tableLayout") {
      if (typeof val !== "string") {
        return false;
      }
    }
  }
  return true;
}

function isAllowedTrAttrs(attrs: Record<string, unknown>): boolean {
  if (hasCommentAnchorAttr(attrs) || hasFootnoteRefAttr(attrs)) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_TR_ATTR_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function isAllowedTcAttrs(attrs: Record<string, unknown>): boolean {
  if (hasCommentAnchorAttr(attrs) || hasFootnoteRefAttr(attrs)) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_TC_ATTR_KEYS.has(key)) {
      return false;
    }
    if ((key === "colSpan" || key === "rowSpan") && val !== 1) {
      return false;
    }
  }
  return true;
}

function isAllowedCellParagraph(
  element: JsonMlElement,
  parts?: Record<string, AlidocsPackagePart>,
): boolean {
  if (element[0] !== "p") {
    return false;
  }
  const attrs = getElementAttrs(element);
  if (isPlainObject(attrs.list) || attrs.list !== undefined) {
    return false;
  }
  if (attrs.quote === true || attrs.blockquote === true) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_CELL_P_ATTR_KEYS.has(key)) {
      return false;
    }
  }
  return detectOpaqueInElement(element, parts) === undefined;
}

function isUniformlyBoldCell(children: unknown[]): boolean {
  let sawBoldLeaf = false;

  const inspect = (nodes: unknown[]): boolean => {
    for (const node of nodes) {
      if (typeof node === "string") {
        if (node.trim().length > 0) {
          return false;
        }
        continue;
      }
      if (!isJsonMlElement(node)) {
        continue;
      }
      const tag = node[0];
      const attrs = getElementAttrs(node);
      const subChildren = getElementChildren(node);

      if (
        (tag === "span" && attrs["data-type"] === "leaf") ||
        tag === "text"
      ) {
        const text = extractPlainText(subChildren);
        if (text.trim().length === 0) {
          continue;
        }
        if (attrs.bold !== true) {
          return false;
        }
        sawBoldLeaf = true;
        continue;
      }
      if (tag === "inlineCode" || tag === "br" || tag === "tag") {
        continue;
      }
      if (!inspect(subChildren)) {
        return false;
      }
    }
    return true;
  };

  return inspect(children) && sawBoldLeaf;
}

function formatGfmTableCell(rawMarkdown: string): string {
  return rawMarkdown
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n/g, "<br>")
    .replace(/\|/g, "\\|")
    .trim();
}

function tryNormalizeSimpleTable(
  attrs: Record<string, unknown>,
  children: unknown[],
  parts?: Record<string, AlidocsPackagePart>,
): { type: "table"; markdown: string; text: string } | undefined {
  if (children.length === 0) {
    return undefined;
  }

  const parsedRows: JsonMlElement[][] = [];
  let expectedColCount: number | undefined;

  for (const rowNode of children) {
    if (!isJsonMlElement(rowNode) || rowNode[0] !== "tr") {
      return undefined;
    }
    if (!isAllowedTrAttrs(getElementAttrs(rowNode))) {
      return undefined;
    }

    const rowChildren = getElementChildren(rowNode);
    if (rowChildren.length === 0) {
      return undefined;
    }

    const cellParagraphs: JsonMlElement[] = [];
    for (const cellNode of rowChildren) {
      if (!isJsonMlElement(cellNode) || cellNode[0] !== "tc") {
        return undefined;
      }
      if (!isAllowedTcAttrs(getElementAttrs(cellNode))) {
        return undefined;
      }
      const cellChildren = getElementChildren(cellNode);
      if (cellChildren.length !== 1) {
        return undefined;
      }
      const onlyChild = cellChildren[0];
      if (!isJsonMlElement(onlyChild) || !isAllowedCellParagraph(onlyChild, parts)) {
        return undefined;
      }
      cellParagraphs.push(onlyChild);
    }

    if (expectedColCount === undefined) {
      expectedColCount = cellParagraphs.length;
    } else if (cellParagraphs.length !== expectedColCount) {
      return undefined;
    }

    parsedRows.push(cellParagraphs);
  }

  if (expectedColCount === undefined || expectedColCount === 0) {
    return undefined;
  }
  if (!isAllowedTableAttrs(attrs, expectedColCount)) {
    return undefined;
  }

  const renderedRows: string[][] = [];
  const plainTextRows: string[][] = [];

  for (let rowIdx = 0; rowIdx < parsedRows.length; rowIdx += 1) {
    const row = parsedRows[rowIdx]!;
    const mdCells: string[] = [];
    const textCells: string[] = [];

    for (const cellParagraph of row) {
      const pChildren = getElementChildren(cellParagraph);
      const stripBold = rowIdx === 0 && isUniformlyBoldCell(pChildren);
      const rawCellMd = renderInlines(pChildren, {
        ...(stripBold ? { stripBold: true } : {}),
        ...(parts ? { parts } : {}),
      });
      mdCells.push(formatGfmTableCell(rawCellMd));
      textCells.push(extractPlainText(pChildren, parts));
    }

    renderedRows.push(mdCells);
    plainTextRows.push(textCells);
  }

  const headerLine = `| ${renderedRows[0]!.join(" | ")} |`;
  const separatorLine = `| ${Array.from({ length: expectedColCount }, () => "---").join(" | ")} |`;
  const bodyLines = renderedRows
    .slice(1)
    .map((row) => `| ${row.join(" | ")} |`);

  return {
    type: "table",
    markdown: [headerLine, separatorLine, ...bodyLines].join("\n"),
    text: plainTextRows.map((row) => row.join(" | ")).join("\n"),
  };
}

function tryNormalizeTextDiagramCard(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
):
  | { opaque: false; type: "text_diagram"; markdown: string; text: string }
  | { opaque: true; type: string; reason: string }
  | undefined {
  if (
    attrs.cardType !== "hetu" ||
    !isPlainObject(attrs.metadata) ||
    attrs.metadata.type !== TEXT_DIAGRAM_PLUGIN_TYPE
  ) {
    return undefined;
  }

  if (hasCommentAnchorAttr(attrs)) {
    return { opaque: true, type: "comment", reason: "comment_anchor" };
  }
  if (hasFootnoteRefAttr(attrs)) {
    return { opaque: true, type: "footnote", reason: "footnote_ref" };
  }

  const partId =
    typeof attrs.metadata.id === "string" ? attrs.metadata.id.trim() : "";
  const part = partId ? parts?.[partId] : undefined;
  const partData = part && isPlainObject(part.data) ? part.data : undefined;
  const code =
    partData && typeof partData.code === "string" ? partData.code : "";

  if (code.trim().length === 0) {
    return {
      opaque: true,
      type: "card",
      reason: "missing_text_diagram_part",
    };
  }

  const rawLang =
    partData && typeof partData.type === "string" ? partData.type.trim() : "";
  const lang = rawLang.length > 0 ? rawLang : "mermaid";

  return {
    opaque: false,
    type: "text_diagram",
    markdown: wrapFencedCodeBlock(code, lang),
    text: code,
  };
}

interface BlockNormalizeContext {
  parts?: Record<string, AlidocsPackagePart>;
  orderedListCounters: Map<string, number>;
}

function tryNormalizeCalloutContainer(
  attrs: Record<string, unknown>,
  children: unknown[],
  parts: Record<string, AlidocsPackagePart> | undefined,
):
  | { opaque: false; type: "callout"; markdown: string; text: string }
  | { opaque: true; type: "callout"; reason: string }
  | undefined {
  if (attrs.subType !== "colorBlocks") {
    return undefined;
  }

  if (hasCommentAnchorAttr(attrs)) {
    return { opaque: true, type: "callout", reason: "callout_comment_anchor" };
  }
  if (hasFootnoteRefAttr(attrs)) {
    return { opaque: true, type: "callout", reason: "callout_footnote_ref" };
  }

  const childElements: JsonMlElement[] = [];
  for (const child of children) {
    if (isJsonMlElement(child)) {
      childElements.push(child);
      continue;
    }
    if (typeof child === "string" && child.trim().length > 0) {
      return {
        opaque: true,
        type: "callout",
        reason: "callout_unexpected_child",
      };
    }
  }

  if (childElements.length === 0) {
    return { opaque: true, type: "callout", reason: "callout_empty" };
  }

  const childContext: BlockNormalizeContext = {
    parts,
    orderedListCounters: new Map<string, number>(),
  };
  const innerBlocks: NormalizedBlock[] = [];
  for (let i = 0; i < childElements.length; i += 1) {
    const innerBlock = normalizeSingleBlock(childElements[i]!, i, childContext);
    if (
      innerBlock.opaque ||
      !ALLOWED_CALLOUT_CHILD_TYPES.has(innerBlock.type)
    ) {
      return {
        opaque: true,
        type: "callout",
        reason: `callout_contains_opaque:${innerBlock.type}`,
      };
    }
    innerBlocks.push(innerBlock);
  }

  const alertType = resolveCalloutAlertType(attrs);
  const innerMarkdown = renderAdocMarkdown(innerBlocks);
  const markdown = `> [!${alertType}]\n${prefixBlockquote(innerMarkdown)}`;
  const text = innerBlocks
    .map((block) => block.text)
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    opaque: false,
    type: "callout",
    markdown,
    text,
  };
}

function normalizeSingleBlock(
  child: JsonMlElement,
  index: number,
  context: BlockNormalizeContext,
): NormalizedBlock {
  const tag = child[0];
  const attrs = getElementAttrs(child);
  const children = getElementChildren(child);
  const rawUuid =
    typeof attrs.uuid === "string" && attrs.uuid.trim().length > 0
      ? attrs.uuid.trim()
      : `block-${index}`;

  const headingMatch = /^h([1-6])$/.exec(tag);
  if (headingMatch?.[1]) {
    const opaqueHit = detectOpaqueInElement(child, context.parts);
    if (opaqueHit) {
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: opaqueHit.type,
        opaque: true,
        opaqueReason: opaqueHit.reason,
        markdown: formatOpaquePlaceholder(rawUuid, opaqueHit.type),
        text: extractPlainText(children, context.parts),
        raw: child,
      };
    }

    const level = Number(headingMatch[1]);
    const inlineMd = renderInlines(
      children,
      context.parts ? { parts: context.parts } : undefined,
    );
    const isQuote = attrs.quote === true || attrs.blockquote === true;
    const headingMd = `${"#".repeat(level)} ${inlineMd}`;
    return {
      index,
      blockId: rawUuid,
      uuid: rawUuid,
      tag,
      type: "heading",
      opaque: false,
      markdown: isQuote ? prefixBlockquote(headingMd) : headingMd,
      text: extractPlainText(children, context.parts),
      raw: child,
    };
  }

  if (tag === "p") {
    const opaqueHit = detectOpaqueInElement(child, context.parts);
    if (opaqueHit) {
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: opaqueHit.type,
        opaque: true,
        opaqueReason: opaqueHit.reason,
        markdown: formatOpaquePlaceholder(rawUuid, opaqueHit.type),
        text: extractPlainText(children, context.parts),
        raw: child,
      };
    }

    const inlineMd = renderInlines(
      children,
      context.parts ? { parts: context.parts } : undefined,
    );
    const plainText = extractPlainText(children, context.parts);

    if (isPlainObject(attrs.list)) {
      const list = attrs.list;
      const level =
        typeof list.level === "number" && list.level >= 0
          ? Math.floor(list.level)
          : 0;
      const indent = "  ".repeat(level);

      if (list.isTaskList === true) {
        const checkbox = list.isChecked === true ? "[x]" : "[ ]";
        return {
          index,
          blockId: rawUuid,
          uuid: rawUuid,
          tag,
          type: "task_list_item",
          opaque: false,
          markdown: `${indent}- ${checkbox} ${inlineMd}`,
          text: plainText,
          raw: child,
        };
      }

      if (list.isOrdered === true) {
        const listId =
          typeof list.listId === "string" && list.listId.length > 0
            ? list.listId
            : "default";
        const counterKey = `${listId}:${level}`;
        let nextNumber: number;
        if (typeof list.start === "number" && list.start >= 1) {
          nextNumber = Math.floor(list.start);
        } else {
          nextNumber = (context.orderedListCounters.get(counterKey) ?? 0) + 1;
        }
        context.orderedListCounters.set(counterKey, nextNumber);

        return {
          index,
          blockId: rawUuid,
          uuid: rawUuid,
          tag,
          type: "ordered_list_item",
          opaque: false,
          markdown: `${indent}${nextNumber}. ${inlineMd}`,
          text: plainText,
          raw: child,
        };
      }

      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: "bullet_list_item",
        opaque: false,
        markdown: `${indent}- ${inlineMd}`,
        text: plainText,
        raw: child,
      };
    }

    if (attrs.quote === true || attrs.blockquote === true) {
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: "blockquote",
        opaque: false,
        markdown: prefixBlockquote(inlineMd),
        text: plainText,
        raw: child,
      };
    }

    const standaloneFormula = extractStandaloneFormula(children, context.parts);
    return {
      index,
      blockId: rawUuid,
      uuid: rawUuid,
      tag,
      type: "paragraph",
      opaque: false,
      markdown:
        standaloneFormula !== undefined
          ? formatStandaloneFormula(standaloneFormula)
          : inlineMd,
      text: standaloneFormula !== undefined ? standaloneFormula : plainText,
      raw: child,
    };
  }

  if (tag === "code") {
    if (hasCommentAnchorAttr(attrs)) {
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: "comment",
        opaque: true,
        opaqueReason: "comment_anchor",
        markdown: formatOpaquePlaceholder(rawUuid, "comment"),
        text:
          typeof attrs.code === "string"
            ? attrs.code
            : extractPlainText(children),
        raw: child,
      };
    }
    const codeText =
      typeof attrs.code === "string"
        ? attrs.code
        : extractPlainText(children);
    const syntax = typeof attrs.syntax === "string" ? attrs.syntax.trim() : "";
    return {
      index,
      blockId: rawUuid,
      uuid: rawUuid,
      tag,
      type: "code",
      opaque: false,
      markdown: wrapFencedCodeBlock(codeText, syntax),
      text: codeText,
      raw: child,
    };
  }

  if (tag === "hr") {
    return {
      index,
      blockId: rawUuid,
      uuid: rawUuid,
      tag,
      type: "hr",
      opaque: false,
      markdown: "---",
      text: "",
      raw: child,
    };
  }

  if (tag === "table") {
    const simpleTable = tryNormalizeSimpleTable(attrs, children, context.parts);
    if (simpleTable) {
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: simpleTable.type,
        opaque: false,
        markdown: simpleTable.markdown,
        text: simpleTable.text,
        raw: child,
      };
    }
  }

  if (tag === "card") {
    const diagramResult = tryNormalizeTextDiagramCard(attrs, context.parts);
    if (diagramResult) {
      if (diagramResult.opaque) {
        return {
          index,
          blockId: rawUuid,
          uuid: rawUuid,
          tag,
          type: diagramResult.type,
          opaque: true,
          opaqueReason: diagramResult.reason,
          markdown: formatOpaquePlaceholder(rawUuid, diagramResult.type),
          text: extractPlainText(children),
          raw: child,
        };
      }
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: diagramResult.type,
        opaque: false,
        markdown: diagramResult.markdown,
        text: diagramResult.text,
        raw: child,
      };
    }
  }

  if (tag === "container") {
    const calloutResult = tryNormalizeCalloutContainer(
      attrs,
      children,
      context.parts,
    );
    if (calloutResult) {
      if (calloutResult.opaque) {
        return {
          index,
          blockId: rawUuid,
          uuid: rawUuid,
          tag,
          type: calloutResult.type,
          opaque: true,
          opaqueReason: calloutResult.reason,
          markdown: formatOpaquePlaceholder(rawUuid, calloutResult.type),
          text: extractPlainText(children),
          raw: child,
        };
      }
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: calloutResult.type,
        opaque: false,
        markdown: calloutResult.markdown,
        text: calloutResult.text,
        raw: child,
      };
    }
  }

  const opaqueClass = resolveOpaqueBlockClassification(tag, attrs);
  const placeholder = formatOpaquePlaceholder(rawUuid, opaqueClass.type);
  return {
    index,
    blockId: rawUuid,
    uuid: rawUuid,
    tag,
    type: opaqueClass.type,
    opaque: true,
    opaqueReason: opaqueClass.reason,
    markdown: placeholder,
    text: extractPlainText(children, context.parts),
    raw: child,
  };
}

export function normalizeAdocBody(
  body: JsonMlElement,
  options: NormalizeAdocOptions,
): NormalizedDocument {
  if (!isJsonMlElement(body) || body[0] !== "root") {
    throw new CliError(
      "PROTOCOL_ERROR",
      "文字文档 JSONML 根节点无效，预期为 [\"root\", ...]。",
    );
  }

  const rootAttrs = getElementAttrs(body);
  const rawChildren = getElementChildren(body);
  const blocks: NormalizedBlock[] = [];
  const context: BlockNormalizeContext = {
    parts: options.parts,
    orderedListCounters: new Map<string, number>(),
  };

  for (let idx = 0; idx < rawChildren.length; idx += 1) {
    const child = rawChildren[idx];
    if (!isJsonMlElement(child)) {
      continue;
    }
    blocks.push(normalizeSingleBlock(child, idx, context));
  }

  const opaqueBlockCount = blocks.filter((b) => b.opaque).length;

  return {
    contentType: "adoc",
    rawContentType: options.rawContentType ?? ADOC_RAW_CONTENT_TYPE,
    mainPartId: options.mainPartId,
    rootAttrs,
    body,
    ...(options.parts ? { parts: options.parts } : {}),
    blocks,
    opaqueBlockCount,
    hasOpaqueBlocks: opaqueBlockCount > 0,
    renderMarkdown(renderOpts?: RenderMarkdownOptions): string {
      return renderAdocMarkdown(blocks, renderOpts);
    },
  };
}
