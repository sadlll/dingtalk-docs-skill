import { markdownToAdoc } from "../../adapters/adoc/markdown-to-jsonml.js";
import { normalizeAdocBody } from "../../adapters/adoc/normalize.js";
import type {
  AlidocsPackagePart,
  JsonMlElement,
  NormalizedBlock,
  PluginPartInit,
} from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import { isPlainObject } from "../../utils/guards.js";
import { toBlockPreview, type BlockPreview } from "../update-pipeline.js";

/**
 * 更新模式（append / replace / overwrite）共享辅助：
 * 统一非空 Markdown 转换、同文档包插件 init_we_plugin 组装、规范化新增块预览及写后回读校验逻辑。
 */

export interface ParseAdocMarkdownOptions {
  markdownContent: string;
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

  const { blocks: newNodes, pluginParts } = markdownToAdoc(
    options.markdownContent,
    {
      generateUuid: options.generateUuid,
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

  const addedBlocks = normalizedNew.blocks.map((blk, i) =>
    toBlockPreview(blk, options.startIndex + i),
  );

  return { newNodes, pluginParts, addedBlocks };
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
      if (actual.type !== expected.type) {
        reasons.push(
          `${blockLabel} uuid=${expected.blockId} 类型不匹配（预期 ${expected.type}，实际 ${actual.type}）`,
        );
        continue;
      }
      if (expected.opaque !== undefined && actual.opaque !== expected.opaque) {
        reasons.push(
          `${blockLabel} uuid=${expected.blockId} 保留块状态不匹配（预期 opaque=${String(expected.opaque)}，实际 opaque=${String(actual.opaque)}）`,
        );
        continue;
      }
      if (actual.text !== expected.text) {
        reasons.push(
          `${blockLabel} uuid=${expected.blockId} 文本内容不匹配（预期 "${expected.text}"，实际 "${actual.text}"）`,
        );
        continue;
      }
      if (
        expected.type === "callout" &&
        actual.markdown !== expected.markdown
      ) {
        reasons.push(
          `${blockLabel} uuid=${expected.blockId} 高亮块内容或语义类型不匹配`,
        );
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
    if (found.text !== expected.text) {
      reasons.push(
        `${blockLabel} uuid=${expected.blockId} 文本内容不匹配（预期 "${expected.text}"，实际 "${found.text}"）`,
      );
      continue;
    }
    if (found.type !== expected.type) {
      reasons.push(
        `${blockLabel} uuid=${expected.blockId} 类型不匹配（预期 ${expected.type}，实际 ${found.type}）`,
      );
      continue;
    }
    if (expected.opaque !== undefined && found.opaque !== expected.opaque) {
      reasons.push(
        `${blockLabel} uuid=${expected.blockId} 保留块状态不匹配（预期 opaque=${String(expected.opaque)}，实际 opaque=${String(found.opaque)}）`,
      );
      continue;
    }
    if (expected.type === "callout" && found.markdown !== expected.markdown) {
      reasons.push(
        `${blockLabel} uuid=${expected.blockId} 高亮块内容或语义类型不匹配`,
      );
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
    if (actualPart.type && actualPart.type !== expected.partType) {
      reasons.push(
        `回读插件 part（id=${expected.partId}）类型不匹配（预期 ${expected.partType}，实际 ${actualPart.type}）`,
      );
      continue;
    }
    if (!isPlainObject(actualPart.data)) {
      reasons.push(`回读插件 part（id=${expected.partId}）缺少 data 字段`);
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
