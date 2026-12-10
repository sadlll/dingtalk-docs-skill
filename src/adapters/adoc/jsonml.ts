import { isPlainObject } from "../../utils/guards.js";
import type { JsonMlElement, PluginPartInit } from "../types.js";
import type { PendingLocalImage } from "./local-image.js";

/**
 * 文字文档（adoc）JSONML 基础工具、保留锚点检测与 Markdown → adoc 构建上下文：
 * 供 normalize、markdown-to-jsonml 与各类富文本块模块共享，避免循环依赖。
 */

export const ADOC_RAW_CONTENT_TYPE = "application/x-alidocs-word";

export interface OpaqueDetection {
  type: string;
  reason: string;
}

/**
 * Markdown → adoc 转换过程中的共享构建上下文（统一携带 UUID 生成器与插件 part 初始化列表）。
 */
export interface AdocBuildContext {
  generateUuid: () => string;
  pluginParts: PluginPartInit[];
  contentBaseDir?: string;
  pendingImages?: PendingLocalImage[];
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

export function hasCommentAnchorAttr(attrs: Record<string, unknown>): boolean {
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

export function hasFootnoteRefAttr(attrs: Record<string, unknown>): boolean {
  const { refs } = attrs;
  if (Array.isArray(refs)) return refs.length > 0;
  if (!isPlainObject(refs)) return false;
  if (Array.isArray(refs.value)) return refs.value.length > 0;
  return Object.keys(refs).length > 0;
}

export function wrapFencedCodeBlock(codeText: string, syntax: string): string {
  const matches = codeText.match(/`{3,}/g);
  const longest = matches
    ? matches.reduce((max, run) => Math.max(max, run.length), 0)
    : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  const lang = syntax && syntax !== "plaintext" ? syntax : "";
  return `${fence}${lang}\n${codeText}\n${fence}`;
}

export function prefixBlockquote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function escapeCommentValue(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/-{2,}/g, (run) => "&#45;".repeat(run.length));
}

function escapeCommentToken(text: string): string {
  return escapeCommentValue(text).replace(/\s/g, (space) => `&#${space.charCodeAt(0)};`);
}

export function formatOpaquePlaceholder(
  blockId: string,
  type: string,
  metadata: { opaqueSubtype?: string; opaqueSummary?: string; empty?: boolean } = {},
): string {
  const { opaqueSubtype, opaqueSummary, empty } = metadata;
  const subtype = opaqueSubtype
    ? ` subtype:${escapeCommentToken(opaqueSubtype)}`
    : "";
  const summary = opaqueSummary ? ` summary:"${escapeCommentValue(opaqueSummary)}"` : "";
  const emptyMarker = empty ? " empty:true" : "";
  return `<!-- block:${escapeCommentToken(blockId)} type:${escapeCommentToken(type)}${subtype}${summary}${emptyMarker} -->`;
}
