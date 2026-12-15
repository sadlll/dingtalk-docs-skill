import { CliError } from "../../cli/errors.js";
import type { DeltaOperationValue } from "../../doc/delta-folder.js";
import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement } from "../types.js";
import { applyTextSpanMarkDelta, isTextSpan, readTextLeaves } from "./inline-text.js";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "./jsonml.js";
import { readVisibleTableGrid, type PositionedCell } from "./table-grid.js";
import {
  formatCellTextPreview,
  isCellBackgroundAttrKey,
  readCellBackgroundColor,
  readCellTextColorSummary,
  type ReadTableMetadataOptions,
} from "./table-metadata.js";

/**
 * 原地表格着色（--mode table-style）协议常量、声明式规则校验与原地属性变更规划器。
 *
 * - 语义色板对齐 #50 实测钉钉原生色卡（docs/adoc-jsonml-schema.md §8.3）
 * - 支持单格（cell）、整行（row）、整列（column）与矩形区间（range）四种 1-based 可见网格目标
 * - 严格阻断合并单元格非左上角点选与选区部分横穿合并单元格（零静默扩散）
 * - 生成经 #50 压缩验证的 t=9（pr.data / ppr.data + ppr.type="table-cell"）底色操作与 t=0 / t=5 文字颜色标记操作
 */

export const TABLE_STYLE_SEMANTIC_COLORS = {
  gray: { background: "#F5F6F7", textColor: "#646568" },
  blue: { background: "#E8F2FE", textColor: "#1564DC" },
  green: { background: "#ECF9F0", textColor: "#0F7B6C" },
  yellow: { background: "#FFF3CE", textColor: "#7F6100" },
  orange: { background: "#FEF6E9", textColor: "#C65A14" },
  red: { background: "#FEF3F3", textColor: "#BB2626" },
  purple: { background: "#F0EBF7", textColor: "#6940A5" },
} as const;

export type TableStyleSemanticColor = keyof typeof TABLE_STYLE_SEMANTIC_COLORS;
export type TableStyleColorDimension = "background" | "textColor";

export type TableStyleColorAction =
  | { kind: "set"; hex: string; input: string }
  | { kind: "clear" };

export type TableStyleRuleTarget =
  | { kind: "cell"; row: number; column: number }
  | { kind: "row"; row: number }
  | { kind: "column"; column: number }
  | {
      kind: "range";
      startRow: number;
      endRow: number;
      startColumn: number;
      endColumn: number;
    };

export interface ParsedTableStyleRule {
  index: number;
  target: TableStyleRuleTarget;
  background?: TableStyleColorAction;
  textColor?: TableStyleColorAction;
}

export interface ParsedTableStyleSpec {
  rules: ParsedTableStyleRule[];
}

export interface TableStyleConflictCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
}

export interface TableStyleCellChangePreview {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
  cellId?: string;
  textPreview: string;
  changed: boolean;
  before: {
    background: string | null;
    textColor: string | null;
    textColors: string[];
    hasMixedTextColors: boolean;
  };
  after: {
    background: string | null;
    textColor: string | null;
    textColors: string[];
    hasMixedTextColors: boolean;
  };
  beforeBackground: string | null;
  afterBackground: string | null;
  beforeTextColor: string | null;
  afterTextColor: string | null;
  skippedTextColor?: boolean;
  skippedTextColorReason?: string;
}

export interface TableStyleChangeSummary {
  blockId: string;
  rowCount: number;
  columnCount: number;
  ruleCount: number;
  targetedCellCount: number;
  changedCellCount: number;
  skippedTextColorCellCount: number;
  warnings: string[];
  noOp: boolean;
  affectedCells: TableStyleCellChangePreview[];
  expectedContentFingerprint: string;
}

