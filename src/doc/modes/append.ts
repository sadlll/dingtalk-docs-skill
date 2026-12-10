import { FLOWCHART_PLUGIN_TYPE } from "../../adapters/adoc/flowchart.js";
import { getElementChildren } from "../../adapters/adoc/jsonml.js";
import { MINDMAP_PLUGIN_TYPE } from "../../adapters/adoc/mindmap.js";
import { ROADMAP_PLUGIN_TYPE } from "../../adapters/adoc/roadmap.js";
import type {
  UpdateModeHandler,
  UpdatePlan,
  UpdatePlanContext,
} from "../update-pipeline.js";
import {
  buildAdocUpdatePlan,
  buildBlockInsertionOperations,
  parseModeMarkdown,
} from "./shared.js";
import { verifyTargetedBodyReadBack } from "./targeted-body.js";

/**
 * 末尾追加更新模式（--mode append）：
 * 在文字文档（adoc）当前末尾索引之后依次执行 t=1 插入新文档块，
 * 绝不修改或删除任何既有文档块与保留块（Opaque Block）。
 */
export const appendUpdateModeHandler: UpdateModeHandler = {
  mode: "append",

  plan(context: UpdatePlanContext): UpdatePlan {
    const { current } = context;

    // root 子节点数量决定末尾插入的 0-based 起始索引
    const existingChildCount = getElementChildren(current.document.body).length;
    const { newNodes, pluginParts, pendingImages, addedBlocks } = parseModeMarkdown(
      context,
      {
        startIndex: existingChildCount,
        emptyContentMessage:
          "append 模式的更新内容不能为空，请提供非空的 Markdown 内容。",
        emptyParsedMessage:
          "未能从输入内容解析出任何可追加的文字文档块，请检查 Markdown 内容。",
      },
    );

    const bodyOperations = buildBlockInsertionOperations(current.document, newNodes, existingChildCount);
    const hasFlowchart = pluginParts.some(({ partType }) => partType === FLOWCHART_PLUGIN_TYPE);
    const verifyPreservedBlocks = hasFlowchart || pluginParts.some(({ partType }) =>
      partType === MINDMAP_PLUGIN_TYPE || partType === ROADMAP_PLUGIN_TYPE,
    );

    return buildAdocUpdatePlan({
      mode: "append",
      bodyOperations,
      pluginParts,
      pendingImages,
      targetBlocks: [],
      addedBlocks,
      riskSummary: {
        level: "low",
        affectsOpaqueBlocks: false,
        affectedOpaqueBlocks: [],
        summary: `仅在文档末尾（索引 ${existingChildCount} 起）追加 ${addedBlocks.length} 个新文档块，不改动或删除任何已有文档块及保留块。`,
      },
      readBackBlockLabel: "新增块",
      ...(verifyPreservedBlocks ? {
        verifyExtraReadBack: ({ readBack }) => verifyTargetedBodyReadBack({
          before: current.document,
          after: readBack.document,
          targets: [],
          insertion: { startIndex: existingChildCount, nodes: newNodes },
          preserveParts: hasFlowchart ? "outsideTargets" : undefined,
        }),
      } : {}),
      extraData: {
        insertStartIndex: existingChildCount,
      },
    });
  },
};
