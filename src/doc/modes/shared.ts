import { isDeepStrictEqual } from "node:util";
import { FLOWCHART_PLUGIN_TYPE } from "../../adapters/adoc/flowchart.js";
import { getElementAttrs } from "../../adapters/adoc/jsonml.js";
import {
  applyUploadedImageResult,
  verifyUploadedImagesInReadBack,
  type PendingLocalImage,
} from "../../adapters/adoc/local-image.js";
import { markdownToAdoc } from "../../adapters/adoc/markdown-to-jsonml.js";
import { MINDMAP_PLUGIN_TYPE, verifyMindmapPluginPart } from "../../adapters/adoc/mindmap.js";
import { normalizeAdocBody } from "../../adapters/adoc/normalize.js";
import { ROADMAP_PLUGIN_TYPE, verifyRoadmapPluginPart } from "../../adapters/adoc/roadmap.js";
import {
  WHITEBOARD_PLUGIN_TYPE,
  verifyWhiteboardPluginPart,
} from "../../adapters/adoc/whiteboard.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  NormalizedBlock,
  NormalizedDocument,
  PluginPartInit,
  PluginPartPreview,
} from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import type { DingTalkHttpClient } from "../../transport/http-client.js";
import { uploadLocalPngToDingTalk } from "../../transport/oss-image-uploader.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import { isPlainObject } from "../../utils/guards.js";
import type { ReadDocumentNodeResult } from "../http-reader.js";
import {
  toBlockPreview,
  type BlockPreview,
  type UpdateMode,
  type UpdatePlan,
  type UpdatePlanContext,
  type UpdatePrepareBeforeWriteContext,
  type UpdateRiskSummary,
} from "../update-pipeline.js";

/**
 * 更新模式（append / replace / overwrite）共享辅助：
 * 统一非空 Markdown 转换、同文档包插件 init_we_plugin 组装、规范化新增块预览、
 * 单块内容比对及写后回读校验封装。
 */

export interface ParseAdocMarkdownOptions {
  markdownContent: string;
  contentBaseDir?: string;
  mainPartId: string;
  rawContentType: string;
  startIndex: number;
  emptyContentMessage: string;
  emptyParsedMessage: string;
  generateUuid?: () => string;
}

export interface ParsedAdocMarkdownResult {
  newNodes: JsonMlElement[];
  pluginParts: PluginPartInit[];
  pendingImages: PendingLocalImage[];
  addedBlocks: BlockPreview[];
}

export function buildSyntheticPartsMap(
  pluginParts: readonly PluginPartInit[],
): Record<string, AlidocsPackagePart> | undefined {
  if (pluginParts.length === 0) {
    return undefined;
  }
  const parts: Record<string, AlidocsPackagePart> = {};
  for (const part of pluginParts) {
    parts[part.partId] = {
      id: part.partId,
      type: part.partType,
      version: 1,
      data: structuredClone(part.data),
    };
  }
  return parts;
}

export function buildBlockInsertionOperations(
  document: Pick<NormalizedDocument, "mainPartId" | "rawContentType">,
  nodes: readonly JsonMlElement[],
  startIndex: number,
): CollabOperationEnvelope[] {
  return nodes.map((node, offset) => ({
    targetId: document.mainPartId,
    targetType: document.rawContentType,
    value: { t: 1, p: [startIndex + offset], n: node, v: 1, rt: "body" },
    version: 1,
  }));
}

export function buildPluginInitOperations(
  pluginParts: readonly PluginPartInit[],
): CollabOperationEnvelope[] {
  return pluginParts.map((part) => ({
    targetId: part.partId,
    targetType: part.partType,
    version: 1,
    value: {
      type: "init_we_plugin",
      payload: {
        id: part.partId,
        type: part.partType,
        version: 1,
        data: structuredClone(part.data),
      },
    },
    groupKey: "host",
  }));
}

