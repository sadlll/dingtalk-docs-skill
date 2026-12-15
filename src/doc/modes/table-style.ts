import { isDeepStrictEqual } from "node:util";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "../../adapters/adoc/jsonml.js";
import { extractPlainText } from "../../adapters/adoc/normalize.js";
import { readVisibleTableGrid } from "../../adapters/adoc/table-grid.js";
import {
  readCellBackgroundColor,
  readCellTextColorSummary,
} from "../../adapters/adoc/table-metadata.js";
import {
  parseTableStyleSpec,
  planTableStyleUpdates,
  type TableStyleChangeSummary,
} from "../../adapters/adoc/table-style.js";
import type { JsonMlElement } from "../../adapters/types.js";
import { CliError } from "../../cli/errors.js";
import { fingerprintDocumentContent } from "../content-fingerprint.js";
import { toBlockPreview, type UpdateModeHandler } from "../update-pipeline.js";
import { verifyTargetedBodyReadBack } from "./targeted-body.js";

/**
 * 表格着色（--mode table-style）更新模式处理器：
 * 保持复杂内容保真（affectsOpaqueBlocks: false），基于 1-based 可见网格执行原地属性更新与压缩快照回读核验。
 */

export const tableStyleUpdateModeHandler: UpdateModeHandler = {
  mode: "table-style",
  plan({ current, blockId, match, markdownContent, redactText }) {
    if (match !== undefined) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格着色（--mode table-style）不支持模糊匹配 --match，请使用 --block-id 精确指定目标表格块。",
        { field: "match" },
      );
    }
    if (!blockId) {
      throw new CliError(
        "INVALID_ARGUMENT",
        "表格着色（--mode table-style）需要一个非空 --block-id。",
        { field: "blockId" },
      );
    }

    const spec = parseTableStyleSpec(markdownContent);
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

    const planned = planTableStyleUpdates({
      table: block.raw,
      blockIndex: block.index,
      spec,
      parts: document.parts,
      extractPlainText,
      redactText,
    });

    const expectedBody = document.body.slice() as JsonMlElement;
    const firstChildIndex = expectedBody.length - getElementChildren(expectedBody).length;
    expectedBody[firstChildIndex + block.index] = planned.expectedTable;
    const expectedContentFingerprint = fingerprintDocumentContent({
      ...document,
      body: expectedBody,
    });

    const tableStyleChange: TableStyleChangeSummary = {
      blockId,
      rowCount: planned.rowCount,
      columnCount: planned.columnCount,
      ruleCount: planned.ruleCount,
      targetedCellCount: planned.targetedCellCount,
      changedCellCount: planned.changedCellCount,
      skippedTextColorCellCount: planned.skippedTextColorCellCount,
      warnings: planned.warnings,
      noOp: planned.noOp,
      affectedCells: planned.affectedCells,
      expectedContentFingerprint,
    };

    const skippedNote =
      planned.skippedTextColorCellCount > 0
        ? `（另有 ${planned.skippedTextColorCellCount} 个空单元格跳过文字颜色操作）`
        : "";
    const noOpSummary =
      planned.skippedTextColorCellCount > 0
        ? `目标表格单元格无实际样式变更（已跳过 ${planned.skippedTextColorCellCount} 个空单元格的文字颜色操作），无需写入变更。`
        : "目标表格单元格样式已与预期一致，无需写入变更。";

    return {
      mode: "table-style",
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
        level: "low",
        affectsOpaqueBlocks: false,
        affectedOpaqueBlocks: [],
        summary: planned.noOp
          ? noOpSummary
          : `原地更新既有表格的 ${planned.changedCellCount} 个单元格样式${skippedNote}，完整保留表格结构与格内富文本内容。`,
      },
      extraData: {
        tableStyleChange,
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
            for (const cellChange of planned.affectedCells) {
              const row = readBackGrid.rows[cellChange.row - 1];
              const hit = row?.cells.find(
                (cell) =>
                  cell.rowIndex === cellChange.row - 1 &&
                  cell.startColumn === cellChange.column - 1,
              );
              const actualBg = hit ? readCellBackgroundColor(getElementAttrs(hit.node)) : null;
              if (actualBg !== cellChange.afterBackground) {
                reasons.push(
                  `单元格 (${cellChange.row}, ${cellChange.column}) 回读底色不匹配：预期 ${cellChange.afterBackground ?? "无底色"}，实际 ${actualBg ?? "无底色"}`,
                );
              }
              const actualTextSummary = hit
                ? readCellTextColorSummary(hit.node)
                : {
                    textColor: null,
                    textColors: [],
                    hasMixedTextColors: false,
                    hasCustomTextColor: false,
                  };
              if (
                actualTextSummary.textColor !== cellChange.after.textColor ||
                actualTextSummary.hasMixedTextColors !== cellChange.after.hasMixedTextColors ||
                !isDeepStrictEqual(actualTextSummary.textColors, cellChange.after.textColors)
              ) {
                const expectedLabel =
                  cellChange.after.textColor ??
                  (cellChange.after.textColors.length > 0
                    ? cellChange.after.textColors.join("/")
                    : "默认文字色");
                const actualLabel =
                  actualTextSummary.textColor ??
                  (actualTextSummary.textColors.length > 0
                    ? actualTextSummary.textColors.join("/")
                    : "默认文字色");
                reasons.push(
                  `单元格 (${cellChange.row}, ${cellChange.column}) 回读文字颜色不匹配：预期 ${expectedLabel}，实际 ${actualLabel}`,
                );
              }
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
