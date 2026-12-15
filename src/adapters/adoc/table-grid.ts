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

export interface TableGrid {
  columnCount: number;
  rows: { node: JsonMlElement; cells: PositionedCell[] }[];
}

function spanSize(value: unknown): number | undefined {
  const size = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (size === undefined) return 1;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 1 ? size : undefined;
}

function isBlankCell(cell: JsonMlElement): boolean {
  const [paragraph, ...extraBlocks] = getElementChildren(cell);
  if (extraBlocks.length || !isJsonMlElement(paragraph) || paragraph[0] !== "p") return false;
  const [span, ...extraInlines] = getElementChildren(paragraph);
  if (extraInlines.length || !isTextSpan(span)) return false;
  return readTextLeaves(span)?.every(({ text }) => text === "") === true;
}

/**
 * Maps the regular visible grid to the original JSONML child indices. Returns
 * no grid when the geometry is inconsistent or uses an unsupported structure.
 */
export function readVisibleTableGrid(table: JsonMlElement): TableGrid | undefined {
  const { colsWidth, colWidths } = getElementAttrs(table);
  const widths = colsWidth ?? colWidths;
  if (widths !== undefined && (!Array.isArray(widths) || !widths.length ||
    widths.some((width) => typeof width !== "number" || !Number.isFinite(width) || width <= 0))) {
    return undefined;
  }
  let columnCount = widths?.length;
  const rawRows = getElementChildren(table);
  const rows: TableGrid["rows"] = [];
  let spanning: PositionedCell[] = [];

  for (const [rowIndex, row] of rawRows.entries()) {
    if (!isJsonMlElement(row) || row[0] !== "tr") return undefined;
    spanning = spanning.filter(({ endRow }) => endRow > rowIndex)
      .sort((left, right) => left.startColumn - right.startColumn);
    const cells = [...spanning];
    let column = 0;
    let spanIndex = 0;
    const advancePastSpans = () => {
      while (spanning[spanIndex]?.startColumn === column) {
        column = spanning[spanIndex++]!.endColumn;
      }
    };

    for (const [cellIndex, cell] of getElementChildren(row).entries()) {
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
      if (widths && column === columnCount && width === 1 && height === 1 && isBlankCell(cell)) continue;
      const endColumn = column + width;
      const nextSpan = spanning[spanIndex];
      if (!Number.isSafeInteger(endColumn) ||
        (columnCount !== undefined && endColumn > columnCount) ||
        (nextSpan && endColumn > nextSpan.startColumn)) {
        return undefined;
      }
      cells.push({ node: cell, rowIndex, cellIndex, startColumn: column, endColumn, endRow: rowIndex + height });
      column = endColumn;
    }

    advancePastSpans();
    columnCount ??= column;
    if (column !== columnCount || spanIndex !== spanning.length) return undefined;
    rows.push({ node: row, cells });
    spanning = cells;
  }

  return rows.length && columnCount ? { rows, columnCount } : undefined;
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
