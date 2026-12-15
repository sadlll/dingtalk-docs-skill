import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  NormalizedBlock,
  NormalizedDocument,
  RenderMarkdownOptions,
} from "../types.js";
import { tryNormalizeCalloutContainer } from "./callout.js";
import {
  extractStandaloneFormula,
  formatStandaloneFormula,
  tryResolveFormulaTag,
} from "./formula.js";
import {
  ADOC_RAW_CONTENT_TYPE,
  formatOpaquePlaceholder,
  getElementAttrs,
  getElementChildren,
  hasCommentAnchorAttr,
  hasFootnoteRefAttr,
  isJsonMlElement,
  prefixBlockquote,
  wrapFencedCodeBlock,
  type OpaqueDetection,
} from "./jsonml.js";
import { readFlowchartCard } from "./flowchart.js";
import { readMindmapCard } from "./mindmap.js";
import { readRoadmapCard } from "./roadmap.js";
import { describeOpaqueBlock } from "./opaque-summary.js";
import {
  FORMULA_PLUGIN_TYPE,
  TEXT_DIAGRAM_PLUGIN_TYPE,
  WHITEBOARD_PLUGIN_TYPE,
} from "./plugin-parts.js";
import { tryNormalizeSimpleTable } from "./table.js";
import { readTableMetadata } from "./table-metadata.js";
import { tryNormalizeTextDiagramCard } from "./text-diagram.js";

/**
 * 文字文档（adoc / application/x-alidocs-word）JSONML 规范化与 Markdown 渲染核心模块：
 * 将 JSONML body 树与同文档包插件 parts 规范化为文档块（Block）列表并渲染 Markdown，
 * 同时对无法无损转纯 Markdown 的复杂富文本块标记为保留块（Opaque Block）。
 */

export {
  ADOC_RAW_CONTENT_TYPE,
  FORMULA_PLUGIN_TYPE,
  TEXT_DIAGRAM_PLUGIN_TYPE,
  WHITEBOARD_PLUGIN_TYPE,
  formatOpaquePlaceholder,
  getElementAttrs,
  getElementChildren,
  isJsonMlElement,
};

export interface NormalizeAdocOptions {
  mainPartId: string;
  rawContentType?: string;
  parts?: Record<string, AlidocsPackagePart>;
  redactText?: (text: string) => string;
}

const LIST_BLOCK_TYPES = new Set([
  "bullet_list_item",
  "ordered_list_item",
  "task_list_item",
]);

const KNOWN_SAFE_INLINE_TAGS = new Set(["span", "text", "inlineCode", "a", "br"]);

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

export function extractPlainText(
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
      .map((block) => {
        if (block.opaque) {
          return formatOpaquePlaceholder(block.blockId, block.type, block);
        }
        if (
          block.type === "paragraph" &&
          block.text === "" &&
          block.markdown === ""
        ) {
          return formatOpaquePlaceholder(block.blockId, block.type, { empty: true });
        }
        return `${formatOpaquePlaceholder(block.blockId, block.type)}\n${block.markdown}`;
      })
      .join("\n\n");
  }

  let output = "";
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const rendered = block.opaque
      ? formatOpaquePlaceholder(block.blockId, block.type, block)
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

interface BlockNormalizeContext {
  parts?: Record<string, AlidocsPackagePart>;
  redactText?: (text: string) => string;
  orderedListCounters: Map<string, number>;
}

function buildOpaqueBlock(
  index: number,
  blockId: string,
  detection: OpaqueDetection,
  text: string,
  raw: JsonMlElement,
  { parts, redactText }: BlockNormalizeContext,
): NormalizedBlock {
  const { type, reason } = detection;
  const attrs = raw[0] === "card" ? getElementAttrs(raw) : undefined;
  const mindmap = attrs ? readMindmapCard(attrs, parts) : undefined;
  const flowchart = attrs ? readFlowchartCard(attrs, parts) : undefined;
  const roadmap = attrs ? readRoadmapCard(attrs, parts) : undefined;
  const table =
    raw[0] === "table" && type === "table"
      ? readTableMetadata(raw, {
          parts,
          extractPlainText,
          redactText,
        })
      : undefined;
  const metadata = describeOpaqueBlock(
    { raw, type, text, opaqueReason: reason, mindmap, flowchart },
    parts,
    (children) => extractPlainText(children, parts),
    redactText,
  );
  return {
    index,
    blockId,
    uuid: blockId,
    tag: raw[0],
    type,
    opaque: true,
    opaqueReason: reason,
    ...metadata,
    ...(mindmap ? { mindmap } : {}),
    ...(flowchart ? { flowchart } : {}),
    ...(roadmap ? { roadmap } : {}),
    ...(table ? { table } : {}),
    markdown: formatOpaquePlaceholder(blockId, type, metadata),
    text,
    raw,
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
      return buildOpaqueBlock(
        index,
        rawUuid,
        opaqueHit,
        extractPlainText(children, context.parts),
        child,
        context,
      );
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
      return buildOpaqueBlock(
        index,
        rawUuid,
        opaqueHit,
        extractPlainText(children, context.parts),
        child,
        context,
      );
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
    const codeText =
      typeof attrs.code === "string"
        ? attrs.code
        : extractPlainText(children);
    if (hasCommentAnchorAttr(attrs)) {
      return buildOpaqueBlock(
        index,
        rawUuid,
        { type: "comment", reason: "comment_anchor" },
        codeText,
        child,
        context,
      );
    }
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
    const simpleTable = tryNormalizeSimpleTable(attrs, children, {
      parts: context.parts,
      detectOpaqueInElement,
      renderInlines,
      extractPlainText,
    });
    if (simpleTable) {
      const table = readTableMetadata(child, {
        parts: context.parts,
        extractPlainText,
        redactText: context.redactText,
      });
      return {
        index,
        blockId: rawUuid,
        uuid: rawUuid,
        tag,
        type: simpleTable.type,
        opaque: false,
        ...(table ? { table } : {}),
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
        return buildOpaqueBlock(
          index,
          rawUuid,
          diagramResult,
          extractPlainText(children),
          child,
          context,
        );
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
    const calloutResult = tryNormalizeCalloutContainer(attrs, children, {
      normalizeChildBlock: (element, childIdx, orderedListCounters) =>
        normalizeSingleBlock(element, childIdx, {
          parts: context.parts,
          orderedListCounters,
        }),
      renderBlocksMarkdown: (innerBlocks) => renderAdocMarkdown(innerBlocks),
    });
    if (calloutResult) {
      if (calloutResult.opaque) {
        return buildOpaqueBlock(
          index,
          rawUuid,
          calloutResult,
          extractPlainText(children),
          child,
          context,
        );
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
  return buildOpaqueBlock(
    index,
    rawUuid,
    opaqueClass,
    extractPlainText(children, context.parts),
    child,
    context,
  );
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
    redactText: options.redactText,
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