export interface PlanTableStyleResult {
  rowCount: number;
  columnCount: number;
  ruleCount: number;
  targetedCellCount: number;
  changedCellCount: number;
  skippedTextColorCellCount: number;
  warnings: string[];
  noOp: boolean;
  affectedCells: TableStyleCellChangePreview[];
  operations: DeltaOperationValue[];
  expectedTable: JsonMlElement;
}

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const TARGET_KEYS = ["cell", "row", "column", "range"] as const;
const ALLOWED_TOP_LEVEL_KEYS = new Set(["rules"]);
const ALLOWED_RULE_KEYS = new Set(["cell", "row", "column", "range", "background", "textColor"]);
const ALLOWED_CELL_KEYS = new Set(["row", "column"]);
const ALLOWED_RANGE_KEYS = new Set(["startRow", "endRow", "startColumn", "endColumn"]);
const SKIPPED_TEXT_COLOR_TAGS = new Set(["tag", "br", "img", "card"]);
const SEMANTIC_COLOR_NAMES = Object.keys(TABLE_STYLE_SEMANTIC_COLORS);

function invalidRule(
  message: string,
  field: string,
  extraDetails?: Record<string, unknown>,
): never {
  throw new CliError("INVALID_ARGUMENT", `表格着色规则校验失败：${message}`, {
    field,
    ...(extraDetails ?? {}),
  });
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const field = prefix ? `${prefix}.${key}` : key;
      invalidRule(`存在不支持的字段 "${field}"。`, field);
    }
  }
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalidRule(`字段 "${field}" 必须为从 1 开始的正整数。`, field);
  }
  return value;
}

export function resolveTableStyleColorValue(
  rawValue: unknown,
  dimension: TableStyleColorDimension,
  field: string,
): TableStyleColorAction {
  if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
    invalidRule(
      `字段 "${field}" 必须为非空颜色字符串（语义色名：${SEMANTIC_COLOR_NAMES.join(" / ")}、#RRGGBB 或 "none" 清除）。`,
      field,
    );
  }
  const trimmed = rawValue.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "none") {
    return { kind: "clear" };
  }
  if (Object.hasOwn(TABLE_STYLE_SEMANTIC_COLORS, lower)) {
    const semanticKey = lower as TableStyleSemanticColor;
    return {
      kind: "set",
      hex: TABLE_STYLE_SEMANTIC_COLORS[semanticKey][dimension],
      input: trimmed,
    };
  }
  if (HEX_COLOR_RE.test(trimmed)) {
    return {
      kind: "set",
      hex: trimmed.toUpperCase(),
      input: trimmed,
    };
  }
  invalidRule(
    `字段 "${field}" 的色值 "${trimmed}" 无效。支持语义色名（${SEMANTIC_COLOR_NAMES.join(" / ")}）、#RRGGBB 十六进制色值或 "none"。`,
    field,
  );
}

function parseRuleTarget(
  entry: Record<string, unknown>,
  rulePath: string,
): TableStyleRuleTarget {
  const presentTargetKeys = TARGET_KEYS.filter((key) => entry[key] !== undefined);
  if (presentTargetKeys.length === 0) {
    invalidRule(
      `规则 "${rulePath}" 缺少目标定位字段，需且仅需指定 cell、row、column、range 之一。`,
      rulePath,
    );
  }
  if (presentTargetKeys.length > 1) {
    invalidRule(
      `规则 "${rulePath}" 的目标定位字段互斥，不能同时指定 ${presentTargetKeys.join("、")}。`,
      rulePath,
      { conflictingTargetFields: presentTargetKeys },
    );
  }

  const targetKey = presentTargetKeys[0]!;
  const targetField = `${rulePath}.${targetKey}`;
  const rawTarget = entry[targetKey];

  if (targetKey === "row") {
    return { kind: "row", row: requirePositiveInt(rawTarget, targetField) };
  }
  if (targetKey === "column") {
    return { kind: "column", column: requirePositiveInt(rawTarget, targetField) };
  }
  if (targetKey === "cell") {
    if (!isPlainObject(rawTarget)) {
      invalidRule(`字段 "${targetField}" 必须为包含 row 与 column 的对象。`, targetField);
    }
    rejectUnknownKeys(rawTarget, ALLOWED_CELL_KEYS, targetField);
    return {
      kind: "cell",
      row: requirePositiveInt(rawTarget.row, `${targetField}.row`),
      column: requirePositiveInt(rawTarget.column, `${targetField}.column`),
    };
  }

  if (!isPlainObject(rawTarget)) {
    invalidRule(
      `字段 "${targetField}" 必须为包含 startRow、endRow、startColumn、endColumn 的对象。`,
      targetField,
    );
  }
  rejectUnknownKeys(rawTarget, ALLOWED_RANGE_KEYS, targetField);
  const startRow = requirePositiveInt(rawTarget.startRow, `${targetField}.startRow`);
  const endRow = requirePositiveInt(rawTarget.endRow, `${targetField}.endRow`);
  const startColumn = requirePositiveInt(rawTarget.startColumn, `${targetField}.startColumn`);
  const endColumn = requirePositiveInt(rawTarget.endColumn, `${targetField}.endColumn`);
  if (startRow > endRow) {
    invalidRule(
      `字段 "${targetField}" 的起止行号无效：startRow (${startRow}) 不能大于 endRow (${endRow})。`,
      targetField,
    );
  }
  if (startColumn > endColumn) {
    invalidRule(
      `字段 "${targetField}" 的起止列号无效：startColumn (${startColumn}) 不能大于 endColumn (${endColumn})。`,
      targetField,
    );
  }
  return { kind: "range", startRow, endRow, startColumn, endColumn };
}

