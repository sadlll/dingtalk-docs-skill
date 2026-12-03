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
} from "../update-pipeline.js";
import { toBlockPreview } from "../update-pipeline.js";

/**
 * 末尾追加更新模式（--mode append）：
 * 在文字文档（adoc）当前末尾索引之后依次执行 t=1 插入新文档块，
 * 绝不修改或删除任何既有文档块与保留块（Opaque Block）。
 */
export const appendUpdateModeHandler: UpdateModeHandler = {
  mode: "append",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { current, markdownContent, generateUuid } = context;

    if (markdownContent.trim().length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "append 模式的更新内容不能为空，请提供非空的 Markdown 内容。",
      );
    }

    const newNodes = markdownToAdocBlocks(markdownContent, { generateUuid });
    if (newNodes.length === 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "未能从输入内容解析出任何可追加的文字文档块，请检查 Markdown 内容。",
      );
    }

    // root 子节点数量决定末尾插入的 0-based 起始索引
    const existingChildCount = getElementChildren(current.document.body).length;
    const normalizedNew = normalizeAdocBody(["root", { sectPr: {} }, ...newNodes], {
      mainPartId: current.document.mainPartId,
      rawContentType: current.document.rawContentType,
    });

    const operations: CollabOperationEnvelope[] = newNodes.map((node, i) => ({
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
    }));

    const addedBlocks = normalizedNew.blocks.map((blk, i) =>
      toBlockPreview(blk, existingChildCount + i),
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
        const readBackById = new Map(
          readBack.document.blocks.map((blk) => [blk.blockId, blk]),
        );
        const reasons: string[] = [];
        const checkedBlockIds = addedBlocks.map((b) => b.blockId);
        let matchedBlockCount = 0;
        let prevIndex = -1;

        for (const expected of addedBlocks) {
          const found = readBackById.get(expected.blockId);
          if (!found) {
            reasons.push(`未在回读文档中找到新增块 uuid=${expected.blockId}`);
            continue;
          }
          if (found.text !== expected.text) {
            reasons.push(
              `新增块 uuid=${expected.blockId} 文本内容不匹配（预期 "${expected.text}"，实际 "${found.text}"）`,
            );
            continue;
          }
          if (found.type !== expected.type) {
            reasons.push(
              `新增块 uuid=${expected.blockId} 类型不匹配（预期 ${expected.type}，实际 ${found.type}）`,
            );
            continue;
          }
          if (found.index <= prevIndex) {
            reasons.push(`新增块 uuid=${expected.blockId} 顺序与预期不一致`);
            continue;
          }
          prevIndex = found.index;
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
        insertStartIndex: existingChildCount,
      },
    };
  },
};
