import { isDeepStrictEqual } from "node:util";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "../../adapters/adoc/jsonml.js";
import { extractPlainText } from "../../adapters/adoc/normalize.js";
import { listPhysicalTableCells, readVisibleTableGrid } from "../../adapters/adoc/table-grid.js";
import {
  parseTableMergeSpec,
  planTableMergeUpdates,
  type TableMergeChangeSummary,
} from "../../adapters/adoc/table-merge.js";
import type { JsonMlElement } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import { fingerprintDocumentContent } from "../content-fingerprint.js";
import { toBlockPreview, type UpdateModeHandler } from "../update-pipeline.js";
import type { AffectedOpaqueBlockSummary } from "./opaque-risk.js";
import { verifyTargetedBodyReadBack } from "./targeted-body.js";

/**
 * 表格合并（--mode table-merge，ADR-0009）更新模式处理器：
 * - 支持简单表格与复杂保留块表格的原地合并（排除 sr: true 分栏布局）
 * - 无损合并、concat 与纯文本 keep-top-left 均保持 affectsOpaqueBlocks: false（无需 --force）
 * - 当 keep-top-left 丢弃含图片、公式、批注锚点、脚注或其他保留元素的单元格时，
 *   标记 affectsOpaqueBlocks: true 并经 preWriteError 阻断，要求 --force --yes（同时仍严格校验 --revision）
 * - 写后以覆盖 ack 的压缩快照执行三态核验（verified / pending / WRITE_VERIFICATION_FAILED）
 */

