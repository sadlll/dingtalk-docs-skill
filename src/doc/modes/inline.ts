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
import type { JsonMlElement } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import { isPlainObject } from "../../utils/guards.js";
import type { DeltaOperationValue } from "../delta-folder.js";
import { toBlockPreview, type UpdateModeHandler } from "../update-pipeline.js";
import { verifyTargetedBodyReadBack } from "./targeted-body.js";

function inlineText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!isJsonMlElement(node)) return "";
  if (node[0] === "br") return "\n";
  return getElementChildren(node).map(inlineText).join("");
}

function paragraphTextError(message: string): never {
  throw new CliError("INVALID_ARGUMENT", message);
}

function assertNoAnchors(attrs: Record<string, unknown>): void {
  if (attrs.href || attrs.link) paragraphTextError("改动范围触及链接。");
  if (hasCommentAnchorAttr(attrs)) paragraphTextError("改动范围触及批注锚点。");
  if (hasFootnoteRefAttr(attrs) || (isPlainObject(attrs.refs) && Object.keys(attrs.refs).length)) {
    paragraphTextError("改动范围触及脚注锚点。");
  }
}

function marksForReplacement(
  span: JsonMlElement,
  offset: number,
  length: number,
): InlineTextMark[] {
  const leaves = readTextLeaves(span);
  if (!leaves) paragraphTextError("目标文本 span 的叶子结构不支持行内更新。");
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
  if (mixedStyle) paragraphTextError("原文跨越不同样式。");
  if (!style) return [];

  const marks: InlineTextMark[] = [];
  for (const t of ["bold", "italic", "strike", "underline"]) {
    const expectedValue = t === "underline" ? { value: "single" } : true;
    if (isDeepStrictEqual(style[t], expectedValue)) marks.push({ t, d: {} });
  }
  if (marks.length !== Object.keys(style).length) paragraphTextError("原文样式超出已验证的行内更新范围。");
  return marks;
}

function locateReplacement(children: unknown[], beforeText: string, match: string) {
  if (!match.length) paragraphTextError("替换使用的 --match 必须为非空原文。");
  const start = beforeText.indexOf(match);
  if (start === -1) throw new CliError("TARGET_NOT_FOUND", "目标范围内未找到指定原文。");
  if (beforeText.indexOf(match, start + 1) !== -1) {
    throw new CliError("AMBIGUOUS_MATCH", "指定原文在目标范围内匹配多处。");
  }

  const end = start + match.length;
  let position = 0;
  let spanIndex = -1;
  let offset = 0;
  for (const [index, child] of children.entries()) {
    const next = position + inlineText(child).length;
    if (next > start && position < end) {
      if (isJsonMlElement(child)) {
        if (child[0] === "a") paragraphTextError("改动范围触及链接。");
        assertNoAnchors(getElementAttrs(child));
      }
      if (isTextSpan(child) && start >= position && end <= next) {
        spanIndex = index;
        offset = start - position;
      }
    }
    position = next;
  }
  if (spanIndex === -1) paragraphTextError("原文跨越多个文本 span 或触及不支持的行内对象。");
  return { spanIndex, offset };
}

export function planInlineParagraph(
  paragraph: JsonMlElement,
  path: number[],
  content: string,
  match?: string,
) {
  if (!content.length || /[\r\n]/.test(content)) paragraphTextError("inline 模式需要非空的单行纯文本内容。");
  assertNoAnchors(getElementAttrs(paragraph));
  const children = getElementChildren(paragraph);
  const beforeText = inlineText(paragraph);
  const { spanIndex, offset } = match === undefined
    ? { spanIndex: children.length - 1, offset: inlineText(children.at(-1)).length }
    : locateReplacement(children, beforeText, match);
  const span = children[spanIndex];
  if (!isTextSpan(span)) paragraphTextError("段尾需要支持行内更新的文本 span。");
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
  ) paragraphTextError("目标文本 span 的叶子结构不支持行内更新。");
  return { beforeText, afterText: inlineText(expectedParagraph), values, expectedParagraph };
}

export const inlineUpdateModeHandler: UpdateModeHandler = {
  mode: "inline",
  plan({ current, blockId, markdownContent, match }) {
    if (!blockId) throw new CliError("INVALID_ARGUMENT", "inline 模式需要一个 --block-id。");
    const { document } = current;
    const [block, duplicate] = document.blocks.filter(({ raw }) => {
      const { uuid } = getElementAttrs(raw);
      return typeof uuid === "string" && uuid.trim() === blockId;
    });
    if (!block) throw new CliError("TARGET_NOT_FOUND", `未找到文档块 ${blockId}。`, { blockId });
    if (duplicate) throw new CliError("AMBIGUOUS_MATCH", `文档块 ID ${blockId} 命中多个目标。`, { blockId });
    if (block.raw[0] !== "p") paragraphTextError("inline 模式仅支持用段落块 ID 指定目标段落。");

    const { beforeText, afterText, values, expectedParagraph } = planInlineParagraph(block.raw, [block.index], markdownContent, match);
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
        summary: "保留既有段落，定点更新纯文本。",
      },
      extraData: {
        inlineChange: { blockId, targetType: "paragraph", beforeText, afterText, expectedRaw: expectedParagraph },
      },
      verifyReadBack(readBack) {
        const { reasons, extraCheckedBlockIds, extraMatchedBlockCount } = verifyTargetedBodyReadBack({
          before: document,
          after: readBack.document,
          targets: [block],
          insertion: { startIndex: block.index, nodes: [expectedParagraph] },
          preserveUnreferencedParts: true,
        });
        const targetMatches = isDeepStrictEqual(
          getElementChildren(readBack.document.body)[block.index], expectedParagraph,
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
