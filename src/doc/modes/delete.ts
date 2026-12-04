import { CliError } from "../../cli/errors.js";
import { toBlockPreview, type UpdateModeHandler } from "../update-pipeline.js";
import { planOpaqueRemoval } from "./opaque-risk.js";
import { buildAdocUpdatePlan } from "./shared.js";
import { parseDeleteLocator, resolveDeleteTargets } from "./target.js";
import { buildBlockRemovalOperations, verifyTargetedBodyReadBack } from "./targeted-body.js";

export const deleteUpdateModeHandler: UpdateModeHandler = {
  mode: "delete",

  plan(context) {
    const { nodeId, current, force, markdownContent, position } = context;
    if (markdownContent !== "") {
      throw new CliError("INVALID_ARGUMENT", "delete 模式不接受 Markdown 内容。");
    }
    if (position !== undefined) {
      throw new CliError("INVALID_ARGUMENT", "参数 --position 仅适用于 insert 模式。");
    }
    const { document, revision } = current;
    const locator = parseDeleteLocator(context);
    const targets = resolveDeleteTargets(document.blocks, locator, nodeId);
    const preservedBlockCount = document.blocks.length - targets.length;
    if (preservedBlockCount <= 0) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "delete 模式要求至少保留 1 个顶层文档块。整篇替换请使用 --mode overwrite。",
      );
    }

    const removedBlocks = targets.map((block) => toBlockPreview(block));
    const { preWriteError, ...opaqueRisk } = planOpaqueRemoval({
      targets, mode: "delete", force, nodeId, baseRevision: revision,
    });
    const affectedOpaqueBlockCount = opaqueRisk.affectedOpaqueBlocks.length;
    const preservedOpaqueBlockCount = document.opaqueBlockCount - affectedOpaqueBlockCount;

    return buildAdocUpdatePlan({
      mode: "delete",
      bodyOperations: buildBlockRemovalOperations(document, targets),
      pluginParts: [],
      targetBlocks: removedBlocks,
      removedBlocks,
      addedBlocks: [],
      preWriteError,
      riskSummary: {
        ...opaqueRisk,
        summary: `删除 ${targets.length} 个目标块（含 ${affectedOpaqueBlockCount} 个保留块），保留其余 ${preservedBlockCount} 个文档块。`,
      },
      readBackBlockLabel: "新增块",
      verifyExtraReadBack({ readBack }) {
        return verifyTargetedBodyReadBack({ before: document, after: readBack.document, targets });
      },
      extraData: {
        locator: locator.kind,
        preservedBlockCount,
        preservedOpaqueBlockCount,
      },
    });
  },
};
