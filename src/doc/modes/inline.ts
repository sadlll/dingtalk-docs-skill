import { isDeepStrictEqual } from "node:util";
import {
  applyTextSpanDelta,
  isTextSpan,
  readTextLeaves,
  type InlineTextMark,
} from "../../adapters/adoc/inline-text.js";
import {
  getElementAttrs,
  getElementChildren,
  hasCommentAnchorAttr,
  hasFootnoteRefAttr,
  isJsonMlElement,
} from "../../adapters/adoc/jsonml.js";
import { readVisibleTableGrid } from "../../adapters/adoc/table-grid.js";
import type { JsonMlElement } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type { DeltaOperationValue } from "../delta-folder.js";
import { toBlockPreview, type TableCellCoordinate, type UpdateModeHandler } from "../update-pipeline.js";
import { verifyTargetedBodyReadBack } from "./targeted-body.js";

function inlineText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!isJsonMlElement(node)) return "";
  if (node[0] === "br") return "\n";
  return getElementChildren(node).map(inlineText).join("");
}

function inlineError(message: string): never {
  throw new CliError("INVALID_ARGUMENT", message);
}

function assertNoAnchors(attrs: Record<string, unknown>): void {
  if (attrs.href || attrs.link) inlineError("改动范围触及链接。");
  if (hasCommentAnchorAttr(attrs)) inlineError("改动范围触及批注锚点。");
  if (hasFootnoteRefAttr(attrs) || (isPlainObject(attrs.refs) && Object.keys(attrs.refs).length)) {
    inlineError("改动范围触及脚注锚点。");
  }
}

function marksForReplacement(
  span: JsonMlElement,
  offset: number,
  length: number,
): InlineTextMark[] {
  const leaves = readTextLeaves(span);
  if (!leaves) inlineError("目标文本 span 的叶子结构不支持行内更新。");
  const end = offset + length;
  let position = 0;
  let style: Record<string, unknown> | undefined;
  let mixedStyle = false;
  for (const { attrs, text } of leaves) {
    const next = position + text.length;
    if (next > offset && position < end) {
      assertNoAnchors(attrs);
      const { "data-type": _type, ...leafStyle } = attrs;
      if (style && !isDeepStrictEqual(style, leafStyle)) mixedStyle = true;
      style = leafStyle;
    }
    position = next;
  }
  if (mixedStyle) inlineError("原文跨越不同样式。");
  if (!style) return [];

  const marks: InlineTextMark[] = [];
  for (const t of ["bold", "italic", "strike", "underline"]) {
    const expectedValue = t === "underline" ? { value: "single" } : true;
    if (isDeepStrictEqual(style[t], expectedValue)) marks.push({ t, d: {} });
  }
  if (marks.length !== Object.keys(style).length) inlineError("原文样式超出已验证的行内更新范围。");
  return marks;
}

function uniqueMatchOffset(beforeText: string, match: string): number {
  if (!match.length) inlineError("替换使用的 --match 必须为非空原文。");
  const start = beforeText.indexOf(match);
  if (start === -1) throw new CliError("TARGET_NOT_FOUND", "目标范围内未找到指定原文。");
  if (beforeText.indexOf(match, start + 1) !== -1) {
    throw new CliError("AMBIGUOUS_MATCH", "指定原文在目标范围内匹配多处。");
  }
  return start;
}

function locateReplacement(children: unknown[], beforeText: string, match: string) {
  const start = uniqueMatchOffset(beforeText, match);
  const end = start + match.length;
  let position = 0;
  let spanIndex = -1;
  let offset = 0;
  for (const [index, child] of children.entries()) {
    const next = position + inlineText(child).length;
    if (next > start && position < end) {
      if (isJsonMlElement(child)) {
        if (child[0] === "a") inlineError("改动范围触及链接。");
        assertNoAnchors(getElementAttrs(child));
      }
      if (isTextSpan(child) && start >= position && end <= next) {
        spanIndex = index;
        offset = start - position;
      }
    }
    position = next;
  }
  if (spanIndex === -1) inlineError("原文跨越多个文本 span 或触及不支持的行内对象。");
  return { spanIndex, offset };
}

