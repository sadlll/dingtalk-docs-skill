import { CliError } from "../../cli/errors.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import type {
  UpdateModeHandler,
  UpdatePlan,
  UpdatePlanContext,
} from "../update-pipeline.js";
import { toBlockPreview } from "../update-pipeline.js";
import { buildAdocUpdatePlan, parseNonEmptyAdocMarkdown } from "./shared.js";
import { parseSingleBlockLocator, resolveSingleBlockTarget } from "./target.js";

/**
 * 局部精准替换更新模式（--mode replace）：
 * 通过 --block-id 或 --match 精准定位单个目标文档块，
 * 生成最小精确 OT 增量序列：t=6（删除目标索引处的旧块）+ t=1（在原索引起依次插入 1..N 个替换块），
 * 严格保护所有非目标普通块与保留块（Opaque Block）100% 原样无损。
 */

export const replaceUpdateModeHandler: UpdateModeHandler = {
  mode: "replace",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { nodeId, current, markdownContent, blockId, match, generateUuid } =
      context;

    const locator = parseSingleBlockLocator("replace", blockId, match);

    if (markdownContent.trim().length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "replace 模式的替换内容不能为空，请提供非空的 Markdown 内容。",
      );
    }

    const targetBlock =
      resolveSingleBlockTarget(current.document.blocks, locator, nodeId);

    const targetIndex = targetBlock.index;
    const { newNodes, pluginParts, addedBlocks } = parseNonEmptyAdocMarkdown({
      markdownContent,
      mainPartId: current.document.mainPartId,
      rawContentType: current.document.rawContentType,
      startIndex: targetIndex,
      emptyContentMessage:
        "replace 模式的替换内容不能为空，请提供非空的 Markdown 内容。",
      emptyParsedMessage:
        "未能从输入内容解析出任何可替换的文字文档块，请检查 Markdown 内容。",
      generateUuid,
    });

    const deleteOp: CollabOperationEnvelope = {
      targetId: current.document.mainPartId,
      targetType: current.document.rawContentType,
      value: {
        t: 6,
        p: [targetIndex],
        n: structuredClone(targetBlock.raw),
        v: 1,
        rt: "body",
      },
      version: 1,
    };

    const insertOps: CollabOperationEnvelope[] = newNodes.map((node, i) => ({
      targetId: current.document.mainPartId,
      targetType: current.document.rawContentType,
      value: {
        t: 1,
        p: [targetIndex + i],
        n: node,
        v: 1,
        rt: "body",
      },
      version: 1,
    }));

    const targetPreview = toBlockPreview(targetBlock);
    const nonTargetBlocks = current.document.blocks.filter(
      (blk) => blk.index !== targetIndex,
    );
    const preservedOpaqueBlocks = nonTargetBlocks.filter((blk) => blk.opaque);

    const riskSummary = targetBlock.opaque
      ? {
          level: "high" as const,
          affectsOpaqueBlocks: true,
          affectedOpaqueBlocks: [
            { blockId: targetBlock.blockId, type: targetBlock.type },
          ],
          summary: `目标块索引 ${targetIndex}（blockId=${targetBlock.blockId}，type=${targetBlock.type}）属于保留块（Opaque Block），替换将移除该保留块并插入 ${addedBlocks.length} 个新块；其余 ${nonTargetBlocks.length} 个非目标块（含 ${preservedOpaqueBlocks.length} 个保留块）保持 100% 原样无损。`,
        }
      : {
          level: "low" as const,
          affectsOpaqueBlocks: false,
          affectedOpaqueBlocks: [],
          summary: `仅精准替换索引 ${targetIndex}（blockId=${targetBlock.blockId}）的单个文档块为 ${addedBlocks.length} 个新块，文档内其余 ${nonTargetBlocks.length} 个非目标块（含 ${preservedOpaqueBlocks.length} 个保留块）保持 100% 原样无损。`,
        };

    return buildAdocUpdatePlan({
      mode: "replace",
      bodyOperations: [deleteOp, ...insertOps],
      pluginParts,
      targetBlocks: [targetPreview],
      removedBlocks: [targetPreview],
      addedBlocks,
      riskSummary,
      readBackBlockLabel: "替换后的新块",
      verifyExtraReadBack({ readBack, addedCheck }) {
        const readBackById = new Map(
          readBack.document.blocks.map((blk) => [blk.blockId, blk]),
        );
        const reasons: string[] = [];
        const addedIdSet = new Set(addedBlocks.map((b) => b.blockId));

        // 1. 确认旧目标块已被替换移除
        if (
          !addedIdSet.has(targetBlock.blockId) &&
          readBackById.has(targetBlock.blockId)
        ) {
          reasons.push(`旧目标块 uuid=${targetBlock.blockId} 仍存在于回读文档中`);
        }

        // 2. 校验所有非目标块（尤其是前后所有保留块）的 blockId、原始 JSONML 与相对顺序 100% 无损
        let prevNonTargetIndex = -1;
        let preservedMatchedCount = 0;
        const firstNewIndex = addedCheck.firstIndex;
        const lastNewIndex = addedCheck.lastIndex;

        for (const preserved of nonTargetBlocks) {
          const found = readBackById.get(preserved.blockId);
          if (!found) {
            reasons.push(
              `非目标${preserved.opaque ? "保留块" : "文档块"} uuid=${preserved.blockId}（type=${preserved.type}）在回读文档中丢失`,
            );
            continue;
          }
          if (JSON.stringify(found.raw) !== JSON.stringify(preserved.raw)) {
            reasons.push(
              `非目标${preserved.opaque ? "保留块" : "文档块"} uuid=${preserved.blockId}（type=${preserved.type}）原始 JSONML 发生意外变更`,
            );
            continue;
          }
          if (found.index <= prevNonTargetIndex) {
            reasons.push(
              `非目标${preserved.opaque ? "保留块" : "文档块"} uuid=${preserved.blockId} 相对顺序发生偏移`,
            );
            continue;
          }
          if (
            preserved.index < targetIndex &&
            firstNewIndex !== undefined &&
            found.index >= firstNewIndex
          ) {
            reasons.push(
              `目标块之前的非目标块 uuid=${preserved.blockId} 位置越界至替换区域之后`,
            );
            continue;
          }
          if (
            preserved.index > targetIndex &&
            lastNewIndex !== undefined &&
            found.index <= lastNewIndex
          ) {
            reasons.push(
              `目标块之后的非目标块 uuid=${preserved.blockId} 位置越界至替换区域之前`,
            );
            continue;
          }
          prevNonTargetIndex = found.index;
          preservedMatchedCount += 1;
        }

        return {
          reasons,
          extraCheckedBlockIds: nonTargetBlocks.map((b) => b.blockId),
          extraMatchedBlockCount: preservedMatchedCount,
        };
      },
      extraData: {
        locator: locator.kind,
        targetIndex,
        preservedBlockCount: nonTargetBlocks.length,
        preservedOpaqueBlockCount: preservedOpaqueBlocks.length,
      },
    });
  },
};