export function combineBodyAndPluginOperations(
  bodyOperations: readonly CollabOperationEnvelope[],
  pluginParts: readonly PluginPartInit[],
): CollabOperationEnvelope[] {
  if (pluginParts.length === 0) {
    return [...bodyOperations];
  }
  const groupedBodyOps: CollabOperationEnvelope[] = bodyOperations.map((op) => ({
    ...op,
    groupKey: op.groupKey ?? "host",
  }));
  return [...groupedBodyOps, ...buildPluginInitOperations(pluginParts)];
}

export function parseNonEmptyAdocMarkdown(
  options: ParseAdocMarkdownOptions,
): ParsedAdocMarkdownResult {
  if (options.markdownContent.trim().length === 0) {
    throw new CliError("INVALID_ARGUMENT", options.emptyContentMessage);
  }

  const { blocks: newNodes, pluginParts, pendingImages } = markdownToAdoc(
    options.markdownContent,
    {
      generateUuid: options.generateUuid,
      contentBaseDir: options.contentBaseDir,
    },
  );
  if (newNodes.length === 0) {
    throw new CliError("INVALID_ARGUMENT", options.emptyParsedMessage);
  }

  const syntheticParts = buildSyntheticPartsMap(pluginParts);
  const normalizedNew = normalizeAdocBody(["root", { sectPr: {} }, ...newNodes], {
    mainPartId: options.mainPartId,
    rawContentType: options.rawContentType,
    ...(syntheticParts ? { parts: syntheticParts } : {}),
  });

  const pendingImageByBlockId = new Map(
    pendingImages.map((img) => [img.blockId, img]),
  );
  const previewByPartId = new Map<string, PluginPartPreview>();
  for (const part of pluginParts) {
    if (part.preview) {
      previewByPartId.set(part.partId, part.preview);
    }
  }

  const addedBlocks = normalizedNew.blocks.map((blk, i) => {
    const preview = toBlockPreview(blk, options.startIndex + i);
    if (blk.flowchart) preview.flowchart = blk.flowchart;
    if (blk.roadmap) preview.roadmap = blk.roadmap;
    const pendingImg = pendingImageByBlockId.get(blk.blockId);
    if (pendingImg) {
      preview.image = {
        name: pendingImg.fileName,
        width: pendingImg.width,
        height: pendingImg.height,
        size: pendingImg.size,
        ...(pendingImg.alt ? { alt: pendingImg.alt } : {}),
      };
    }
    const attrs = getElementAttrs(blk.raw);
    const metadata = isPlainObject(attrs.metadata) ? attrs.metadata : undefined;
    const partId = typeof metadata?.id === "string" ? metadata.id : undefined;
    const partPreview = partId ? previewByPartId.get(partId) : undefined;
    if (partPreview?.whiteboard) {
      preview.whiteboard = partPreview.whiteboard;
    }
    return preview;
  });

  return { newNodes, pluginParts, pendingImages, addedBlocks };
}

export function parseModeMarkdown(
  context: Pick<
    UpdatePlanContext,
    "current" | "markdownContent" | "contentBaseDir" | "generateUuid"
  >,
  options: {
    startIndex: number;
    emptyContentMessage: string;
    emptyParsedMessage: string;
  },
): ParsedAdocMarkdownResult {
  return parseNonEmptyAdocMarkdown({
    markdownContent: context.markdownContent,
    contentBaseDir: context.contentBaseDir,
    mainPartId: context.current.document.mainPartId,
    rawContentType: context.current.document.rawContentType,
    startIndex: options.startIndex,
    emptyContentMessage: options.emptyContentMessage,
    emptyParsedMessage: options.emptyParsedMessage,
    generateUuid: context.generateUuid,
  });
}