export function parseTableStyleSpec(rawContent: string): ParsedTableStyleSpec {
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    invalidRule('规则 JSON 不能为空，预期格式为 {"rules": [...]}。', "rules");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    invalidRule(`无法解析规则 JSON：${reason}`, "rules");
  }

  let rawRules: unknown;
  if (Array.isArray(parsed)) {
    rawRules = parsed;
  } else if (isPlainObject(parsed)) {
    rejectUnknownKeys(parsed, ALLOWED_TOP_LEVEL_KEYS, "");
    rawRules = parsed.rules;
  } else {
    invalidRule('顶层规则必须为包含 "rules" 数组的对象（{"rules": [...]}）。', "rules");
  }

  if (!Array.isArray(rawRules) || rawRules.length === 0) {
    invalidRule('字段 "rules" 必须为非空数组。', "rules");
  }

  const rules: ParsedTableStyleRule[] = rawRules.map((item, index) => {
    const rulePath = `rules[${index}]`;
    if (!isPlainObject(item)) {
      invalidRule(`规则 "${rulePath}" 必须为 JSON 对象。`, rulePath);
    }
    rejectUnknownKeys(item, ALLOWED_RULE_KEYS, rulePath);

    const target = parseRuleTarget(item, rulePath);
    const hasBackground = Object.hasOwn(item, "background") && item.background !== undefined;
    const hasTextColor = Object.hasOwn(item, "textColor") && item.textColor !== undefined;
    if (!hasBackground && !hasTextColor) {
      invalidRule(
        `规则 "${rulePath}" 缺少颜色字段，请至少指定 background 或 textColor（语义色名、#RRGGBB 或 "none"）。`,
        rulePath,
      );
    }

    const background = hasBackground
      ? resolveTableStyleColorValue(item.background, "background", `${rulePath}.background`)
      : undefined;
    const textColor = hasTextColor
      ? resolveTableStyleColorValue(item.textColor, "textColor", `${rulePath}.textColor`)
      : undefined;

    return {
      index,
      target,
      ...(background !== undefined ? { background } : {}),
      ...(textColor !== undefined ? { textColor } : {}),
    };
  });

  return { rules };
}

function toConflictCell(cell: PositionedCell): TableStyleConflictCell {
  return {
    row: cell.rowIndex + 1,
    column: cell.startColumn + 1,
    rowSpan: cell.endRow - cell.rowIndex,
    colSpan: cell.endColumn - cell.startColumn,
  };
}

function formatConflictCellList(conflicts: readonly TableStyleConflictCell[]): string {
  return conflicts
    .map((c) => `(${c.row}, ${c.column})（跨度 ${c.rowSpan}行×${c.colSpan}列）`)
    .join("、");
}

interface CellTextSpanTarget {
  path: number[];
  relativePath: number[];
  leaves: Array<{ attrs: Record<string, unknown>; text: string }>;
  totalLength: number;
}

