import {
  getElementChildren,
  normalizeAdocBody,
} from "../../adapters/adoc/index.js";
import { markdownToAdocBlocks } from "../../adapters/adoc/markdown-to-jsonml.js";
import { CliError } from "../../cli/errors.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import type {
  UpdateModeHandler,
  UpdatePlan,
  UpdatePlanContext,
  UpdateRiskSummary,
} from "../update-pipeline.js";
import { toBlockPreview } from "../update-pipeline.js";

export interface AffectedOpaqueBlockSummary {
  blockId: string;
  type: string;
  index: number;
  reason?: string;
}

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
export const overwriteModeHandler: UpdateModeHandler = {
  mode: "overwrite",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { nodeId, current, markdownContent, force, generateUuid } = context;

    if (markdownContent.trim().length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "overwrite 模式的更新内容不能为空，请提供非空的 Markdown 内容。",
      );
    }

    const newNodes = markdownToAdocBlocks(markdownContent, { generateUuid });
    if (newNodes.length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "未能从输入内容解析出任何可写入的文字文档块，请检查 Markdown 内容。",
      );
    }

    const existingBlocks = current.document.blocks;
    const rawChildren = getElementChildren(current.document.body);

    const affectedOpaqueBlocks: AffectedOpaqueBlockSummary[] = existingBlocks
      .filter((blk) => blk.opaque)
      .map((blk) => ({
        blockId: blk.blockId,
        type: blk.type,
        index: blk.index,
        ...(blk.opaqueReason ? { reason: blk.opaqueReason } : {}),
      }));
    const affectsOpaqueBlocks = affectedOpaqueBlocks.length > 0;

    const normalizedNew = normalizeAdocBody(["root", { sectPr: {} }, ...newNodes], {
      mainPartId: current.document.mainPartId,
      rawContentType: current.document.rawContentType,
    });

    const operations: CollabOperationEnvelope[] = [];

    // 从后向前依次删除既有顶层子节点，避免前序删除导致后续索引漂移
    for (let i = rawChildren.length - 1; i >= 0; i -= 1) {
      operations.push({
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

    // 从索引 0 起依次插入新文档块
    for (let i = 0; i < newNodes.length; i += 1) {
      operations.push({
        targetId: current.document.mainPartId,
        targetType: current.document.rawContentType,
        value: {
          t: 1,
          p: [i],
          n: newNodes[i],
          v: 1,
          rt: "body",
        },
        version: 1,
      });
    }

    const existingPreviews = existingBlocks.map((blk) => toBlockPreview(blk));
    const addedBlocks = normalizedNew.blocks.map((blk, i) =>
      toBlockPreview(blk, i),
    );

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

    return {
      mode: "overwrite",
      operations,
      targetBlocks: existingPreviews,
      removedBlocks: existingPreviews,
      addedBlocks,
      riskSummary,
      ...(preWriteError ? { preWriteError } : {}),
      verifyReadBack(readBack) {
        const reasons: string[] = [];
        const checkedBlockIds = addedBlocks.map((b) => b.blockId);
        const actualBlocks = readBack.document.blocks;

        if (actualBlocks.length !== addedBlocks.length) {
          reasons.push(
            `回读文档块数量不匹配：预期 ${addedBlocks.length} 个，实际 ${actualBlocks.length} 个`,
          );
        }

        const expectedIdSet = new Set(checkedBlockIds);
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

        let matchedBlockCount = 0;
        for (let i = 0; i < addedBlocks.length; i += 1) {
          const expected = addedBlocks[i]!;
          const actual = actualBlocks[i];
          if (!actual) {
            reasons.push(
              `回读文档缺少第 ${i} 位新文档块 uuid=${expected.blockId}`,
            );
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
              `新文档块 uuid=${expected.blockId} 类型不匹配（预期 ${expected.type}，实际 ${actual.type}）`,
            );
            continue;
          }
          if (actual.text !== expected.text) {
            reasons.push(
              `新文档块 uuid=${expected.blockId} 文本内容不匹配（预期 "${expected.text}"，实际 "${actual.text}"）`,
            );
            continue;
          }
          matchedBlockCount += 1;
        }

        return {
          ok: reasons.length === 0 && matchedBlockCount === addedBlocks.length,
          checkedBlockIds,
          matchedBlockCount,
          reasons,
        };
      },
      extraData: {
        overwrittenBlockCount: existingBlocks.length,
        removedBlockCount: existingBlocks.length,
        addedBlockCount: addedBlocks.length,
        opaqueBlockCount: affectedOpaqueBlocks.length,
        requiresForce: affectsOpaqueBlocks,
      },
    };
  },
};

export const overwriteUpdateModeHandler: UpdateModeHandler = overwriteModeHandler;