export function buildPrepareLocalImagesHook(
  pendingImages: readonly PendingLocalImage[],
  addedBlocks: readonly BlockPreview[],
): ((context: UpdatePrepareBeforeWriteContext) => Promise<void>) | undefined {
  if (pendingImages.length === 0) {
    return undefined;
  }

  return async ({
    httpClient,
    current,
  }: {
    httpClient: DingTalkHttpClient;
    current: ReadDocumentNodeResult;
  }): Promise<void> => {
    const previewByBlockId = new Map(
      addedBlocks.map((preview) => [preview.blockId, preview]),
    );
    const uploadedFiles: Array<{
      fileName: string;
      resourceId: string;
      resourceUrl: string;
      width: number;
      height: number;
      size: number;
    }> = [];
    const total = pendingImages.length;

    for (let i = 0; i < total; i += 1) {
      const pending = pendingImages[i]!;
      let uploaded: Awaited<ReturnType<typeof uploadLocalPngToDingTalk>>;
      try {
        uploaded = await uploadLocalPngToDingTalk({
          httpClient,
          nodeId: current.nodeId,
          docKey: current.docKey,
          filePath: pending.filePath,
          fileName: pending.fileName,
        });
      } catch (err) {
        const failureDetails = {
          failedFile: {
            fileName: pending.fileName,
            index: i,
            total,
          },
          uploadedFiles,
          remainingFiles: pendingImages
            .slice(i + 1)
            .map((item) => item.fileName),
        };
        if (err instanceof CliError) {
          throw new CliError(err.errorCode, err.message, {
            ...(err.details ?? {}),
            ...failureDetails,
          });
        }
        throw new CliError(
          "PROTOCOL_ERROR",
          err instanceof Error ? err.message : String(err),
          failureDetails,
        );
      }
      applyUploadedImageResult(pending, uploaded);
      uploadedFiles.push({
        fileName: pending.fileName,
        resourceId: uploaded.resourceId,
        resourceUrl: uploaded.resourceUrl,
        width: pending.width,
        height: pending.height,
        size: pending.size,
      });
      const preview = previewByBlockId.get(pending.blockId);
      if (preview?.image) {
        preview.image.resourceId = uploaded.resourceId;
        preview.image.src = uploaded.resourceUrl;
      }
    }
  };
}

export interface VerifyAddedBlocksOptions {
  readBackBlocks: readonly NormalizedBlock[];
  addedBlocks: readonly BlockPreview[];
  /** 日志标签，例如 "新增块" / "替换新块" / "新文档块" */
  blockLabel: string;
  /** overwrite 模式要求按绝对位置 0..N-1 精确匹配；append/replace 按 uuid + 递增顺序匹配 */
  exactPosition?: boolean;
}

export interface VerifyAddedBlocksResult {
  matchedBlockCount: number;
  firstIndex?: number;
  lastIndex?: number;
  reasons: string[];
}

function matchExpectedBlock(
  actual: NormalizedBlock,
  expected: BlockPreview,
  blockLabel: string,
): string | undefined {
  if (actual.type !== expected.type) {
    return `${blockLabel} uuid=${expected.blockId} 类型不匹配（预期 ${expected.type}，实际 ${actual.type}）`;
  }
  if (expected.opaque !== undefined && actual.opaque !== expected.opaque) {
    return `${blockLabel} uuid=${expected.blockId} 保留块状态不匹配（预期 opaque=${String(expected.opaque)}，实际 opaque=${String(actual.opaque)}）`;
  }
  if (expected.roadmap && !isDeepStrictEqual(actual.roadmap, expected.roadmap)) {
    return `${blockLabel} uuid=${expected.blockId} 内嵌路线图的阶段、事项、里程碑或输入时区与预期不匹配`;
  }
  if (actual.text !== expected.text) {
    return `${blockLabel} uuid=${expected.blockId} 文本内容不匹配（预期 "${expected.text}"，实际 "${actual.text}"）`;
  }
  if (expected.type === "callout" && actual.markdown !== expected.markdown) {
    return `${blockLabel} uuid=${expected.blockId} 高亮块内容或语义类型不匹配`;
  }
  return undefined;
}