function collectCellTextSpans(
  cell: JsonMlElement,
  cellPath: readonly number[],
): CellTextSpanTarget[] {
  const results: CellTextSpanTarget[] = [];

  const visit = (element: JsonMlElement, relativePath: number[]): void => {
    const children = getElementChildren(element);
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!isJsonMlElement(child)) {
        continue;
      }
      if (SKIPPED_TEXT_COLOR_TAGS.has(child[0])) {
        continue;
      }
      const nextRelativePath = [...relativePath, i];
      if (isTextSpan(child)) {
        const leaves = readTextLeaves(child);
        if (leaves) {
          const totalLength = leaves.reduce((sum, leaf) => sum + leaf.text.length, 0);
          if (totalLength > 0) {
            results.push({
              path: [...cellPath, ...nextRelativePath],
              relativePath: nextRelativePath,
              leaves,
              totalLength,
            });
          }
        }
        continue;
      }
      visit(child, nextRelativePath);
    }
  };

  visit(cell, []);
  return results;
}

function resolveDescendantElement(
  root: JsonMlElement,
  relativePath: readonly number[],
): JsonMlElement | undefined {
  let current: JsonMlElement = root;
  for (const childIndex of relativePath) {
    const child = getElementChildren(current)[childIndex];
    if (!isJsonMlElement(child)) {
      return undefined;
    }
    current = child;
  }
  return current;
}

function hasAnyLegacyBackgroundAttr(attrs: Record<string, unknown>): boolean {
  return Object.keys(attrs).some((key) => key !== "fill" && isCellBackgroundAttrKey(key));
}

function buildNextTcAttrsForBackground(
  tcAttrs: Record<string, unknown>,
  action: TableStyleColorAction,
): { changed: boolean; nextAttrs: Record<string, unknown> } {
  const currentBg = readCellBackgroundColor(tcAttrs);
  if (action.kind === "clear") {
    if (currentBg === null) {
      return { changed: false, nextAttrs: structuredClone(tcAttrs) };
    }
    const nextAttrs = structuredClone(tcAttrs);
    for (const key of Object.keys(nextAttrs)) {
      if (isCellBackgroundAttrKey(key)) {
        delete nextAttrs[key];
      }
    }
    return { changed: true, nextAttrs };
  }

  const exactFillMatches =
    typeof tcAttrs.fill === "string" &&
    tcAttrs.fill.trim().toUpperCase() === action.hex &&
    !hasAnyLegacyBackgroundAttr(tcAttrs);
  if (exactFillMatches) {
    return { changed: false, nextAttrs: structuredClone(tcAttrs) };
  }

  const nextAttrs = structuredClone(tcAttrs);
  for (const key of Object.keys(nextAttrs)) {
    if (isCellBackgroundAttrKey(key)) {
      delete nextAttrs[key];
    }
  }
  nextAttrs.fill = action.hex;
  return { changed: true, nextAttrs };
}

