import { isDeepStrictEqual } from "node:util";
import { getElementChildren } from "../../adapters/adoc/jsonml.js";
import { CliError } from "../../cli/errors.js";
import type { CollabOperationEnvelope } from "../../transport/ws-client.js";
import { toBlockPreview, type UpdateModeHandler } from "../update-pipeline.js";
import { buildAdocUpdatePlan, parseNonEmptyAdocMarkdown } from "./shared.js";
import { parseSingleBlockLocator, resolveSingleBlockTarget } from "./target.js";

export const insertUpdateModeHandler: UpdateModeHandler = {
  mode: "insert",

  plan({ nodeId, current, markdownContent, blockId, match, position, generateUuid }) {
    if (position !== "before" && position !== "after") {
      throw new CliError("INVALID_ARGUMENT", "insert 模式必须指定 --position <before|after>。");
    }

    const { body, blocks, parts, mainPartId, rawContentType } = current.document;
    const locator = parseSingleBlockLocator("insert", blockId, match);
    const anchor = resolveSingleBlockTarget(blocks, locator, nodeId);
    const insertIndex = position === "before" ? anchor.index : anchor.index + 1;
    const { newNodes, pluginParts, addedBlocks } = parseNonEmptyAdocMarkdown({
      markdownContent,
      mainPartId,
      rawContentType,
      startIndex: insertIndex,
      emptyContentMessage: "insert 模式的插入内容不能为空，请提供非空的 Markdown 内容。",
      emptyParsedMessage: "未能从输入内容解析出任何可插入的文字文档块，请检查 Markdown 内容。",
      generateUuid,
    });

    const bodyOperations: CollabOperationEnvelope[] = newNodes.map((node, i) => ({
      targetId: mainPartId,
      targetType: rawContentType,
      value: { t: 1, p: [insertIndex + i], n: node, v: 1, rt: "body" },
      version: 1,
    }));

    const existingChildren = getElementChildren(body);
    const insertEndIndex = insertIndex + newNodes.length;

    return buildAdocUpdatePlan({
      mode: "insert",
      bodyOperations,
      pluginParts,
      targetBlocks: [toBlockPreview(anchor)],
      removedBlocks: [],
      addedBlocks,
      riskSummary: {
        level: "low",
        affectsOpaqueBlocks: false,
        affectedOpaqueBlocks: [],
        summary: `在锚点块 ${anchor.blockId} ${position === "before" ? "之前" : "之后"}插入 ${addedBlocks.length} 个新文档块，保留全部既有文档块。`,
      },
      readBackBlockLabel: "插入块",
      verifyExtraReadBack({ readBack }) {
        const readBackChildren = getElementChildren(readBack.document.body);
        const preserved = isDeepStrictEqual(
          readBackChildren.slice(0, insertIndex),
          existingChildren.slice(0, insertIndex),
        ) && isDeepStrictEqual(
          readBackChildren.slice(insertEndIndex),
          existingChildren.slice(insertIndex),
        );
        const reasons: string[] = [];
        if (!preserved) {
          reasons.push("既有文档块的原始 JSONML 或相对于插入区域的位置发生变更");
        }
        if (!isDeepStrictEqual(readBackChildren.slice(insertIndex, insertEndIndex), newNodes)) {
          reasons.push(`插入块在索引 ${insertIndex} 处的内容或顺序与预期不一致`);
        }
        for (const [partId, part] of Object.entries(parts ?? {})) {
          if (partId !== mainPartId && !isDeepStrictEqual(readBack.document.parts?.[partId], part)) {
            reasons.push(`既有插件 part（id=${partId}）发生变更`);
          }
        }

        return {
          reasons,
          extraCheckedBlockIds: blocks.map((block) => block.blockId),
          extraMatchedBlockCount: preserved ? blocks.length : 0,
        };
      },
      extraData: {
        locator: locator.kind,
        position,
        insertStartIndex: insertIndex,
      },
    });
  },
};
