import { CliError } from "../../cli/errors.js";
import type { PositionedCell } from "./table-grid.js";

/**
 * 表格声明式规则（--mode table-style / --mode table-merge）共享参数校验与冲突单元格格式化工具。
 */

export interface TableConflictCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
}

export function invalidTableRule(
  errorPrefix: string,
  message: string,
  field: string,
  extraDetails?: Record<string, unknown>,
): never {
  throw new CliError("INVALID_ARGUMENT", `${errorPrefix}：${message}`, {
    field,
    ...(extraDetails ?? {}),
  });
}

export function rejectUnknownTableRuleKeys(
  errorPrefix: string,
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const field = prefix ? `${prefix}.${key}` : key;
      invalidTableRule(errorPrefix, `存在不支持的字段 "${field}"。`, field);
    }
  }
}

export function requirePositiveTableRuleInt(
  errorPrefix: string,
  value: unknown,
  field: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalidTableRule(errorPrefix, `字段 "${field}" 必须为从 1 开始的正整数。`, field);
  }
  return value;
}

export function toTableConflictCell(cell: PositionedCell): TableConflictCell {
  return {
    row: cell.rowIndex + 1,
    column: cell.startColumn + 1,
    rowSpan: cell.endRow - cell.rowIndex,
    colSpan: cell.endColumn - cell.startColumn,
  };
}

export function formatTableConflictCellList(
  conflicts: readonly TableConflictCell[],
): string {
  return conflicts
    .map((c) => `(${c.row}, ${c.column})（跨度 ${c.rowSpan}行×${c.colSpan}列）`)
    .join("、");
}