function resolvePhysicalCellsForRule(
  rule: ParsedTableStyleRule,
  physicalCells: readonly PositionedCell[],
  grid: ReturnType<typeof readVisibleTableGrid> & object,
): PositionedCell[] {
  const rowCount = grid.rows.length;
  const columnCount = grid.columnCount;
  const rulePath = `rules[${rule.index}]`;
  const { target } = rule;

  if (target.kind === "cell") {
    if (target.row > rowCount) {
      invalidRule(
        `目标行号 ${target.row} 超出表格可见行数（共 ${rowCount} 行）。`,
        `${rulePath}.cell.row`,
        { row: target.row, rowCount, columnCount },
      );
    }
    if (target.column > columnCount) {
      invalidRule(
        `目标列号 ${target.column} 超出表格可见列数（共 ${columnCount} 列）。`,
        `${rulePath}.cell.column`,
        { column: target.column, rowCount, columnCount },
      );
    }
    const rowIndex = target.row - 1;
    const colIndex = target.column - 1;
    const hit = grid.rows[rowIndex]!.cells.find(
      (cell) => cell.startColumn <= colIndex && colIndex < cell.endColumn,
    );
    if (!hit) {
      invalidRule(
        `坐标 (${target.row}, ${target.column}) 未匹配到可定位的表格单元格。`,
        `${rulePath}.cell`,
        { row: target.row, column: target.column, rowCount, columnCount },
      );
    }
    if (hit.rowIndex !== rowIndex || hit.startColumn !== colIndex) {
      const conflict = toConflictCell(hit);
      invalidRule(
        `坐标 (${target.row}, ${target.column}) 落入合并单元格非左上角位置，冲突合并格为 ${formatConflictCellList([conflict])}，请改用左上角坐标 (${conflict.row}, ${conflict.column})。`,
        `${rulePath}.cell`,
        {
          row: target.row,
          column: target.column,
          conflictCell: conflict,
          conflictCells: [conflict],
        },
      );
    }
    return [hit];
  }

  let selTop: number;
  let selBottom: number;
  let selLeft: number;
  let selRight: number;
  let targetField: string;

  if (target.kind === "row") {
    targetField = `${rulePath}.row`;
    if (target.row > rowCount) {
      invalidRule(
        `目标行号 ${target.row} 超出表格可见行数（共 ${rowCount} 行）。`,
        targetField,
        { row: target.row, rowCount, columnCount },
      );
    }
    selTop = target.row;
    selBottom = target.row;
    selLeft = 1;
    selRight = columnCount;
  } else if (target.kind === "column") {
    targetField = `${rulePath}.column`;
    if (target.column > columnCount) {
      invalidRule(
        `目标列号 ${target.column} 超出表格可见列数（共 ${columnCount} 列）。`,
        targetField,
        { column: target.column, rowCount, columnCount },
      );
    }
    selTop = 1;
    selBottom = rowCount;
    selLeft = target.column;
    selRight = target.column;
  } else {
    targetField = `${rulePath}.range`;
    if (target.startRow > rowCount) {
      invalidRule(
        `区间起始行 ${target.startRow} 超出表格可见行数（共 ${rowCount} 行）。`,
        `${targetField}.startRow`,
        { startRow: target.startRow, rowCount, columnCount },
      );
    }
    if (target.endRow > rowCount) {
      invalidRule(
        `区间结束行 ${target.endRow} 超出表格可见行数（共 ${rowCount} 行）。`,
        `${targetField}.endRow`,
        { endRow: target.endRow, rowCount, columnCount },
      );
    }
    if (target.startColumn > columnCount) {
      invalidRule(
        `区间起始列 ${target.startColumn} 超出表格可见列数（共 ${columnCount} 列）。`,
        `${targetField}.startColumn`,
        { startColumn: target.startColumn, rowCount, columnCount },
      );
    }
    if (target.endColumn > columnCount) {
      invalidRule(
        `区间结束列 ${target.endColumn} 超出表格可见列数（共 ${columnCount} 列）。`,
        `${targetField}.endColumn`,
        { endColumn: target.endColumn, rowCount, columnCount },
      );
    }
    selTop = target.startRow;
    selBottom = target.endRow;
    selLeft = target.startColumn;
    selRight = target.endColumn;
  }

  const matched: PositionedCell[] = [];
  const conflicts: TableStyleConflictCell[] = [];

  for (const cell of physicalCells) {
    const top = cell.rowIndex + 1;
    const bottom = cell.endRow;
    const left = cell.startColumn + 1;
    const right = cell.endColumn;

    const intersects =
      top <= selBottom && bottom >= selTop && left <= selRight && right >= selLeft;
    if (!intersects) {
      continue;
    }
    const fullyContained =
      top >= selTop && bottom <= selBottom && left >= selLeft && right <= selRight;
    if (!fullyContained) {
      conflicts.push(toConflictCell(cell));
      continue;
    }
    matched.push(cell);
  }

  if (conflicts.length > 0) {
    invalidRule(
      `选区部分横穿合并单元格，为避免静默扩散已阻断。冲突合并格：${formatConflictCellList(conflicts)}。请调整选区以完整覆盖合并格，或改用合并格左上角单格定位。`,
      targetField,
      { conflictCells: conflicts },
    );
  }

  return matched;
}

