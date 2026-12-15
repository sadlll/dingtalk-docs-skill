import { isDeepStrictEqual } from "node:util";
import type { JsonMlElement } from "../types.js";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "./jsonml.js";

export interface InlineTextMark {
  t: string;
  d: Record<string, unknown>;
}

interface TextLeaf {
  attrs: Record<string, unknown>;
  text: string;
}

export function isTextSpan(node: unknown): node is JsonMlElement {
  return isJsonMlElement(node) && node[0] === "span" && getElementAttrs(node)["data-type"] === "text";
}

export function readTextLeaves(span: JsonMlElement): TextLeaf[] | undefined {
  const leaves: TextLeaf[] = [];
  for (const child of getElementChildren(span)) {
    if (!isJsonMlElement(child) || child[0] !== "span") return undefined;
    const attrs = getElementAttrs(child);
    const [text, ...rest] = getElementChildren(child);
    if (attrs["data-type"] !== "leaf" || typeof text !== "string" || rest.length > 0) return undefined;
    leaves.push({ attrs, text });
  }
  return leaves;
}

function leafMarkValue(type: string, data: Record<string, unknown>): unknown {
  if (type === "color" && typeof data.value === "string") {
    return data.value;
  }
  if (Object.keys(data).length) return structuredClone(data);
  return type === "underline" ? { value: "single" } : true;
}

function coalesceAdjacentLeaves(leaves: readonly TextLeaf[]): TextLeaf[] {
  const merged: TextLeaf[] = [];
  for (const leaf of leaves) {
    const prev = merged.at(-1);
    if (
      prev &&
      prev.text.length > 0 &&
      leaf.text.length > 0 &&
      isDeepStrictEqual(prev.attrs, leaf.attrs)
    ) {
      prev.text += leaf.text;
    } else {
      merged.push({ attrs: structuredClone(leaf.attrs), text: leaf.text });
    }
  }
  return merged;
}

/**
 * 折叠钉钉 `span[data-type="text"]` 上的标记增删操作（`t: 0` 添加/覆盖标记，`t: 5` 精确移除标记）：
 * - `color` 标记按 #50 实测压缩形态写入叶子属性纯字符串（`leaf.color = "#RRGGBB"` 或 `""`）
 * - `t: 5` 移除 `color` 时严格要求 `m.d.value` 为字符串且与当前叶子 `color` 完全一致（空 `m.d: {}` 与失配值保持原样）
 * - 子区间命中时自动拆分叶子，操作完成后合并属性完全一致的相邻非空叶子
 */
export function applyTextSpanMarkDelta(
  span: JsonMlElement,
  type: 0 | 5,
  offset: number,
  length: number,
  mark: InlineTextMark,
): boolean {
  const leaves = readTextLeaves(span);
  if (
    !leaves ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length <= 0
  ) {
    return false;
  }

  const originalLen = leaves.reduce((sum, leaf) => sum + leaf.text.length, 0);
  const end = offset + length;
  if (end > originalLen) {
    return false;
  }

  const nextLeaves: TextLeaf[] = [];
  let start = 0;

  for (const leaf of leaves) {
    const next = start + leaf.text.length;
    if (leaf.text.length === 0 || next <= offset || start >= end) {
      nextLeaves.push({ attrs: structuredClone(leaf.attrs), text: leaf.text });
      start = next;
      continue;
    }

    const overlapStart = Math.max(start, offset);
    const overlapEnd = Math.min(next, end);
    if (overlapStart > start) {
      nextLeaves.push({
        attrs: structuredClone(leaf.attrs),
        text: leaf.text.slice(0, overlapStart - start),
      });
    }

    const middleAttrs = structuredClone(leaf.attrs);
    if (type === 0) {
      if (mark.t === "color") {
        if (typeof mark.d.value === "string") {
          middleAttrs.color = mark.d.value;
        }
      } else {
        middleAttrs[mark.t] = leafMarkValue(mark.t, mark.d);
      }
    } else if (mark.t === "color") {
      if (typeof mark.d.value === "string" && middleAttrs.color === mark.d.value) {
        delete middleAttrs.color;
      }
    } else if (
      Object.hasOwn(middleAttrs, mark.t) &&
      isDeepStrictEqual(middleAttrs[mark.t], leafMarkValue(mark.t, mark.d))
    ) {
      delete middleAttrs[mark.t];
    }

    nextLeaves.push({
      attrs: middleAttrs,
      text: leaf.text.slice(overlapStart - start, overlapEnd - start),
    });

    if (next > overlapEnd) {
      nextLeaves.push({
        attrs: structuredClone(leaf.attrs),
        text: leaf.text.slice(overlapEnd - start),
      });
    }

    start = next;
  }

  const compacted = coalesceAdjacentLeaves(nextLeaves);
  span.length = 2;
  for (const leaf of compacted) {
    span.push(["span", leaf.attrs, leaf.text]);
  }
  return true;
}

export function applyTextSpanDelta(
  span: JsonMlElement,
  type: 2 | 7,
  offset: number,
  text: string,
  marks: readonly InlineTextMark[],
): boolean {
  const leaves = readTextLeaves(span);
  if (!leaves || !Number.isSafeInteger(offset) || offset < 0 || !text.length) return false;

  const original = leaves.map((leaf) => leaf.text).join("");
  const end = type === 7 ? offset + text.length : offset;
  if (offset > original.length || (type === 7 && original.slice(offset, end) !== text)) return false;

  const before: TextLeaf[] = [];
  const after: TextLeaf[] = [];
  let start = 0;
  for (const leaf of leaves) {
    const next = start + leaf.text.length;
    if (next <= offset) {
      before.push(leaf);
    } else if (start >= end) {
      after.push(leaf);
    } else {
      if (start < offset) before.push({ ...leaf, text: leaf.text.slice(0, offset - start) });
      if (next > end) after.push({ ...leaf, text: leaf.text.slice(end - start) });
    }
    start = next;
  }

  if (type === 2) {
    const attrs = Object.fromEntries([
      ...marks.map(({ t, d }) => [t, leafMarkValue(t, d)]),
      ["data-type", "leaf"],
    ]);
    if (original.length === 0 && before.length === 1 && isDeepStrictEqual(before[0]?.attrs, { "data-type": "leaf" })) {
      before.pop();
    }
    let inserted = text;
    if (isDeepStrictEqual(before.at(-1)?.attrs, attrs)) inserted = (before.pop()?.text ?? "") + inserted;
    if (isDeepStrictEqual(after[0]?.attrs, attrs)) inserted += after.shift()?.text ?? "";
    before.push({ attrs, text: inserted });
  }

  span.length = 2;
  for (const leaf of [...before, ...after]) {
    span.push(["span", leaf.attrs, leaf.text]);
  }
  return true;
}