export function planInlineParagraph(
  paragraph: JsonMlElement,
  path: number[],
  content: string,
  match?: string,
) {
  if (!content.length || /[\r\n]/.test(content)) inlineError("inline 模式需要非空的单行纯文本内容。");
  assertNoAnchors(getElementAttrs(paragraph));
  const children = getElementChildren(paragraph);
  const beforeText = inlineText(paragraph);
  const { spanIndex, offset } = match === undefined
    ? { spanIndex: children.length - 1, offset: inlineText(children.at(-1)).length }
    : locateReplacement(children, beforeText, match);
  const span = children[spanIndex];
  if (!isTextSpan(span)) inlineError("段尾需要支持行内更新的文本 span。");
  assertNoAnchors(getElementAttrs(span));
  const marks = match === undefined ? [] : marksForReplacement(span, offset, match.length);
  const textOperation = { p: [...path, spanIndex], o: offset, ms: marks, v: 1, rt: "body" };
  const values: DeltaOperationValue[] = [
    ...(match === undefined ? [] : [{ t: 7, txt: match, ...textOperation }]),
    { t: 2, txt: content, ...textOperation },
  ];

  const expectedParagraph = structuredClone(paragraph);
  const expectedSpan = getElementChildren(expectedParagraph)[spanIndex] as JsonMlElement;
  if (
    (match !== undefined && !applyTextSpanDelta(expectedSpan, 7, offset, match, marks)) ||
    !applyTextSpanDelta(expectedSpan, 2, offset, content, marks)
  ) inlineError("目标文本 span 的叶子结构不支持行内更新。");
  return { beforeText, afterText: inlineText(expectedParagraph), values, expectedRaw: expectedParagraph, targetType: "paragraph" };
}

function planInlineTableCell(
  table: JsonMlElement,
  blockIndex: number,
  coordinate: TableCellCoordinate,
  content: string,
  match: string | undefined,
) {
  if (table[0] !== "table" || getElementAttrs(table).sr === true) {
    inlineError("单元格坐标需要表格块 ID，分栏布局不支持单元格内替换。");
  }
  if (!match) inlineError("表格单元格替换需要非空 --match 原文。");
  const grid = readVisibleTableGrid(table);
  if (!grid) inlineError("表格的行列结构不支持单元格定位。");
  const { row, column } = coordinate;
  const rowIndex = row - 1;
  const columnIndex = column - 1;
  const gridRow = grid.rows[rowIndex];
  if (!Number.isSafeInteger(row) || !gridRow || !Number.isSafeInteger(column) || column < 1 || column > grid.columnCount) {
    throw new CliError(
      "INVALID_ARGUMENT", `单元格坐标 (${row}, ${column}) 超出表格的可见网格。`,
      { row, column, rowCount: grid.rows.length, columnCount: grid.columnCount },
    );
  }
  const target = gridRow.cells.find(({ startColumn, endColumn }) => startColumn <= columnIndex && columnIndex < endColumn);
  if (!target) inlineError("指定坐标没有可定位的表格单元格。");
  if (target.rowIndex !== rowIndex || target.startColumn !== columnIndex) {
    const anchor = { row: target.rowIndex + 1, column: target.startColumn + 1 };
    throw new CliError(
      "INVALID_ARGUMENT", `坐标 (${row}, ${column}) 被合并单元格覆盖，请使用左上角 (${anchor.row}, ${anchor.column})。`,
      { row, column, anchor },
    );
  }
  const { node: cell, cellIndex } = target;
  for (const ancestor of [table, gridRow.node, cell]) assertNoAnchors(getElementAttrs(ancestor));

  const blocks = getElementChildren(cell);
  const texts = blocks.map(inlineText);
  const beforeText = texts.join("\n");
  const start = uniqueMatchOffset(beforeText, match);
  let offset = 0;
  const paragraphIndex = texts.findIndex((text) => {
    const matched = start >= offset && start + match.length <= offset + text.length;
    offset += text.length + 1;
    return matched;
  });
  if (paragraphIndex === -1) inlineError("原文跨越单元格内多个文档块。");
  const paragraph = blocks[paragraphIndex];
  if (!isJsonMlElement(paragraph) || paragraph[0] !== "p") inlineError("原文位于不支持行内更新的单元格内容中。");

  const { values, expectedRaw: expectedParagraph, afterText } = planInlineParagraph(
    paragraph, [blockIndex, rowIndex, cellIndex, paragraphIndex], content, match,
  );
  const expectedRaw = structuredClone(table);
  const expectedRow = getElementChildren(expectedRaw)[rowIndex] as JsonMlElement;
  const expectedCell = getElementChildren(expectedRow)[cellIndex] as JsonMlElement;
  expectedCell[expectedCell.length - blocks.length + paragraphIndex] = expectedParagraph;
  texts[paragraphIndex] = afterText;
  const { uuid } = getElementAttrs(cell);
  return {
    values,
    expectedRaw,
    targetType: "tableCell",
    row,
    column,
    cellId: typeof uuid === "string" ? uuid : undefined,
    beforeText,
    afterText: texts.join("\n"),
  };
}

