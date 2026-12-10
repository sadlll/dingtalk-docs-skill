import { FLOWCHART_PLUGIN_TYPE } from "../../adapters/adoc/flowchart.js";
import { MINDMAP_PLUGIN_TYPE } from "../../adapters/adoc/mindmap.js";
import { ROADMAP_PLUGIN_TYPE } from "../../adapters/adoc/roadmap.js";
import { getElementChildren } from "../../adapters/adoc/normalize.js";
import { CliError } from "../../cli/errors.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import type {
  UpdateModeHandler,
  UpdatePlan,
  UpdatePlanContext,
  UpdateRiskSummary,
} from "../update-pipeline.js";
import { toBlockPreview } from "../update-pipeline.js";
import { describeAffectedOpaqueBlock, type AffectedOpaqueBlockSummary } from "./opaque-risk.js";
import {
  buildAdocUpdatePlan,
  buildBlockInsertionOperations,
  parseModeMarkdown,
} from "./shared.js";

export type { AffectedOpaqueBlockSummary } from "./opaque-risk.js";

export interface OverwriteRiskSummary extends UpdateRiskSummary {
  overwrittenBlockCount: number;
  addedBlockCount: number;
  affectedOpaqueBlocks: AffectedOpaqueBlockSummary[];
}

/**
 * 整篇覆写更新模式（--mode overwrite）：
 * 1. 扫描目标文字文档（adoc）的全部既有文档块，识别所有保留块（Opaque Block）
 * 2. 若文档包含任意保留块且未显式传入 --force，在非 --dry-run 写入时通过 preWriteError
 *    返回 UNSUPPORTED_OVERWRITE_RISK 及受影响的保留块清单，防止误覆盖复杂排版
 * 3. 从后向前依次通过 t=6 删除全部既有顶层子节点，再从索引 0 起通过 t=1 写入新 Markdown 转换块
 * 4. 写后纯 HTTP 回读校验确认旧块已彻底清除且新块顺序与内容完全一致
 */
