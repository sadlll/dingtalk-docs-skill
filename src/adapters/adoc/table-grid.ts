import type { JsonMlElement } from "../types.js";
import { isTextSpan, readTextLeaves } from "./inline-text.js";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "./jsonml.js";

export interface PositionedCell {
  node: JsonMlElement;
  rowIndex: number;
  cellIndex: number;
  startColumn: number;
  endColumn: number;
  endRow: number;
}

export type TableMergeModel = "hidden" | "legacy";

export interface TableGrid {
  columnCount: number;
  rows: { node: JsonMlElement; cells: PositionedCell[] }[];
  /**
   * 表格底层合并存储模型：
   * - "hidden": 现代钉钉全矩阵模型（每行物理 tc 数量等于 columnCount，被覆盖格携带 hidden: true）
   * - "legacy": 历史/OOXML 模型（含 vMerge: "continue"、同行被覆盖格省略或尾部零宽空占位 tc）
   */
  model?: TableMergeModel;
}

function spanSize(value: unknown): number | undefined {
  const size = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (size === undefined) return 1;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 1 ? size : undefined;
}

export function isBlankTableCell(cell: JsonMlElement): boolean {
  const [paragraph, ...extraBlocks] = getElementChildren(cell);
  if (extraBlocks.length || !isJsonMlElement(paragraph) || paragraph[0] !== "p") return false;
  const [span, ...extraInlines] = getElementChildren(paragraph);
  if (extraInlines.length || !isTextSpan(span)) return false;
  return readTextLeaves(span)?.every(({ text }) => text === "") === true;
}

function readHiddenMatrixTableGrid(
  rawRows: readonly JsonMlElement[],
  declaredColumnCount: number | undefined,
): TableGrid | undefined {
  let columnCount = declaredColumnCount;
  const occupied = new Map<string, PositionedCell>();
  const rows: TableGrid["rows"] = [];
  let activeOrigins: PositionedCell[] = [];

  for (let rowIndex = 0; rowIndex < rawRows.length; rowIndex += 1) {
    const row = rawRows[rowIndex]!;
    const carried = activeOrigins.filter(({ endRow }) => endRow > rowIndex);
    const rowCells: PositionedCell[] = [...carried];
    let column = 0;

    for (const [cellIndex, cell] of getElementChildren(row).entries()) {
      if (!isJsonMlElement(cell) || cell[0] !== "tc") return undefined;
      const { colSpan, rowSpan, hidden, vMerge } = getElementAttrs(cell);
      if (vMerge !== undefined) return undefined;
      if (hidden !== undefined && typeof hidden !== "boolean") return undefined;
      const width = spanSize(colSpan);
      const height = spanSize(rowSpan);
      if (!width || !height || height > rawRows.length - rowIndex) return undefined;

      const slotKey = `${rowIndex},${column}`;
      if (hidden === true) {
        if (width !== 1 || height !== 1 || !occupied.has(slotKey)) {
          return undefined;
        }
        column += 1;
        continue;
      }

      if (occupied.has(slotKey)) {
        return undefined;
      }
      const endColumn = column + width;
      if (
        !Number.isSafeInteger(endColumn) ||
        (columnCount !== undefined && endColumn > columnCount)
      ) {
        return undefined;
      }

      const positioned: PositionedCell = {
        node: cell,
        rowIndex,
        cellIndex,
        startColumn: column,
        endColumn,
        endRow: rowIndex + height,
      };
      for (let dr = 0; dr < height; dr += 1) {
        for (let dc = 0; dc < width; dc += 1) {
          if (dr === 0 && dc === 0) continue;
          const coveredKey = `${rowIndex + dr},${column + dc}`;
          if (occupied.has(coveredKey)) {
            return undefined;
          }
          occupied.set(coveredKey, positioned);
        }
      }
      rowCells.push(positioned);
      column += 1;
    }

    const establishedColumnCount = columnCount === undefined;
    columnCount ??= column;
    if (column !== columnCount) return undefined;
    if (establishedColumnCount) {
      if (rowCells.some((cell) => cell.endColumn > columnCount!)) {
        return undefined;
      }
      for (const key of occupied.keys()) {
        const occupiedCol = Number(key.slice(key.indexOf(",") + 1));
        if (occupiedCol >= columnCount!) {
          return undefined;
        }
      }
    }
    rowCells.sort((left, right) => left.startColumn - right.startColumn);
    rows.push({ node: row, cells: rowCells });
    activeOrigins = rowCells;
  }

  return rows.length && columnCount ? { rows, columnCount, model: "hidden" } : undefined;
}

