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
  if (Object.keys(data).length) return structuredClone(data);
  return type === "underline" ? { value: "single" } : true;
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