export const overwriteUpdateModeHandler: UpdateModeHandler = {
  mode: "overwrite",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { nodeId, current, force } = context;

    const { newNodes, pluginParts, pendingImages, addedBlocks } = parseModeMarkdown(
      context,
      {
        startIndex: 0,
        emptyContentMessage:
          "overwrite 模式的更新内容不能为空，请提供非空的 Markdown 内容。",
        emptyParsedMessage:
          "未能从输入内容解析出任何可写入的文字文档块，请检查 Markdown 内容。",
      },
    );
    if (pluginParts.some(({ partType }) => partType === MINDMAP_PLUGIN_TYPE)) {
      throw new CliError("INVALID_ARGUMENT", "overwrite 模式不支持写入内嵌脑图，请使用 insert、append 或 replace。");
    }

    if (pluginParts.some(({ partType }) => partType === FLOWCHART_PLUGIN_TYPE)) {
      throw new CliError("INVALID_ARGUMENT", "overwrite 模式不支持写入原生画布流程图，请使用 insert、append 或 replace。");
    }

    if (pluginParts.some(({ partType }) => partType === ROADMAP_PLUGIN_TYPE)) {
      throw new CliError("INVALID_ARGUMENT", "overwrite 模式不支持写入内嵌路线图，请使用 insert、append 或 replace。");
    }

    const existingBlocks = current.document.blocks;
    const rawChildren = getElementChildren(current.document.body);

    const affectedOpaqueBlocks: AffectedOpaqueBlockSummary[] = existingBlocks
      .filter((blk) => blk.opaque)
      .map(describeAffectedOpaqueBlock);
    const affectsOpaqueBlocks = affectedOpaqueBlocks.length > 0;

    const deleteOps: CollabOperationEnvelope[] = [];

    // 从后向前依次删除既有顶层子节点，避免前序删除导致后续索引漂移
    for (let i = rawChildren.length - 1; i >= 0; i -= 1) {
      deleteOps.push({
        targetId: current.document.mainPartId,
        targetType: current.document.rawContentType,
        value: {
          t: 6,
          p: [i],
          n: rawChildren[i],
          v: 1,
          rt: "body",
        },
        version: 1,
      });
    }

    const insertOps = buildBlockInsertionOperations(current.document, newNodes, 0);

    const existingPreviews = existingBlocks.map((blk) => toBlockPreview(blk));

    const riskLevel: "low" | "medium" | "high" = affectsOpaqueBlocks
      ? "high"
      : existingBlocks.length > 0
        ? "medium"
        : "low";

    const riskSummaryText = affectsOpaqueBlocks
      ? `高风险整篇覆写：目标文档共 ${existingBlocks.length} 个文档块，其中包含 ${affectedOpaqueBlocks.length} 个保留块（Opaque Block，类型：${[...new Set(affectedOpaqueBlocks.map((b) => b.type))].join("、")}），覆写将永久删除这些保留块并写入 ${addedBlocks.length} 个新文档块；默认禁止执行，必须显式传入 --force --yes 才可继续。`
      : existingBlocks.length > 0
        ? `将整篇覆写文档：删除现有 ${existingBlocks.length} 个文档块并写入 ${addedBlocks.length} 个新文档块（不含保留块）。`
        : `目标文档当前为空，将直接写入 ${addedBlocks.length} 个新文档块（不含保留块）。`;

    const preWriteError =
      affectsOpaqueBlocks && !force
        ? new CliError(
            "UNSUPPORTED_OVERWRITE_RISK",
            `目标文字文档包含 ${affectedOpaqueBlocks.length} 个保留块（Opaque Block），默认禁止执行整篇覆写（--mode overwrite）以防丢失复杂排版。请改用 --mode replace / --mode append，或在确认风险后显式传入 --force --yes 强制覆写。`,
            {
              nodeId,
              mode: "overwrite",
              baseRevision: current.revision,
              overwrittenBlockCount: existingBlocks.length,
              addedBlockCount: addedBlocks.length,
              opaqueBlockCount: affectedOpaqueBlocks.length,
              affectedOpaqueBlocks,
            },
          )
        : undefined;

    const riskSummary: OverwriteRiskSummary = {
      level: riskLevel,
      affectsOpaqueBlocks,
      affectedOpaqueBlocks,
      overwrittenBlockCount: existingBlocks.length,
      addedBlockCount: addedBlocks.length,
      summary: riskSummaryText,
    };

    return buildAdocUpdatePlan({
      mode: "overwrite",
      bodyOperations: [...deleteOps, ...insertOps],
      pluginParts,
      pendingImages,
      targetBlocks: existingPreviews,
      removedBlocks: existingPreviews,
      addedBlocks,
      riskSummary,
      preWriteError,
      readBackBlockLabel: "新文档块",
      exactPosition: true,
      verifyExtraReadBack({ readBack }) {
        const reasons: string[] = [];
        const actualBlocks = readBack.document.blocks;

        if (actualBlocks.length !== addedBlocks.length) {
          reasons.push(
            `回读文档块数量不匹配：预期 ${addedBlocks.length} 个，实际 ${actualBlocks.length} 个`,
          );
        }

        const expectedIdSet = new Set(addedBlocks.map((b) => b.blockId));
        const oldRemovedIds = new Set(
          existingBlocks
            .map((blk) => blk.blockId)
            .filter((id) => !expectedIdSet.has(id)),
        );
        for (const actual of actualBlocks) {
          if (oldRemovedIds.has(actual.blockId)) {
            reasons.push(`旧文档块 uuid=${actual.blockId} 未被清除`);
          }
        }

        return { reasons };
      },
      extraData: {
        overwrittenBlockCount: existingBlocks.length,
        removedBlockCount: existingBlocks.length,
        addedBlockCount: addedBlocks.length,
        opaqueBlockCount: affectedOpaqueBlocks.length,
        requiresForce: affectsOpaqueBlocks,
      },
    });
  },
};
