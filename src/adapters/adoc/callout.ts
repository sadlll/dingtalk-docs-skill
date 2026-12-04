import { isPlainObject } from "../../utils/guards.js";
import type { JsonMlElement, NormalizedBlock } from "../types.js";
import {
  hasCommentAnchorAttr,
  hasFootnoteRefAttr,
  isJsonMlElement,
  prefixBlockquote,
  type AdocBuildContext,
} from "./jsonml.js";

/**
 * 简单高亮块（Markdown Alert ↔ 钉钉原生 container[subType="colorBlocks"]）
 * 语义类型、柔和底色映射及读写转换模块。
 */

export const ALLOWED_CALLOUT_CHILD_TYPES = new Set([
  "paragraph",
  "heading",
  "bullet_list_item",
  "ordered_list_item",
  "task_list_item",
  "blockquote",
  "code",
]);

export const CALLOUT_ALERT_TYPES = [
  "NOTE",
  "TIP",
  "IMPORTANT",
  "WARNING",
  "CAUTION",
] as const;

export type CalloutAlertType = (typeof CALLOUT_ALERT_TYPES)[number];

/**
 * 5 类标准 Markdown Alert 对应的钉钉柔和底色：
 * 其中 WARNING 直接沿用真实钉钉测试文档抓样实测底色 rgba(255, 173, 51, 0.1)。
 */
export const CALLOUT_ALERT_BGCOLORS: Record<CalloutAlertType, string> = {
  NOTE: "rgba(22, 119, 255, 0.08)",
  TIP: "rgba(0, 180, 42, 0.08)",
  IMPORTANT: "rgba(114, 46, 209, 0.08)",
  WARNING: "rgba(255, 173, 51, 0.1)",
  CAUTION: "rgba(245, 63, 63, 0.08)",
};

const CANONICAL_BGCOLOR_TO_ALERT = new Map<string, CalloutAlertType>(
  CALLOUT_ALERT_TYPES.map((type) => [
    normalizeCssColorKey(CALLOUT_ALERT_BGCOLORS[type]),
    type,
  ]),
);

function normalizeCssColorKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "");
}

function parseRgbColor(raw: string): [number, number, number] | undefined {
  const normalized = raw.trim().toLowerCase();

  const rgbaMatch =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/.exec(
      normalized,
    );
  if (rgbaMatch?.[1] && rgbaMatch[2] && rgbaMatch[3]) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    if (r <= 255 && g <= 255 && b <= 255) {
      return [r, g, b];
    }
    return undefined;
  }

  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(normalized);
  if (hexMatch?.[1]) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      return [r, g, b];
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return [r, g, b];
  }

  return undefined;
}

function rgbToHue(r: number, g: number, b: number): number | undefined {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  // 无明显色相的灰/白/黑底色统一兜底为 NOTE
  if (delta < 6) {
    return undefined;
  }
  let hue = 0;
  if (max === r) {
    hue = ((g - b) / delta) % 6;
  } else if (max === g) {
    hue = (b - r) / delta + 2;
  } else {
    hue = (r - g) / delta + 4;
  }
  const degrees = hue * 60;
  return degrees < 0 ? degrees + 360 : degrees;
}

export function extractCalloutBgcolor(attrs: Record<string, unknown>): string | undefined {
  const metadata = isPlainObject(attrs.metadata) ? attrs.metadata : undefined;
  const candidates = [
    metadata?.bgcolor,
    metadata?.backgroundColor,
    attrs.bgcolor,
    attrs.backgroundColor,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * 将钉钉高亮块底色映射为 5 类标准 Markdown Alert 类型，未知或无色相底色兜底为 NOTE。
 */
export function resolveCalloutAlertType(
  attrs: Record<string, unknown>,
): CalloutAlertType {
  const bgcolor = extractCalloutBgcolor(attrs);
  if (!bgcolor) {
    return "NOTE";
  }

  const canonical = CANONICAL_BGCOLOR_TO_ALERT.get(normalizeCssColorKey(bgcolor));
  if (canonical) {
    return canonical;
  }

  const rgb = parseRgbColor(bgcolor);
  if (!rgb) {
    return "NOTE";
  }

  const hue = rgbToHue(rgb[0], rgb[1], rgb[2]);
  if (hue === undefined) {
    return "NOTE";
  }

  if (hue >= 340 || hue < 18) {
    return "CAUTION";
  }
  if (hue < 70) {
    return "WARNING";
  }
  if (hue < 170) {
    return "TIP";
  }
  if (hue < 250) {
    return "NOTE";
  }
  return "IMPORTANT";
}

export function buildCalloutMetadata(
  alertType: CalloutAlertType,
): Record<string, unknown> {
  return {
    padding: { top: 11, right: 11, bottom: 11, left: 11 },
    borderRadius: 8,
    sticker: "气泡",
    bgcolor: CALLOUT_ALERT_BGCOLORS[alertType],
    showstk: false,
  };
}

export type CalloutNormalizationResult =
  | { opaque: false; type: "callout"; markdown: string; text: string }
  | { opaque: true; type: "callout"; reason: string };

export interface CalloutNormalizeHelpers {
  normalizeChildBlock: (
    element: JsonMlElement,
    index: number,
    orderedListCounters: Map<string, number>,
  ) => NormalizedBlock;
  renderBlocksMarkdown: (blocks: readonly NormalizedBlock[]) => string;
}

export function tryNormalizeCalloutContainer(
  attrs: Record<string, unknown>,
  children: unknown[],
  helpers: CalloutNormalizeHelpers,
): CalloutNormalizationResult | undefined {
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

  const orderedListCounters = new Map<string, number>();
  const innerBlocks: NormalizedBlock[] = [];
  for (let i = 0; i < childElements.length; i += 1) {
    const innerBlock = helpers.normalizeChildBlock(
      childElements[i]!,
      i,
      orderedListCounters,
    );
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
  const innerMarkdown = helpers.renderBlocksMarkdown(innerBlocks);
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

export function createCalloutContainerNode(
  alertType: CalloutAlertType,
  innerBlocks: readonly JsonMlElement[],
  buildContext: AdocBuildContext,
): JsonMlElement {
  const safeChildren: JsonMlElement[] =
    innerBlocks.length > 0
      ? [...innerBlocks]
      : [
          [
            "p",
            { uuid: buildContext.generateUuid() },
            [
              "span",
              { "data-type": "text" },
              ["span", { "data-type": "leaf" }, ""],
            ],
          ],
        ];
  return [
    "container",
    {
      subType: "colorBlocks",
      metadata: buildCalloutMetadata(alertType),
      uuid: buildContext.generateUuid(),
    },
    ...safeChildren,
  ];
}
