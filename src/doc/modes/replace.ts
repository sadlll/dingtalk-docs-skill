import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import { toBlockPreview, type UpdateModeHandler } from "../update-pipeline.js";
import { planOpaqueRemoval } from "./opaque-risk.js";
import { buildAdocUpdatePlan, parseNonEmptyAdocMarkdown } from "./shared.js";
import {
  parseBlockRangeLocator,
  parseSingleBlockLocator,
  resolveBlockRange,
  resolveSingleBlockTarget,
} from "./target.js";
import { buildBlockRemovalOperations, verifyTargetedBodyReadBack } from "./targeted-body.js";

export const replaceUpdateModeHandler: UpdateModeHandler = {
  mode: "replace",

  plan(context) {
    const { nodeId, current, markdownContent, blockId, match, force, generateUuid } = context;
    const { document } = current;
    const { blocks, mainPartId, rawContentType } = document;
    const locator = parseBlockRangeLocator(context) ?? parseSingleBlockLocator("replace", blockId, match);
    const targets = locator.kind === "range"
      ? resolveBlockRange(blocks, locator, nodeId)
      : [resolveSingleBlockTarget(blocks, locator, nodeId)];
    const targetIndex = targets[0]!.index;
    const { newNodes, pluginParts, addedBlocks } = parseNonEmptyAdocMarkdown({
      markdownContent,
      mainPartId,
      rawContentType,
      startIndex: targetIndex,
      emptyContentMessage: "replace 模式的替换内容不能为空，请提供非空的 Markdown 内容。",
      emptyParsedMessage: "未能从输入内容解析出任何可替换的文字文档块，请检查 Markdown 内容。",
      generateUuid,
    });

    const deleteOps = buildBlockRemovalOperations(document, targets);
    const insertOps: CollabOperationEnvelope[] = newNodes.map((node, i) => ({
      targetId: mainPartId,
      targetType: rawContentType,
      value: { t: 1, p: [targetIndex + i], n: node, v: 1, rt: "body" },
      version: 1,
    }));

    const targetBlocks = targets.map((block) => toBlockPreview(block));
    const { preWriteError, ...opaqueRisk } = planOpaqueRemoval({
      targets, mode: "replace", force, nodeId, baseRevision: current.revision,
    });
    const preservedBlockCount = blocks.length - targets.length;
    const affectedOpaqueBlockCount = opaqueRisk.affectedOpaqueBlocks.length;
    const preservedOpaqueBlockCount = document.opaqueBlockCount - affectedOpaqueBlockCount;

    return buildAdocUpdatePlan({
      mode: "replace",
      bodyOperations: [...deleteOps, ...insertOps],
      pluginParts,
      targetBlocks,
      removedBlocks: targetBlocks,
      addedBlocks,
      preWriteError,
      riskSummary: {
        ...opaqueRisk,
        summary: `从索引 ${targetIndex} 起将 ${targets.length} 个目标块（含 ${affectedOpaqueBlockCount} 个保留块）替换为 ${addedBlocks.length} 个新块，保留其余 ${preservedBlockCount} 个文档块。`,
      },
      readBackBlockLabel: "替换后的新块",
      verifyExtraReadBack({ readBack }) {
        return verifyTargetedBodyReadBack({
          before: document,
          after: readBack.document,
          targets,
          insertion: { startIndex: targetIndex, nodes: newNodes },
        });
      },
      extraData: {
        locator: locator.kind,
        targetIndex,
        preservedBlockCount,
        preservedOpaqueBlockCount,
      },
    });
  },
};