export const tableMergeUpdateModeHandler: UpdateModeHandler = {
  mode: "table-merge",
  plan({ nodeId, current, blockId, match, markdownContent, force, redactText, generateUuid }) {
    if (match !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格合并（--mode table-merge）不支持模糊匹配 --match，请使用 --block-id 精确指定目标表格块。",
        { field: "match" },
      );
    }
    if (!blockId) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格合并（--mode table-merge）需要一个非空 --block-id。",
        { field: "blockId" },
      );
    }

    const spec = parseTableMergeSpec(markdownContent);
    const { document } = current;
    const [block, duplicate] = document.blocks.filter(({ raw }) => {
      const { uuid } = getElementAttrs(raw);
      return typeof uuid === "string" && uuid.trim() === blockId;
    });

    if (!block) {
      throw new CliError("TARGET_NOT_FOUND", `未找到文档块 ${blockId}。`, { blockId });
    }
    if (duplicate) {
      throw new CliError("AMBIGUOUS_MATCH", `文档块 ID ${blockId} 命中多个目标。`, {
        blockId,
      });
    }

    const planned = planTableMergeUpdates({
      table: block.raw,
      blockIndex: block.index,
      spec,
      parts: document.parts,
      extractPlainText,
      redactText,
      generateUuid,
    });

    const expectedBody = document.body.slice() as JsonMlElement;
    const firstChildIndex = expectedBody.length - getElementChildren(expectedBody).length;
    expectedBody[firstChildIndex + block.index] = planned.expectedTable;
    const expectedContentFingerprint = fingerprintDocumentContent({
      ...document,
      body: expectedBody,
    });

    const tableMergeChange: TableMergeChangeSummary = {
      blockId,
      rowCount: planned.rowCount,
      columnCount: planned.columnCount,
      ruleCount: planned.ruleCount,
      appliedRuleCount: planned.appliedRuleCount,
      noOpRuleCount: planned.noOpRuleCount,
      droppedCellCount: planned.droppedCellCount,
      droppedCells: planned.droppedCells,
      warnings: planned.warnings,
      noOp: planned.noOp,
      rules: planned.rules,
      expectedContentFingerprint,
    };

    const opaqueDroppedCells = planned.noOp
      ? []
      : planned.droppedCells.filter((cell) => cell.hasOpaqueContent);
    const affectsOpaqueBlocks = opaqueDroppedCells.length > 0;

    const affectedOpaqueBlocks: AffectedOpaqueBlockSummary[] = opaqueDroppedCells.map((cell) => {
      const opaqueType = cell.opaqueTypes?.[0] ?? "opaque";
      const reason = cell.opaqueReasons?.join(",") ?? "table_cell_opaque";
      const preview = cell.textPreview ? ` · ${cell.textPreview}` : "";
      return {
        blockId: block.blockId,
        type: opaqueType,
        index: block.index,
        reason,
        subtype: "table_cell_opaque",
        summary: `单元格 (${cell.row}, ${cell.column}) 含受保护保留元素（${(cell.opaqueTypes ?? [opaqueType]).join("/")}）${preview}`,
      };
    });

    const preWriteError =
      affectsOpaqueBlocks && !force
        ? new CliError(
            "OPAQUE_BLOCK_PROTECTED",
            `table-merge 模式的 keep-top-left 策略将丢弃 ${opaqueDroppedCells.length} 个含保留元素（图片/公式/批注/脚注等）的单元格：${opaqueDroppedCells.map((c) => `(${c.row}, ${c.column})`).join("、")}。请改用 contentPolicy="concat" 无损保留，或先用 --dry-run 核对后传入 --force --yes。`,
            {
              nodeId,
              mode: "table-merge",
              baseRevision: current.revision,
              blockId,
              affectedOpaqueBlocks,
              droppedCells: opaqueDroppedCells,
            },
          )
        : undefined;

    const appliedMergeCount = planned.rules.filter(
      (rule) => rule.action === "merge" && rule.changed,
    ).length;
    const appliedSplitCount = planned.rules.filter(
      (rule) => rule.action === "split" && rule.changed,
    ).length;
    const droppedNote =
      planned.droppedCellCount > 0
        ? `（keep-top-left 将丢弃 ${planned.droppedCellCount} 个非空单元格内容）`
        : "";
    const riskSummaryText = planned.noOp
      ? "目标表格合并结构已与预期一致，无需写入变更。"
      : affectsOpaqueBlocks
        ? appliedSplitCount > 0
          ? `原地编排表格 ${planned.appliedRuleCount} 条合并/拆分规则（拆分 ${appliedSplitCount} 组、合并 ${appliedMergeCount} 组），其中 keep-top-left 将丢弃 ${opaqueDroppedCells.length} 个含保留元素的单元格，需 --force --yes 确认。`
          : `原地合并表格 ${appliedMergeCount} 组区域，其中 keep-top-left 将丢弃 ${opaqueDroppedCells.length} 个含保留元素的单元格，需 --force --yes 确认。`
        : appliedSplitCount > 0 && appliedMergeCount === 0
          ? `原地拆分既有表格的 ${appliedSplitCount} 个合并单元格为 1×1，保留未触及单元格与非主文档部件。`
          : appliedSplitCount > 0
            ? `原地编排既有表格的 ${planned.appliedRuleCount} 条合并/拆分规则（拆分 ${appliedSplitCount} 组、合并 ${appliedMergeCount} 组）${droppedNote}，保留未触及单元格与非主文档部件。`
            : `原地合并既有表格的 ${appliedMergeCount} 组区域${droppedNote}，保留未触及单元格与非主文档部件。`;

    const expectedGrid = readVisibleTableGrid(planned.expectedTable);
    const expectedPhysicalCells = expectedGrid ? listPhysicalTableCells(expectedGrid) : [];

    return {
      mode: "table-merge",
      noOp: planned.noOp,
      operations: planned.operations.map((value) => ({
        targetId: document.mainPartId,
        targetType: document.rawContentType,
        value,
        version: 1,
      })),
      targetBlocks: [toBlockPreview(block)],
      addedBlocks: [],
      riskSummary: {
        level: affectsOpaqueBlocks ? "high" : "low",
        affectsOpaqueBlocks,
        affectedOpaqueBlocks,
        summary: riskSummaryText,
      },
      ...(preWriteError ? { preWriteError } : {}),
      extraData: {
        tableMergeChange,
      },
      verifyReadBack(readBack) {
        const { reasons, extraCheckedBlockIds, extraMatchedBlockCount } =
          verifyTargetedBodyReadBack({
            before: document,
            after: readBack.document,
            targets: [block],
            insertion: { startIndex: block.index, nodes: [planned.expectedTable] },
            preserveParts: "all",
          });

        const readBackTable = getElementChildren(readBack.document.body)[block.index];
        if (isJsonMlElement(readBackTable) && readBackTable[0] === "table") {
          const readBackGrid = readVisibleTableGrid(readBackTable);
          if (!readBackGrid) {
            reasons.push("回读目标表格的可见网格结构异常");
          } else {
            const actualPhysicalCells = listPhysicalTableCells(readBackGrid);
            const expectedSpans = expectedPhysicalCells.map((cell) => ({
              row: cell.rowIndex + 1,
              column: cell.startColumn + 1,
              rowSpan: cell.endRow - cell.rowIndex,
              colSpan: cell.endColumn - cell.startColumn,
            }));
            const actualSpans = actualPhysicalCells.map((cell) => ({
              row: cell.rowIndex + 1,
              column: cell.startColumn + 1,
              rowSpan: cell.endRow - cell.rowIndex,
              colSpan: cell.endColumn - cell.startColumn,
            }));
            if (!isDeepStrictEqual(actualSpans, expectedSpans)) {
              reasons.push(
                `回读目标表格的合并单元格网格跨度不匹配（预期 ${expectedSpans.length} 个物理格，实际 ${actualSpans.length} 个物理格）`,
              );
            }
          }
        }

        if (
          reasons.length === 0 &&
          fingerprintDocumentContent(readBack.document) !== expectedContentFingerprint
        ) {
          reasons.push("回读的完整正文或非主文档部件与预期指纹不匹配");
        }

        const targetMatches = isDeepStrictEqual(readBackTable, planned.expectedTable);
        return {
          ok: reasons.length === 0,
          checkedBlockIds: [blockId, ...(extraCheckedBlockIds ?? [])],
          matchedBlockCount: Number(targetMatches) + (extraMatchedBlockCount ?? 0),
          reasons,
        };
      },
    };
  },
};