export const inlineUpdateModeHandler: UpdateModeHandler = {
  mode: "inline",
  plan({ current, blockId, markdownContent, match, cell }) {
    if (!blockId) throw new CliError("INVALID_ARGUMENT", "inline 模式需要一个 --block-id。");
    const { document } = current;
    const [block, duplicate] = document.blocks.filter(({ raw }) => {
      const { uuid } = getElementAttrs(raw);
      return typeof uuid === "string" && uuid.trim() === blockId;
    });
    if (!block) throw new CliError("TARGET_NOT_FOUND", `未找到文档块 ${blockId}。`, { blockId });
    if (duplicate) throw new CliError("AMBIGUOUS_MATCH", `文档块 ID ${blockId} 命中多个目标。`, { blockId });
    if (!cell && block.raw[0] !== "p") {
      inlineError(block.raw[0] === "table"
        ? "表格单元格替换需要 --row 与 --column。"
        : "inline 模式仅支持既有段落或表格单元格。");
    }
    const { values, ...change } = cell
      ? planInlineTableCell(block.raw, block.index, cell, markdownContent, match)
      : planInlineParagraph(block.raw, [block.index], markdownContent, match);
    return {
      mode: "inline",
      operations: values.map((value) => ({
        targetId: document.mainPartId,
        targetType: document.rawContentType,
        value,
        version: 1,
      })),
      targetBlocks: [toBlockPreview(block)],
      addedBlocks: [],
      riskSummary: {
        level: "low",
        affectsOpaqueBlocks: false,
        affectedOpaqueBlocks: [],
        summary: cell ? "保留既有表格，定点替换单元格内的纯文本。" : "保留既有段落，定点更新纯文本。",
      },
      extraData: {
        inlineChange: { blockId, ...change },
      },
      verifyReadBack(readBack) {
        const { reasons, extraCheckedBlockIds, extraMatchedBlockCount } = verifyTargetedBodyReadBack({
          before: document,
          after: readBack.document,
          targets: [block],
          insertion: { startIndex: block.index, nodes: [change.expectedRaw] },
          preserveParts: "all",
        });
        const targetMatches = isDeepStrictEqual(
          getElementChildren(readBack.document.body)[block.index], change.expectedRaw,
        );
        return {
          ok: reasons.length === 0,
          checkedBlockIds: [blockId, ...(extraCheckedBlockIds ?? [])],
          matchedBlockCount: Number(targetMatches) + (extraMatchedBlockCount ?? 0),
          reasons,
        };
      },
    };
  },
};
