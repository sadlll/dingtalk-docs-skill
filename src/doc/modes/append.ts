import { getElementChildren } from "../../adapters/adoc/normalize.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import type {
  UpdateModeHandler,
  UpdatePlan,
  UpdatePlanContext,
} from "../update-pipeline.js";
import {
  combineBodyAndPluginOperations,
  parseNonEmptyAdocMarkdown,
  verifyAddedBlocksInReadBack,
  verifyPluginPartsInReadBack,
} from "./shared.js";

/**
 * 末尾追加更新模式（--mode append）：
 * 在文字文档（adoc）当前末尾索引之后依次执行 t=1 插入新文档块，
 * 绝不修改或删除任何既有文档块与保留块（Opaque Block）。
 */
export const appendUpdateModeHandler: UpdateModeHandler = {
  mode: "append",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { current, markdownContent, generateUuid } = context;

    // root 子节点数量决定末尾插入的 0-based 起始索引
    const existingChildCount = getElementChildren(current.document.body).length;
    const { newNodes, pluginParts, addedBlocks } = parseNonEmptyAdocMarkdown({
      markdownContent,
      mainPartId: current.document.mainPartId,
      rawContentType: current.document.rawContentType,
      startIndex: existingChildCount,
      emptyContentMessage:
        "append 模式的更新内容不能为空，请提供非空的 Markdown 内容。",
      emptyParsedMessage:
        "未能从输入内容解析出任何可追加的文字文档块，请检查 Markdown 内容。",
      generateUuid,
    });

    const bodyOperations: CollabOperationEnvelope[] = newNodes.map(
      (node, i) => ({
        targetId: current.document.mainPartId,
        targetType: current.document.rawContentType,
        value: {
          t: 1,
          p: [existingChildCount + i],
          n: node,
          v: 1,
          rt: "body",
        },
        version: 1,
      }),
    );

    const operations = combineBodyAndPluginOperations(
      bodyOperations,
      pluginParts,
    );

    return {
      mode: "append",
      operations,
      targetBlocks: [],
      addedBlocks,
      riskSummary: {
        level: "low",
        affectsOpaqueBlocks: false,
        affectedOpaqueBlocks: [],
        summary: `仅在文档末尾（索引 ${existingChildCount} 起）追加 ${addedBlocks.length} 个新文档块，不改动或删除任何已有文档块及保留块。`,
      },
      verifyReadBack(readBack) {
        const checkedBlockIds = addedBlocks.map((b) => b.blockId);
        const verified = verifyAddedBlocksInReadBack({
          readBackBlocks: readBack.document.blocks,
          addedBlocks,
          blockLabel: "新增块",
        });
        const pluginReasons = verifyPluginPartsInReadBack({
          readBackParts: readBack.document.parts,
          expectedPluginParts: pluginParts,
        });
        const reasons = [...verified.reasons, ...pluginReasons];

        return {
          ok:
            reasons.length === 0 &&
            verified.matchedBlockCount === addedBlocks.length,
          checkedBlockIds,
          matchedBlockCount: verified.matchedBlockCount,
          reasons,
        };
      },
      extraData: {
        insertStartIndex: existingChildCount,
      },
    };
  },
};