export function planTableStyleUpdates(params: {
  table: JsonMlElement;
  blockIndex: number;
  spec: ParsedTableStyleSpec;
  parts?: Record<string, AlidocsPackagePart>;
  extractPlainText: ReadTableMetadataOptions["extractPlainText"];
  redactText?: ReadTableMetadataOptions["redactText"];
}): PlanTableStyleResult {
  const { table, blockIndex, spec, parts, extractPlainText, redactText } = params;
  if (table[0] !== "table" || getElementAttrs(table).sr === true) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "表格着色（--mode table-style）仅支持既有表格块，不支持非表格块或分栏布局（sr: true）。",
      { field: "blockId" },
    );
  }

  const grid = readVisibleTableGrid(table);
  if (!grid) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "目标表格的行列结构异常，无法解析可见网格以执行安全着色。",
      { field: "blockId" },
    );
  }

  const physicalCells: PositionedCell[] = [];
  for (const [rowIndex, row] of grid.rows.entries()) {
    const rowPhysical = row.cells
      .filter((cell) => cell.rowIndex === rowIndex)
      .sort((left, right) => left.startColumn - right.startColumn);
    physicalCells.push(...rowPhysical);
  }

  interface CellIntent {
    cell: PositionedCell;
    background?: TableStyleColorAction;
    textColor?: TableStyleColorAction;
  }

  const cellIntents = new Map<string, CellIntent>();
  for (const rule of spec.rules) {
    const matched = resolvePhysicalCellsForRule(rule, physicalCells, grid);
    for (const cell of matched) {
      const key = `${cell.rowIndex}:${cell.cellIndex}`;
      let intent = cellIntents.get(key);
      if (!intent) {
        intent = { cell };
        cellIntents.set(key, intent);
      }
      if (rule.background !== undefined) {
        intent.background = rule.background;
      }
      if (rule.textColor !== undefined) {
        intent.textColor = rule.textColor;
      }
    }
  }

  const orderedIntents = [...cellIntents.values()].sort(
    (left, right) =>
      left.cell.rowIndex - right.cell.rowIndex ||
      left.cell.startColumn - right.cell.startColumn,
  );

  const expectedTable = structuredClone(table);
  const expectedRows = getElementChildren(expectedTable) as JsonMlElement[];
  const operations: DeltaOperationValue[] = [];
  const affectedCells: TableStyleCellChangePreview[] = [];
  const skippedTextColorCoords: string[] = [];

  for (const intent of orderedIntents) {
    const { cell } = intent;
    const tcAttrs = getElementAttrs(cell.node);
    const beforeBackground = readCellBackgroundColor(tcAttrs);
    const beforeTextSummary = readCellTextColorSummary(cell.node);
    const textPreview = formatCellTextPreview(cell.node, {
      parts,
      extractPlainText,
      redactText,
    });
    const cellId = typeof tcAttrs.uuid === "string" ? tcAttrs.uuid : undefined;
    const cellPath = [blockIndex, cell.rowIndex, cell.cellIndex];

    const expectedRow = expectedRows[cell.rowIndex]!;
    const expectedRowChildren = getElementChildren(expectedRow);
    const expectedCell = expectedRowChildren[cell.cellIndex] as JsonMlElement;

    let bgChanged = false;
    let afterBackground = beforeBackground;
    if (intent.background !== undefined) {
      const bgPlan = buildNextTcAttrsForBackground(tcAttrs, intent.background);
      bgChanged = bgPlan.changed;
      afterBackground = bgPlan.changed
        ? intent.background.kind === "clear"
          ? null
          : intent.background.hex
        : beforeBackground;

      if (bgPlan.changed) {
        operations.push({
          t: 9,
          p: cellPath,
          pr: { data: bgPlan.nextAttrs },
          ppr: { data: structuredClone(tcAttrs), type: "table-cell" },
          v: 1,
          rt: "body",
        });

        if (isPlainObject(expectedCell[1])) {
          expectedCell[1] = structuredClone(bgPlan.nextAttrs);
        } else {
          expectedCell.splice(1, 0, structuredClone(bgPlan.nextAttrs));
        }
      }
    }

    let textChanged = false;
    let skippedTextColor = false;
    let skippedTextColorReason: string | undefined;

    if (intent.textColor !== undefined) {
      const textSpans = collectCellTextSpans(cell.node, cellPath);
      if (textSpans.length === 0) {
        skippedTextColor = true;
        skippedTextColorReason =
          intent.textColor.kind === "clear"
            ? "单元格无文本内容，已跳过文字颜色清除"
            : "单元格无文本内容，已跳过文字颜色设置";
        skippedTextColorCoords.push(`(${cell.rowIndex + 1}, ${cell.startColumn + 1})`);
      } else if (intent.textColor.kind === "set") {
        const targetHex = intent.textColor.hex;
        for (const spanTarget of textSpans) {
          const allLeavesMatch = spanTarget.leaves.every((leaf) => {
            if (leaf.text.length === 0) {
              return true;
            }
            return (
              typeof leaf.attrs.color === "string" &&
              leaf.attrs.color.trim().toUpperCase() === targetHex
            );
          });
          if (allLeavesMatch) {
            continue;
          }
          const mark = { t: "color", d: { value: targetHex } };
          operations.push({
            t: 0,
            p: spanTarget.path,
            o: 0,
            l: spanTarget.totalLength,
            m: mark,
            v: 1,
            rt: "body",
          });
          const expectedSpan = resolveDescendantElement(expectedCell, spanTarget.relativePath);
          if (expectedSpan) {
            applyTextSpanMarkDelta(expectedSpan, 0, 0, spanTarget.totalLength, mark);
          }
          textChanged = true;
        }
      } else {
        for (const spanTarget of textSpans) {
          const expectedSpan = resolveDescendantElement(expectedCell, spanTarget.relativePath);
          let offset = 0;
          let runStart = -1;
          let runLength = 0;
          let runColor: string | null = null;

          const flushRun = (): void => {
            if (runColor !== null && runLength > 0) {
              const mark = { t: "color", d: { value: runColor } };
              operations.push({
                t: 5,
                p: spanTarget.path,
                o: runStart,
                l: runLength,
                m: mark,
                v: 1,
                rt: "body",
              });
              if (expectedSpan) {
                applyTextSpanMarkDelta(expectedSpan, 5, runStart, runLength, mark);
              }
              textChanged = true;
            }
            runStart = -1;
            runLength = 0;
            runColor = null;
          };

          for (const leaf of spanTarget.leaves) {
            const len = leaf.text.length;
            if (len === 0) {
              continue;
            }
            const rawColor =
              typeof leaf.attrs.color === "string" && leaf.attrs.color.trim().length > 0
                ? leaf.attrs.color
                : null;
            if (rawColor !== null && rawColor === runColor) {
              runLength += len;
            } else {
              flushRun();
              if (rawColor !== null) {
                runStart = offset;
                runLength = len;
                runColor = rawColor;
              }
            }
            offset += len;
          }
          flushRun();
        }
      }
    }

    const afterTextSummary = readCellTextColorSummary(expectedCell);
    const cellChanged = bgChanged || textChanged;

    if (cellChanged || skippedTextColor) {
      affectedCells.push({
        row: cell.rowIndex + 1,
        column: cell.startColumn + 1,
        rowSpan: cell.endRow - cell.rowIndex,
        colSpan: cell.endColumn - cell.startColumn,
        ...(cellId ? { cellId } : {}),
        textPreview,
        changed: cellChanged,
        before: {
          background: beforeBackground,
          textColor: beforeTextSummary.textColor,
          textColors: beforeTextSummary.textColors,
          hasMixedTextColors: beforeTextSummary.hasMixedTextColors,
        },
        after: {
          background: afterBackground,
          textColor: afterTextSummary.textColor,
          textColors: afterTextSummary.textColors,
          hasMixedTextColors: afterTextSummary.hasMixedTextColors,
        },
        beforeBackground,
        afterBackground,
        beforeTextColor: beforeTextSummary.textColor,
        afterTextColor: afterTextSummary.textColor,
        ...(skippedTextColor
          ? { skippedTextColor: true, skippedTextColorReason }
          : {}),
      });
    }
  }

  const changedCellCount = affectedCells.filter((entry) => entry.changed).length;
  const warnings =
    skippedTextColorCoords.length > 0
      ? [
          `已跳过 ${skippedTextColorCoords.length} 个空单元格的文字颜色操作：${skippedTextColorCoords.join("、")}。`,
        ]
      : [];

  return {
    rowCount: grid.rows.length,
    columnCount: grid.columnCount,
    ruleCount: spec.rules.length,
    targetedCellCount: orderedIntents.length,
    changedCellCount,
    skippedTextColorCellCount: skippedTextColorCoords.length,
    warnings,
    noOp: operations.length === 0,
    affectedCells,
    operations,
    expectedTable,
  };
}
