import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement } from "../types.js";
import { wrapFencedCodeBlock, type AdocBuildContext } from "./jsonml.js";
import {
  resolveHetuPluginPart,
  TEXT_DIAGRAM_PLUGIN_TYPE,
} from "./plugin-parts.js";

/**
 * 文本绘图（```mermaid 及显式文本绘图语言 ↔ 钉钉原生 application/x-alidocs-plugin-text-diagram 卡片）
 * 双向转换模块。
 */

export const TEXT_DIAGRAM_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  mermaid: "mermaid",
  plantuml: "plantuml",
  puml: "plantuml",
  graphviz: "graphviz",
  dot: "graphviz",
  d2: "d2",
  nomnoml: "nomnoml",
  wavedrom: "wavedrom",
  vega: "vega",
  vegalite: "vegalite",
  "vega-lite": "vegalite",
};

export function resolveTextDiagramLanguage(rawSyntax: string): string | undefined {
  const normalized = rawSyntax.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  return TEXT_DIAGRAM_LANGUAGE_ALIASES[normalized];
}

export type TextDiagramNormalizationResult =
  | { opaque: false; type: "text_diagram"; markdown: string; text: string }
  | { opaque: true; type: string; reason: string };

export function tryNormalizeTextDiagramCard(
  attrs: Record<string, unknown>,
  parts: Record<string, AlidocsPackagePart> | undefined,
): TextDiagramNormalizationResult | undefined {
  if (
    attrs.cardType !== "hetu" ||
    !isPlainObject(attrs.metadata) ||
    attrs.metadata.type !== TEXT_DIAGRAM_PLUGIN_TYPE
  ) {
    return undefined;
  }

  const resolved = resolveHetuPluginPart({
    attrs,
    parts,
    expectedPluginType: TEXT_DIAGRAM_PLUGIN_TYPE,
    invalidOpaqueType: "card",
    invalidOpaqueReason: "invalid_text_diagram_part",
    missingOpaqueType: "card",
    missingOpaqueReason: "missing_text_diagram_part",
  });
  if (!resolved.ok) {
    return {
      opaque: true,
      type: resolved.opaque.type,
      reason: resolved.opaque.reason,
    };
  }

  const code = typeof resolved.data.code === "string" ? resolved.data.code : "";
  if (code.trim().length === 0) {
    return {
      opaque: true,
      type: "card",
      reason: "missing_text_diagram_part",
    };
  }

  const rawLang =
    typeof resolved.data.type === "string" ? resolved.data.type.trim() : "";
  const lang = rawLang.length > 0 ? rawLang : "mermaid";

  return {
    opaque: false,
    type: "text_diagram",
    markdown: wrapFencedCodeBlock(code, lang),
    text: code,
  };
}

export function createTextDiagramCardNode(
  diagramLang: string,
  code: string,
  buildContext: AdocBuildContext,
): JsonMlElement {
  const blockUuid = buildContext.generateUuid();
  const partUuid = buildContext.generateUuid();
  buildContext.pluginParts.push({
    partId: partUuid,
    partType: TEXT_DIAGRAM_PLUGIN_TYPE,
    data: {
      type: diagramLang,
      code,
    },
  });
  return [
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
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}