export function verifyAddedBlocksInReadBack(
  options: VerifyAddedBlocksOptions,
): VerifyAddedBlocksResult {
  const { readBackBlocks, addedBlocks, blockLabel, exactPosition } = options;
  const reasons: string[] = [];
  let matchedBlockCount = 0;
  let firstIndex: number | undefined;
  let lastIndex: number | undefined;

  if (exactPosition) {
    for (let i = 0; i < addedBlocks.length; i += 1) {
      const expected = addedBlocks[i]!;
      const actual = readBackBlocks[i];
      if (!actual) {
        reasons.push(`回读文档缺少第 ${i} 位${blockLabel} uuid=${expected.blockId}`);
        continue;
      }
      if (actual.blockId !== expected.blockId) {
        reasons.push(
          `第 ${i} 位文档块 uuid 不匹配（预期 ${expected.blockId}，实际 ${actual.blockId}）`,
        );
        continue;
      }
      const mismatch = matchExpectedBlock(actual, expected, blockLabel);
      if (mismatch) {
        reasons.push(mismatch);
        continue;
      }
      if (firstIndex === undefined) {
        firstIndex = actual.index;
      }
      lastIndex = actual.index;
      matchedBlockCount += 1;
    }
    return { matchedBlockCount, firstIndex, lastIndex, reasons };
  }

  const readBackById = new Map(
    readBackBlocks.map((blk) => [blk.blockId, blk]),
  );
  let prevIndex = -1;

  for (const expected of addedBlocks) {
    const found = readBackById.get(expected.blockId);
    if (!found) {
      reasons.push(`未在回读文档中找到${blockLabel} uuid=${expected.blockId}`);
      continue;
    }
    const mismatch = matchExpectedBlock(found, expected, blockLabel);
    if (mismatch) {
      reasons.push(mismatch);
      continue;
    }
    if (found.index <= prevIndex) {
      reasons.push(`${blockLabel} uuid=${expected.blockId} 顺序与预期不一致`);
      continue;
    }
    prevIndex = found.index;
    if (firstIndex === undefined) {
      firstIndex = found.index;
    }
    lastIndex = found.index;
    matchedBlockCount += 1;
  }

  return { matchedBlockCount, firstIndex, lastIndex, reasons };
}

export interface VerifyPluginPartsOptions {
  readBackParts?: Record<string, AlidocsPackagePart>;
  expectedPluginParts: readonly PluginPartInit[];
}

export function verifyPluginPartsInReadBack(
  options: VerifyPluginPartsOptions,
): string[] {
  const { readBackParts, expectedPluginParts } = options;
  if (expectedPluginParts.length === 0) {
    return [];
  }

  const reasons: string[] = [];
  for (const expected of expectedPluginParts) {
    const actualPart = readBackParts?.[expected.partId];
    if (!actualPart) {
      reasons.push(
        `回读文档缺少插件 part（id=${expected.partId}，type=${expected.partType}）`,
      );
      continue;
    }
    const requiresPartType = expected.partType === MINDMAP_PLUGIN_TYPE ||
      expected.partType === FLOWCHART_PLUGIN_TYPE ||
      expected.partType === ROADMAP_PLUGIN_TYPE;
    if (actualPart.type !== expected.partType && (actualPart.type || requiresPartType)) {
      reasons.push(
        `回读插件 part（id=${expected.partId}）类型不匹配（预期 ${expected.partType}，实际 ${actualPart.type}）`,
      );
      continue;
    }
    if (!isPlainObject(actualPart.data)) {
      reasons.push(`回读插件 part（id=${expected.partId}）缺少 data 字段`);
      continue;
    }
    if (expected.partType === WHITEBOARD_PLUGIN_TYPE) {
      reasons.push(...verifyWhiteboardPluginPart(actualPart, expected));
      continue;
    }
    if (expected.partType === MINDMAP_PLUGIN_TYPE) {
      reasons.push(...verifyMindmapPluginPart(actualPart, expected));
      continue;
    }
    if (expected.partType === FLOWCHART_PLUGIN_TYPE) {
      if (!isDeepStrictEqual(actualPart.data.jsonData, expected.data.jsonData)) {
        reasons.push(`回读插件 part（id=${expected.partId}）原生画布流程图与预期不匹配`);
      }
      continue;
    }
    if (expected.partType === ROADMAP_PLUGIN_TYPE) {
      reasons.push(...verifyRoadmapPluginPart(actualPart, expected));
      continue;
    }
    for (const [key, expectedVal] of Object.entries(expected.data)) {
      const actualVal = actualPart.data[key];
      if (JSON.stringify(actualVal) !== JSON.stringify(expectedVal)) {
        reasons.push(
          `回读插件 part（id=${expected.partId}）字段 ${key} 内容不匹配`,
        );
      }
    }
  }
  return reasons;
}

