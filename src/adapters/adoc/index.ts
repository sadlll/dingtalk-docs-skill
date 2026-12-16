import {
  createDefaultUpdateModeRegistry,
  type UpdateModeRegistry,
} from "../../doc/modes/index.js";
import type { UpdateMode } from "../../doc/update-pipeline.js";
import type {
  AdapterParseInput,
  AdapterUpdatePlanInput,
  ContentAdapter,
  NormalizedDocument,
} from "../types.js";
import { preflightLocalImagesInMarkdown } from "./local-image.js";
import {
  ADOC_RAW_CONTENT_TYPE,
  normalizeAdocBody,
} from "./normalize.js";
import { parseTableMergeSpec } from "./table-merge.js";
import { parseTableStyleSpec } from "./table-style.js";

/**
 * 文字文档（adoc / application/x-alidocs-word）内容适配器：
 * 同时封装文字文档的读取规范化（parse）与写入更新规划（planUpdate），
 * 为未来扩展 axls / able / amind 等内容类型保留完整读写隔离边界。
 */

export {
  CALLOUT_ALERT_BGCOLORS,
  CALLOUT_ALERT_TYPES,
  buildCalloutMetadata,
  resolveCalloutAlertType,
  type CalloutAlertType,
} from "./callout.js";
export {
  ADOC_RAW_CONTENT_TYPE,
  FORMULA_PLUGIN_TYPE,
  TEXT_DIAGRAM_PLUGIN_TYPE,
  WHITEBOARD_PLUGIN_TYPE,
  formatOpaquePlaceholder,
  getElementAttrs,
  getElementChildren,
  isJsonMlElement,
  normalizeAdocBody,
  renderAdocMarkdown,
  type NormalizeAdocOptions,
} from "./normalize.js";
export {
  DEFAULT_MAX_LOCAL_PNG_BYTES,
  applyUploadedImageResult,
  inspectLocalPngFile,
  preflightLocalImagesInMarkdown,
  verifyUploadedImagesInReadBack,
  type InspectedLocalPng,
  type ParsedMarkdownImage,
  type PendingLocalImage,
} from "./local-image.js";
export {
  WHITEBOARD_FENCE_LANGUAGES,
  createWhiteboardCardNode,
  extractWhiteboardSummaryLabels,
  isWhiteboardFenceLanguage,
  parseAndValidateWhiteboardSpec,
  verifyWhiteboardPluginPart,
  type NormalizedWhiteboardSpec,
  type WhiteboardEdgeSpec,
  type WhiteboardGroupSpec,
  type WhiteboardLaneSpec,
  type WhiteboardLayout,
  type WhiteboardNodeKind,
  type WhiteboardNodeSpec,
  type WhiteboardPreviewSummary,
  type WhiteboardSpec,
  type WhiteboardStageSpec,
} from "./whiteboard.js";
export {
  detectProtectedOpaqueInCell,
  isCellEffectivelyEmpty,
  parseTableMergeSpec,
  planTableMergeUpdates,
  type ParsedTableMergeMergeRule,
  type ParsedTableMergeRule,
  type ParsedTableMergeSpec,
  type ParsedTableMergeSplitRule,
  type PlanTableMergeResult,
  type TableMergeAction,
  type TableMergeCellTarget,
  type TableMergeChangeSummary,
  type TableMergeConflictCell,
  type TableMergeContentPolicy,
  type TableMergeDroppedCellPreview,
  type TableMergeMergeRuleChangePreview,
  type TableMergeNonEmptyCell,
  type TableMergeRange,
  type TableMergeRuleChangePreview,
  type TableMergeSplitRuleChangePreview,
} from "./table-merge.js";
export {
  TABLE_STYLE_SEMANTIC_COLORS,
  parseTableStyleSpec,
  planTableStyleUpdates,
  resolveTableStyleColorValue,
  type ParsedTableStyleRule,
  type ParsedTableStyleSpec,
  type PlanTableStyleResult,
  type TableStyleCellChangePreview,
  type TableStyleChangeSummary,
  type TableStyleColorAction,
  type TableStyleColorDimension,
  type TableStyleConflictCell,
  type TableStyleRuleTarget,
  type TableStyleSemanticColor,
} from "./table-style.js";
export {
  markdownToAdoc,
  markdownToAdocBlocks,
  parseMarkdownInlines,
  type MarkdownToAdocOptions,
  type MarkdownToAdocResult,
  type ParseMarkdownInlinesOptions,
} from "./markdown-to-jsonml.js";

let cachedDefaultUpdateModeRegistry: UpdateModeRegistry | undefined;

function getDefaultAdocUpdateModeRegistry(): UpdateModeRegistry {
  cachedDefaultUpdateModeRegistry ??= createDefaultUpdateModeRegistry();
  return cachedDefaultUpdateModeRegistry;
}

export const adocContentAdapter: ContentAdapter = {
  id: "adoc",
  displayName: "文字文档（adoc）",
  supportedRawContentTypes: [ADOC_RAW_CONTENT_TYPE],
  supportedUpdateModes: [
    "append",
    "insert",
    "replace",
    "delete",
    "overwrite",
    "inline",
    "table-style",
    "table-merge",
  ],
  canHandle(rawContentType: string): boolean {
    return rawContentType === ADOC_RAW_CONTENT_TYPE;
  },
  parse(input: AdapterParseInput): NormalizedDocument {
    return normalizeAdocBody(input.body, {
      mainPartId: input.mainPartId,
      rawContentType: input.rawContentType,
      parts: input.parts,
      redactText: input.redactText,
    });
  },
  preflightUpdateContent(
    content: string,
    options: { mode?: UpdateMode; contentBaseDir?: string },
  ): void {
    if (options.mode === "delete" || options.mode === "inline") {
      return;
    }
    if (options.mode === "table-style") {
      parseTableStyleSpec(content);
      return;
    }
    if (options.mode === "table-merge") {
      parseTableMergeSpec(content);
      return;
    }
    preflightLocalImagesInMarkdown(content, options);
  },
  getUpdateModeHandler(mode: UpdateMode, modeRegistry?: UpdateModeRegistry) {
    const registry = modeRegistry ?? getDefaultAdocUpdateModeRegistry();
    return registry.get(mode);
  },
  planUpdate(input: AdapterUpdatePlanInput) {
    const registry = input.modeRegistry ?? getDefaultAdocUpdateModeRegistry();
    const handler = registry.getOrThrow(input.mode);
    return handler.plan(input);
  },
};