/**
 * Maps the regular visible grid to the original JSONML child indices. Returns
 * no grid when the geometry is inconsistent or uses an unsupported structure.
 * Supports both modern full-matrix `hidden: true` merged tables and legacy
 * `vMerge: "continue"` + optional trailing zero-width blank `tc` tables.
 */
export function readVisibleTableGrid(table: JsonMlElement): TableGrid | undefined {
  const { colsWidth, colWidths } = getElementAttrs(table);
  const widths = colsWidth ?? colWidths;
  if (
    widths !== undefined &&
    (!Array.isArray(widths) ||
      !widths.length ||
      widths.some((width) => typeof width !== "number" || !Number.isFinite(width) || width <= 0))
  ) {
    return undefined;
  }

  const rawRowsChildren = getElementChildren(table);
  const rawRows: JsonMlElement[] = [];
  let usesHiddenModel = false;
  let usesVMergeModel = false;

  for (const row of rawRowsChildren) {
    if (!isJsonMlElement(row) || row[0] !== "tr") return undefined;
    rawRows.push(row);
    for (const cell of getElementChildren(row)) {
      if (!isJsonMlElement(cell) || cell[0] !== "tc") return undefined;
      const { hidden, vMerge } = getElementAttrs(cell);
      if (hidden !== undefined) {
        if (typeof hidden !== "boolean") return undefined;
        if (hidden === true) usesHiddenModel = true;
      }
      if (vMerge !== undefined) {
        if (vMerge !== "continue") return undefined;
        usesVMergeModel = true;
      }
    }
  }

  if (rawRows.length === 0) return undefined;
  if (usesHiddenModel && usesVMergeModel) return undefined;
  if (usesHiddenModel) {
    return readHiddenMatrixTableGrid(rawRows, widths?.length);
  }

  let columnCount = widths?.length;
  const rows: TableGrid["rows"] = [];
  let spanning: PositionedCell[] = [];
  let hasLegacyShape = usesVMergeModel;

  for (const [rowIndex, row] of rawRows.entries()) {
    spanning = spanning
      .filter(({ endRow }) => endRow > rowIndex)
      .sort((left, right) => left.startColumn - right.startColumn);
    const cells = [...spanning];
    let column = 0;
    let spanIndex = 0;
    const advancePastSpans = () => {
      while (spanning[spanIndex]?.startColumn === column) {
        column = spanning[spanIndex++]!.endColumn;
      }
    };

    const rawCells = getElementChildren(row);
    for (const [cellIndex, cell] of rawCells.entries()) {
      if (!isJsonMlElement(cell) || cell[0] !== "tc") return undefined;
      const { colSpan, rowSpan, vMerge } = getElementAttrs(cell);
      const width = spanSize(colSpan);
      const height = spanSize(rowSpan);
      if (!width || !height || height > rawRows.length - rowIndex) return undefined;

      if (vMerge === "continue") {
        const covered = spanning[spanIndex++];
        if (covered?.startColumn !== column || covered.endColumn - column !== width || height !== 1) {
          return undefined;
        }
        column = covered.endColumn;
        continue;
      }
      if (vMerge !== undefined) return undefined;

      advancePastSpans();
      // A compacted adoc can retain zero-width blank cells after the declared grid.
      if (widths && column === columnCount && width === 1 && height === 1 && isBlankTableCell(cell)) {
        hasLegacyShape = true;
        continue;
      }
      const endColumn = column + width;
      const nextSpan = spanning[spanIndex];
      if (
        !Number.isSafeInteger(endColumn) ||
        (columnCount !== undefined && endColumn > columnCount) ||
        (nextSpan && endColumn > nextSpan.startColumn)
      ) {
        return undefined;
      }
      if (width > 1 || height > 1) {
        hasLegacyShape = true;
      }
      cells.push({
        node: cell,
        rowIndex,
        cellIndex,
        startColumn: column,
        endColumn,
        endRow: rowIndex + height,
      });
      column = endColumn;
    }

    advancePastSpans();
    columnCount ??= column;
    if (column !== columnCount || spanIndex !== spanning.length) return undefined;
    if (rawCells.length !== columnCount) {
      hasLegacyShape = true;
    }
    rows.push({ node: row, cells });
    spanning = cells;
  }

  return rows.length && columnCount
    ? { rows, columnCount, model: hasLegacyShape ? "legacy" : "hidden" }
    : undefined;
}