export interface ExtraReadBackCheckResult {
  reasons: string[];
  extraCheckedBlockIds?: string[];
  extraMatchedBlockCount?: number;
}

export interface BuildAdocUpdatePlanOptions {
  mode: UpdateMode;
  bodyOperations: readonly CollabOperationEnvelope[];
  pluginParts: readonly PluginPartInit[];
  pendingImages?: readonly PendingLocalImage[];
  targetBlocks: BlockPreview[];
  removedBlocks?: BlockPreview[];
  addedBlocks: BlockPreview[];
  riskSummary: UpdateRiskSummary;
  preWriteError?: CliError;
  extraData?: Record<string, unknown>;
  readBackBlockLabel: string;
  exactPosition?: boolean;
  verifyExtraReadBack?: (context: {
    readBack: ReadDocumentNodeResult;
    addedCheck: VerifyAddedBlocksResult;
  }) => ExtraReadBackCheckResult;
}

/**
 * 统一封装多 part 操作组装（主文档 body + 插件 init_we_plugin）与写后纯 HTTP 回读校验
 * （新增块校验 + 插件 part 载荷校验 + 模式专属扩展校验），避免各更新模式重复编排多 part 通道。
 */
export function buildAdocUpdatePlan(
  options: BuildAdocUpdatePlanOptions,
): UpdatePlan {
  const {
    mode,
    bodyOperations,
    pluginParts,
    pendingImages = [],
    targetBlocks,
    removedBlocks,
    addedBlocks,
    riskSummary,
    preWriteError,
    extraData,
    readBackBlockLabel,
    exactPosition,
    verifyExtraReadBack,
  } = options;

  const operations = combineBodyAndPluginOperations(
    bodyOperations,
    pluginParts,
  );
  const requiresCompactedSnapshot = pluginParts.some(({ partType }) =>
    partType === FLOWCHART_PLUGIN_TYPE || partType === ROADMAP_PLUGIN_TYPE,
  );

  const prepareBeforeWrite = buildPrepareLocalImagesHook(
    pendingImages,
    addedBlocks,
  );

  return {
    mode,
    operations,
    targetBlocks,
    ...(removedBlocks ? { removedBlocks } : {}),
    addedBlocks,
    riskSummary,
    ...(preWriteError ? { preWriteError } : {}),
    ...(prepareBeforeWrite ? { prepareBeforeWrite } : {}),
    verifyReadBack(readBack) {
      const addedCheck = verifyAddedBlocksInReadBack({
        readBackBlocks: readBack.document.blocks,
        addedBlocks,
        blockLabel: readBackBlockLabel,
        exactPosition,
      });
      const pluginReasons = verifyPluginPartsInReadBack({
        readBackParts: readBack.document.parts,
        expectedPluginParts: pluginParts,
      });
      const imageReasons = verifyUploadedImagesInReadBack(
        readBack.document.blocks,
        pendingImages,
      );
      const extraCheck = verifyExtraReadBack?.({ readBack, addedCheck });

      const reasons = [
        ...addedCheck.reasons,
        ...pluginReasons,
        ...imageReasons,
        ...(extraCheck?.reasons ?? []),
      ];
      if (requiresCompactedSnapshot && readBack.appliedDeltaCount > 0) {
        reasons.push(
          "服务端已确认写入，压缩快照尚未可用。请稍后用 dtdoc doc read 重新回读，避免重复提交。",
        );
      }
      const checkedBlockIds = [
        ...addedBlocks.map((b) => b.blockId),
        ...(extraCheck?.extraCheckedBlockIds ?? []),
      ];
      const matchedBlockCount =
        addedCheck.matchedBlockCount + (extraCheck?.extraMatchedBlockCount ?? 0);

      return {
        ok: reasons.length === 0 && matchedBlockCount === checkedBlockIds.length,
        checkedBlockIds,
        matchedBlockCount,
        reasons,
      };
    },
    ...(extraData ? { extraData } : {}),
  };
}