/**
 * 按可见行优先、列递增顺序列出所有物理单元格（去重纵向合并跨行延续引用）。
 */
export function listPhysicalTableCells(grid: TableGrid): PositionedCell[] {
  const physicalCells: PositionedCell[] = [];
  for (const [rowIndex, row] of grid.rows.entries()) {
    const rowPhysical = row.cells
      .filter((cell) => cell.rowIndex === rowIndex)
      .sort((left, right) => left.startColumn - right.startColumn);
    physicalCells.push(...rowPhysical);
  }
  return physicalCells;
}

export interface LegacyRowSlot {
  cellIndex: number;
  node: JsonMlElement;
  startColumn: number;
  endColumn: number;
  isVMergeContinue: boolean;
  isTrailingBlank: boolean;
}

/**
 * 为历史 vMerge:"continue" / 尾部零宽空占位表格解析每一行的物理 tc 槽位映射，
 * 供原地合并、拆分与尾部占位清理复用（与 readVisibleTableGrid 共用 spanSize 语义）。
 */
export function readLegacyTableRowSlots(
  table: JsonMlElement,
  columnCount: number,
): LegacyRowSlot[][] {
  const { colsWidth, colWidths } = getElementAttrs(table);
  const hasDeclaredWidths = Array.isArray(colsWidth ?? colWidths);
  const rawRows = getElementChildren(table) as JsonMlElement[];
  const result: LegacyRowSlot[][] = [];
  let spanning: Array<{ startColumn: number; endColumn: number; endRow: number }> = [];

  for (let rowIndex = 0; rowIndex < rawRows.length; rowIndex += 1) {
    spanning = spanning
      .filter((s) => s.endRow > rowIndex)
      .sort((a, b) => a.startColumn - b.startColumn);
    const nextRowSpans = [...spanning];
    const rowSlots: LegacyRowSlot[] = [];
    let column = 0;
    let spanIndex = 0;

    const advancePastSpans = () => {
      while (spanning[spanIndex]?.startColumn === column) {
        column = spanning[spanIndex++]!.endColumn;
      }
    };

    const rawCells = getElementChildren(rawRows[rowIndex]!) as JsonMlElement[];
    for (let cellIndex = 0; cellIndex < rawCells.length; cellIndex += 1) {
      const cell = rawCells[cellIndex]!;
      const attrs = getElementAttrs(cell);
      const width = spanSize(attrs.colSpan) ?? 1;
      const height = spanSize(attrs.rowSpan) ?? 1;

      if (attrs.vMerge === "continue") {
        const covered = spanning[spanIndex++]!;
        rowSlots.push({
          cellIndex,
          node: cell,
          startColumn: covered.startColumn,
          endColumn: covered.endColumn,
          isVMergeContinue: true,
          isTrailingBlank: false,
        });
        column = covered.endColumn;
        continue;
      }

      advancePastSpans();
      if (
        hasDeclaredWidths &&
        column === columnCount &&
        width === 1 &&
        height === 1 &&
        isBlankTableCell(cell)
      ) {
        rowSlots.push({
          cellIndex,
          node: cell,
          startColumn: columnCount,
          endColumn: columnCount,
          isVMergeContinue: false,
          isTrailingBlank: true,
        });
        continue;
      }

      const endColumn = column + width;
      rowSlots.push({
        cellIndex,
        node: cell,
        startColumn: column,
        endColumn,
        isVMergeContinue: false,
        isTrailingBlank: false,
      });
      if (height > 1) {
        nextRowSpans.push({ startColumn: column, endColumn, endRow: rowIndex + height });
      }
      column = endColumn;
    }

    result.push(rowSlots);
    spanning = nextRowSpans;
  }

  return result;
}
