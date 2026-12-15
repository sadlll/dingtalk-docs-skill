import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CliError } from "../../cli/errors.js";
import type { DeltaOperationValue } from "../../doc/delta-folder.js";
import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement } from "../types.js";
import { tryResolveFormulaTag } from "./formula.js";
import {
  getElementAttrs,
  getElementChildren,
  hasCommentAnchorAttr,
  hasFootnoteRefAttr,
  isJsonMlElement,
  type OpaqueDetection,
} from "./jsonml.js";
import {
  isBlankTableCell,
  listPhysicalTableCells,
  readVisibleTableGrid,
  type PositionedCell,
  type TableGrid,
  type TableMergeModel,
} from "./table-grid.js";
import {
  formatCellTextPreview,
  readCellBackgroundColor,
  type ReadTableMetadataOptions,
} from "./table-metadata.js";

/**
 * 原地表格单元格合并与拆分（--mode table-merge，ADR-0009）声明式规则解析、
 * 几何校验、内容策略与原子 OT 增量规划器。
 *
 * - 严格基于 1-based 可见网格坐标（与 doc read --format json 及 table-style 完全一致）
 * - 同时兼容现代钉钉全矩阵 hidden:true 模型（权威写侧结构，#57 实测验证）与历史 vMerge:"continue" 模型
 * - 同一张表格内严禁混用 hidden:true 与 vMerge:"continue"
 * - 保持纯离线语义（零 transport/auth 运行时依赖）
 */

export type TableMergeAction = "merge" | "split";
export type TableMergeContentPolicy = "fail" | "concat" | "keep-top-left";

export interface TableMergeRange {
  startRow: number;
  endRow: number;
  startColumn: number;
  endColumn: number;
}

export interface TableMergeCellTarget {
  row: number;
  column: number;
}

export interface ParsedTableMergeMergeRule {
  index: number;
  action: "merge";
  range: TableMergeRange;
  contentPolicy: TableMergeContentPolicy;
}

export interface ParsedTableMergeSplitRule {
  index: number;
  action: "split";
  cell: TableMergeCellTarget;
}

export type ParsedTableMergeRule = ParsedTableMergeMergeRule | ParsedTableMergeSplitRule;

export interface ParsedTableMergeSpec {
  rules: ParsedTableMergeRule[];
}

export interface TableMergeConflictCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
}

export interface TableMergeNonEmptyCell {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
  cellId?: string;
  textPreview: string;
  hasOpaqueContent: boolean;
  opaqueTypes?: string[];
}

export interface TableMergeDroppedCellPreview {
  row: number;
  column: number;
  rowSpan: number;
  colSpan: number;
  cellId?: string;
  textPreview: string;
  hasOpaqueContent: boolean;
  opaqueTypes?: string[];
  opaqueReasons?: string[];
}

export interface TableMergeMergeRuleChangePreview {
  index: number;
  action: "merge";
  range: TableMergeRange;
  contentPolicy: TableMergeContentPolicy;
  originCellId?: string;
  beforeOriginSpan: { rowSpan: number; colSpan: number };
  afterOriginSpan: { rowSpan: number; colSpan: number };
  mergedCellCount: number;
  absorbedMergedCellCount: number;
  originBackground: string | null;
  changed: boolean;
  noOp: boolean;
  droppedCells: TableMergeDroppedCellPreview[];
}

export interface TableMergeSplitRuleChangePreview {
  index: number;
  action: "split";
  cell: TableMergeCellTarget;
  originCellId?: string;
  beforeOriginSpan: { rowSpan: number; colSpan: number };
  afterOriginSpan: { rowSpan: number; colSpan: number };
  splitCellCount: number;
  originBackground: string | null;
  changed: boolean;
  noOp: boolean;
}

export type TableMergeRuleChangePreview =
  | TableMergeMergeRuleChangePreview
  | TableMergeSplitRuleChangePreview;

export interface TableMergeChangeSummary {
  blockId: string;
  rowCount: number;
  columnCount: number;
  ruleCount: number;
  appliedRuleCount: number;
  noOpRuleCount: number;
  droppedCellCount: number;
  droppedCells: TableMergeDroppedCellPreview[];
  warnings: string[];
  noOp: boolean;
  rules: TableMergeRuleChangePreview[];
  expectedContentFingerprint: string;
}

export interface PlanTableMergeResult {
  rowCount: number;
  columnCount: number;
  model: TableMergeModel;
  ruleCount: number;
  appliedRuleCount: number;
  noOpRuleCount: number;
  droppedCellCount: number;
  droppedCells: TableMergeDroppedCellPreview[];
  warnings: string[];
  noOp: boolean;
  rules: TableMergeRuleChangePreview[];
  operations: DeltaOperationValue[];
  expectedTable: JsonMlElement;
}

const ALLOWED_TOP_LEVEL_KEYS = new Set(["rules"]);
const ALLOWED_MERGE_RULE_KEYS = new Set(["action", "range", "contentPolicy"]);
const ALLOWED_SPLIT_RULE_KEYS = new Set(["action", "cell"]);
const ALLOWED_RANGE_KEYS = new Set(["startRow", "endRow", "startColumn", "endColumn"]);
const ALLOWED_CELL_KEYS = new Set(["row", "column"]);
const VALID_CONTENT_POLICIES = new Set<TableMergeContentPolicy>([
  "fail",
  "concat",
  "keep-top-left",
]);

const SAFE_CELL_BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"]);
const SAFE_CELL_INLINE_TAGS = new Set(["span", "text", "inlineCode", "a", "br"]);

function invalidRule(
  message: string,
  field: string,
  extraDetails?: Record<string, unknown>,
): never {
  throw new CliError("INVALID_ARGUMENT", `表格合并规则校验失败：${message}`, {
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

function parseMergeRange(rawRange: unknown, field: string): TableMergeRange {
  if (!isPlainObject(rawRange)) {
    invalidRule(
      `字段 "${field}" 必须为包含 startRow、endRow、startColumn、endColumn 的对象。`,
      field,
    );
  }
  rejectUnknownKeys(rawRange, ALLOWED_RANGE_KEYS, field);
  const startRow = requirePositiveInt(rawRange.startRow, `${field}.startRow`);
  const endRow = requirePositiveInt(rawRange.endRow, `${field}.endRow`);
  const startColumn = requirePositiveInt(rawRange.startColumn, `${field}.startColumn`);
  const endColumn = requirePositiveInt(rawRange.endColumn, `${field}.endColumn`);

  if (startRow > endRow) {
    invalidRule(
      `字段 "${field}" 的起止行号无效：startRow (${startRow}) 不能大于 endRow (${endRow})。`,
      field,
    );
  }
  if (startColumn > endColumn) {
    invalidRule(
      `字段 "${field}" 的起止列号无效：startColumn (${startColumn}) 不能大于 endColumn (${endColumn})。`,
      field,
    );
  }
  if (startRow === endRow && startColumn === endColumn) {
    invalidRule(
      `字段 "${field}" 为 1×1 单格区间 (${startRow}, ${startColumn})，合并操作至少需覆盖 2 个单元格。`,
      field,
    );
  }

  return { startRow, endRow, startColumn, endColumn };
}

function parseSplitCell(rawCell: unknown, field: string): TableMergeCellTarget {
  if (!isPlainObject(rawCell)) {
    invalidRule(`字段 "${field}" 必须为包含 row 和 column 的对象。`, field);
  }
  rejectUnknownKeys(rawCell, ALLOWED_CELL_KEYS, field);
  const row = requirePositiveInt(rawCell.row, `${field}.row`);
  const column = requirePositiveInt(rawCell.column, `${field}.column`);
  return { row, column };
}

export function parseTableMergeSpec(rawContent: string): ParsedTableMergeSpec {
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
    invalidRule('顶层规则必须为包含 "rules" 数组的对象（{"rules": [...]}）或规则数组。', "rules");
  }

  if (!Array.isArray(rawRules) || rawRules.length === 0) {
    invalidRule('字段 "rules" 必须为非空数组。', "rules");
  }

  const rules: ParsedTableMergeRule[] = rawRules.map((item, index) => {
    const rulePath = `rules[${index}]`;
    if (!isPlainObject(item)) {
      invalidRule(`规则 "${rulePath}" 必须为 JSON 对象。`, rulePath);
    }

    const action = item.action;
    if (action === "split") {
      rejectUnknownKeys(item, ALLOWED_SPLIT_RULE_KEYS, rulePath);
      if (!Object.hasOwn(item, "cell") || item.cell === undefined) {
        invalidRule(`规则 "${rulePath}" 缺少必填字段 "cell"。`, `${rulePath}.cell`);
      }
      const cell = parseSplitCell(item.cell, `${rulePath}.cell`);
      return {
        index,
        action: "split",
        cell,
      };
    }
    if (action !== "merge") {
      invalidRule(
        `规则 "${rulePath}" 缺少或包含无效的 action 字段，仅支持 "merge" 或 "split"。`,
        `${rulePath}.action`,
      );
    }

    rejectUnknownKeys(item, ALLOWED_MERGE_RULE_KEYS, rulePath);

    if (!Object.hasOwn(item, "range") || item.range === undefined) {
      invalidRule(`规则 "${rulePath}" 缺少必填字段 "range"。`, `${rulePath}.range`);
    }
    const range = parseMergeRange(item.range, `${rulePath}.range`);

    let contentPolicy: TableMergeContentPolicy = "fail";
    if (Object.hasOwn(item, "contentPolicy") && item.contentPolicy !== undefined) {
      if (
        typeof item.contentPolicy !== "string" ||
        !VALID_CONTENT_POLICIES.has(item.contentPolicy as TableMergeContentPolicy)
      ) {
        invalidRule(
          `字段 "${rulePath}.contentPolicy" 无效，仅支持 "fail"、"concat" 或 "keep-top-left"。`,
          `${rulePath}.contentPolicy`,
        );
      }
      contentPolicy = item.contentPolicy as TableMergeContentPolicy;
    }

    return {
      index,
      action: "merge",
      range,
      contentPolicy,
    };
  });

  return { rules };
}

/**
 * 检测单元格（tc 及其全部子树）内是否包含受保护的保留元素：
 * 图片（img）、公式（tag[tagType="formula"] 或可解析公式标签）、批注锚点（commentIds）、
 * 脚注引用（refs）、提及（mention）、链接卡片（a[cardInfo.displayType="card"]）、
 * 嵌套卡片/容器/表格或其他未知非纯文本元素。
 */
export function detectProtectedOpaqueInCell(
  cell: JsonMlElement,
  parts?: Record<string, AlidocsPackagePart>,
): OpaqueDetection[] {
  const found: OpaqueDetection[] = [];
  const seen = new Set<string>();
  const record = (item: OpaqueDetection): void => {
    const key = `${item.type}:${item.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push(item);
    }
  };

  const inspectAttrs = (attrs: Record<string, unknown>): void => {
    if (hasCommentAnchorAttr(attrs)) {
      record({ type: "comment", reason: "comment_anchor" });
    }
    if (hasFootnoteRefAttr(attrs)) {
      record({ type: "footnote", reason: "footnote_ref" });
    }
  };

  const inspectInlineNodes = (nodes: unknown[]): void => {
    for (const node of nodes) {
      if (!isJsonMlElement(node)) continue;
      const tag = node[0];
      const attrs = getElementAttrs(node);
      inspectAttrs(attrs);

      if (tag === "img") {
        record({ type: "img", reason: "inline_img" });
        continue;
      }
      if (tag === "span" && attrs["data-type"] === "mention") {
        record({ type: "mention", reason: "inline_mention" });
        continue;
      }
      if (tag === "tag") {
        const formulaResolution = tryResolveFormulaTag(attrs, parts);
        if (formulaResolution) {
          record({ type: "formula", reason: "inline_formula" });
        } else {
          const tagType = typeof attrs.tagType === "string" ? attrs.tagType : "";
          record(
            tagType === "formula"
              ? { type: "formula", reason: "inline_formula" }
              : { type: "tag", reason: `inline_tag:${tagType || "unknown"}` },
          );
        }
        inspectInlineNodes(getElementChildren(node));
        continue;
      }
      if (tag.startsWith("cangjie-")) {
        record({ type: tag, reason: `inline_cangjie:${tag}` });
        continue;
      }
      if (
        tag === "a" &&
        isPlainObject(attrs.cardInfo) &&
        attrs.cardInfo.displayType === "card"
      ) {
        record({ type: "card", reason: "inline_link_card" });
        continue;
      }
      if (!SAFE_CELL_INLINE_TAGS.has(tag)) {
        record({ type: tag, reason: `unsupported_inline_tag:${tag}` });
        continue;
      }
      inspectInlineNodes(getElementChildren(node));
    }
  };

  inspectAttrs(getElementAttrs(cell));

  for (const child of getElementChildren(cell)) {
    if (!isJsonMlElement(child)) continue;
    const tag = child[0];
    const attrs = getElementAttrs(child);
    inspectAttrs(attrs);

    if (SAFE_CELL_BLOCK_TAGS.has(tag)) {
      inspectInlineNodes(getElementChildren(child));
      continue;
    }
    if (tag === "code" || tag === "hr") {
      // 普通代码块与分隔线非保留媒体/锚点，但仍检查其属性与子树
      inspectInlineNodes(getElementChildren(child));
      continue;
    }
    if (tag === "img") {
      record({ type: "img", reason: "opaque_block_tag:img" });
      continue;
    }
    if (tag === "table") {
      record({ type: "table", reason: "nested_table" });
      continue;
    }
    record({ type: tag, reason: `opaque_cell_block:${tag}` });
  }

  return found;
}

export function isCellEffectivelyEmpty(
  cell: JsonMlElement,
  options: ReadTableMetadataOptions,
): boolean {
  if (detectProtectedOpaqueInCell(cell, options.parts).length > 0) {
    return false;
  }
  const children = getElementChildren(cell);
  if (children.length === 0) {
    return true;
  }
  if (children.length === 1) {
    const only = children[0];
    if (!isJsonMlElement(only) || only[0] !== "p") {
      return false;
    }
    const pAttrs = getElementAttrs(only);
    if (pAttrs.list !== undefined || pAttrs.quote === true || pAttrs.blockquote === true) {
      return false;
    }
    return options.extractPlainText([only], options.parts).trim().length === 0;
  }
  return false;
}

function buildEmptyParagraph(generateUuid: () => string): JsonMlElement {
  return [
    "p",
    { uuid: generateUuid() },
    ["span", { "data-type": "text" }, ["span", { "data-type": "leaf" }, ""]],
  ];
}

function toConflictCell(cell: PositionedCell): TableMergeConflictCell {
  return {
    row: cell.rowIndex + 1,
    column: cell.startColumn + 1,
    rowSpan: cell.endRow - cell.rowIndex,
    colSpan: cell.endColumn - cell.startColumn,
  };
}

function formatConflictCellList(conflicts: readonly TableMergeConflictCell[]): string {
  return conflicts
    .map((c) => `(${c.row}, ${c.column})（跨度 ${c.rowSpan}行×${c.colSpan}列）`)
    .join("、");
}

function formatCellLabelWithPreview(cell: TableMergeNonEmptyCell): string {
  const preview = cell.textPreview
    ? `"${cell.textPreview}"`
    : cell.opaqueTypes && cell.opaqueTypes.length > 0
      ? `[含保留元素: ${cell.opaqueTypes.join("/")}]`
      : "[非空结构]";
  return `(${cell.row}, ${cell.column}) ${preview}`;
}

function getChildrenStart(element: JsonMlElement): number {
  return isPlainObject(element[1]) ? 2 : 1;
}

function resolveElementInTable(
  table: JsonMlElement,
  pathAfterBlock: readonly number[],
): JsonMlElement | undefined {
  let current: unknown = table;
  for (const childIdx of pathAfterBlock) {
    if (!isJsonMlElement(current)) return undefined;
    const rawIdx = getChildrenStart(current) + childIdx;
    if (rawIdx < getChildrenStart(current) || rawIdx >= current.length) {
      return undefined;
    }
    current = current[rawIdx];
  }
  return isJsonMlElement(current) ? current : undefined;
}

function resolveParentInTable(
  table: JsonMlElement,
  pathAfterBlock: readonly number[],
): { parent: JsonMlElement; rawIndex: number; childrenStart: number } | undefined {
  if (pathAfterBlock.length === 0) return undefined;
  const parent = resolveElementInTable(table, pathAfterBlock.slice(0, -1));
  if (!parent) return undefined;
  const childIdx = pathAfterBlock[pathAfterBlock.length - 1]!;
  const childrenStart = getChildrenStart(parent);
  return {
    parent,
    rawIndex: childrenStart + childIdx,
    childrenStart,
  };
}

/**
 * 在内存 workingTable 上以与 delta-folder.ts 完全一致的语义执行单条表格增量并记录操作，
 * 保证 operations 折叠结果与 expectedTable 逐字段严格相等。
 */
function applyAndRecordTableOp(
  table: JsonMlElement,
  blockIndex: number,
  operations: DeltaOperationValue[],
  op: DeltaOperationValue,
): void {
  operations.push(op);

  const p = Array.isArray(op.p) ? op.p : [];
  if (p.length < 2 || p[0] !== blockIndex) {
    return;
  }
  const relPath = p.slice(1);

  switch (op.t) {
    case 9: {
      const target = resolveElementInTable(table, relPath);
      if (!target) return;
      if (!isPlainObject(target[1])) {
        target.splice(1, 0, {});
      }
      const attrs = target[1] as Record<string, unknown>;
      const nextProps = isPlainObject(op.pr) ? op.pr : {};
      const prevProps = isPlainObject(op.ppr) ? op.ppr : {};
      const nextData = isPlainObject(nextProps.data) ? nextProps.data : {};
      const prevData = isPlainObject(prevProps.data) ? prevProps.data : {};
      for (const prevKey of Object.keys(prevData)) {
        if (!(prevKey in nextData)) {
          delete attrs[prevKey];
        }
      }
      for (const [key, value] of Object.entries(nextData)) {
        if (value === undefined) {
          delete attrs[key];
        } else {
          attrs[key] = structuredClone(value);
        }
      }
      return;
    }

    case 4: {
      const np = Array.isArray(op.np) ? op.np : [];
      if (np.length < 2 || np[0] !== blockIndex) return;
      const source = resolveParentInTable(table, relPath);
      if (!source || source.rawIndex < source.childrenStart || source.rawIndex >= source.parent.length) {
        return;
      }
      const [moved] = source.parent.splice(source.rawIndex, 1);
      const destination = resolveParentInTable(table, np.slice(1));
      if (!destination) {
        source.parent.splice(source.rawIndex, 0, moved);
        return;
      }
      const insertAt = Math.max(
        destination.childrenStart,
        Math.min(destination.rawIndex, destination.parent.length),
      );
      destination.parent.splice(insertAt, 0, moved);
      return;
    }

    case 6: {
      const located = resolveParentInTable(table, relPath);
      if (!located || located.rawIndex < located.childrenStart || located.rawIndex >= located.parent.length) {
        return;
      }
      located.parent.splice(located.rawIndex, 1);
      return;
    }

    case 1: {
      if (op.n === undefined) return;
      const located = resolveParentInTable(table, relPath);
      if (!located) return;
      const insertAt = Math.max(
        located.childrenStart,
        Math.min(located.rawIndex, located.parent.length),
      );
      located.parent.splice(insertAt, 0, structuredClone(op.n));
      return;
    }

    default:
      return;
  }
}

interface LegacyRowSlot {
  cellIndex: number;
  node: JsonMlElement;
  startColumn: number;
  endColumn: number;
  isVMergeContinue: boolean;
  isTrailingBlank: boolean;
}

function spanInt(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 ? n : 1;
}

function readLegacyRowSlots(table: JsonMlElement, columnCount: number): LegacyRowSlot[][] {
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
      const width = spanInt(attrs.colSpan);
      const height = spanInt(attrs.rowSpan);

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

function assertMergeBounds(
  range: TableMergeRange,
  grid: TableGrid,
  rulePath: string,
): void {
  const rowCount = grid.rows.length;
  const columnCount = grid.columnCount;
  const rangeField = `${rulePath}.range`;

  if (range.startRow > rowCount) {
    invalidRule(
      `区间起始行 ${range.startRow} 超出表格可见行数（共 ${rowCount} 行）。`,
      `${rangeField}.startRow`,
      { startRow: range.startRow, rowCount, columnCount },
    );
  }
  if (range.endRow > rowCount) {
    invalidRule(
      `区间结束行 ${range.endRow} 超出表格可见行数（共 ${rowCount} 行）。`,
      `${rangeField}.endRow`,
      { endRow: range.endRow, rowCount, columnCount },
    );
  }
  if (range.startColumn > columnCount) {
    invalidRule(
      `区间起始列 ${range.startColumn} 超出表格可见列数（共 ${columnCount} 列）。`,
      `${rangeField}.startColumn`,
      { startColumn: range.startColumn, rowCount, columnCount },
    );
  }
  if (range.endColumn > columnCount) {
    invalidRule(
      `区间结束列 ${range.endColumn} 超出表格可见列数（共 ${columnCount} 列）。`,
      `${rangeField}.endColumn`,
      { endColumn: range.endColumn, rowCount, columnCount },
    );
  }
}

function assertSplitBounds(
  cell: TableMergeCellTarget,
  grid: TableGrid,
  rulePath: string,
): void {
  const rowCount = grid.rows.length;
  const columnCount = grid.columnCount;
  const cellField = `${rulePath}.cell`;

  if (cell.row > rowCount) {
    invalidRule(
      `拆分行号 ${cell.row} 超出表格可见行数（共 ${rowCount} 行）。`,
      `${cellField}.row`,
      { row: cell.row, rowCount, columnCount },
    );
  }
  if (cell.column > columnCount) {
    invalidRule(
      `拆分列号 ${cell.column} 超出表格可见列数（共 ${columnCount} 列）。`,
      `${cellField}.column`,
      { column: cell.column, rowCount, columnCount },
    );
  }
}

export function planTableMergeUpdates(params: {
  table: JsonMlElement;
  blockIndex: number;
  spec: ParsedTableMergeSpec;
  parts?: Record<string, AlidocsPackagePart>;
  extractPlainText: ReadTableMetadataOptions["extractPlainText"];
  redactText?: ReadTableMetadataOptions["redactText"];
  generateUuid?: () => string;
}): PlanTableMergeResult {
  const {
    table,
    blockIndex,
    spec,
    parts,
    extractPlainText,
    redactText,
    generateUuid = () => randomUUID(),
  } = params;

  if (table[0] !== "table" || getElementAttrs(table).sr === true) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "表格合并（--mode table-merge）仅支持既有表格块，不支持非表格块或分栏布局（sr: true）。",
      { field: "blockId" },
    );
  }

  const initialGrid = readVisibleTableGrid(table);
  if (!initialGrid) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "目标表格的行列结构异常，无法解析可见网格以执行安全合并。",
      { field: "blockId" },
    );
  }

  const tableModel: TableMergeModel = initialGrid.model ?? "hidden";
  const metadataOptions: ReadTableMetadataOptions = {
    parts,
    extractPlainText,
    redactText,
  };

  const workingTable = structuredClone(table);
  const operations: DeltaOperationValue[] = [];
  const warnings: string[] = [];
  const rulePreviews: TableMergeRuleChangePreview[] = [];
  const allDroppedCells: TableMergeDroppedCellPreview[] = [];
  let appliedRuleCount = 0;
  let noOpRuleCount = 0;

  for (const rule of spec.rules) {
    const rulePath = `rules[${rule.index}]`;
    const grid = readVisibleTableGrid(workingTable);
    if (!grid) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `执行规则 "${rulePath}" 前目标表格可见网格状态异常。`,
        { field: rulePath },
      );
    }

    if (rule.action === "split") {
      assertSplitBounds(rule.cell, grid, rulePath);
      const targetRowIdx = rule.cell.row - 1;
      const targetColIdx = rule.cell.column - 1;
      const physicalCells = listPhysicalTableCells(grid);
      const covering = physicalCells.find(
        (cell) =>
          cell.rowIndex <= targetRowIdx &&
          targetRowIdx < cell.endRow &&
          cell.startColumn <= targetColIdx &&
          targetColIdx < cell.endColumn,
      );
      if (!covering) {
        invalidRule(
          `拆分坐标 (${rule.cell.row}, ${rule.cell.column}) 未命中目标表格中的可见单元格。`,
          `${rulePath}.cell`,
        );
      }

      const originRow = covering.rowIndex + 1;
      const originColumn = covering.startColumn + 1;
      const beforeOriginSpan = {
        rowSpan: covering.endRow - covering.rowIndex,
        colSpan: covering.endColumn - covering.startColumn,
      };
      if (covering.rowIndex !== targetRowIdx || covering.startColumn !== targetColIdx) {
        invalidRule(
          `拆分坐标 (${rule.cell.row}, ${rule.cell.column}) 位于合并单元格 (${originRow}, ${originColumn})（跨度 ${beforeOriginSpan.rowSpan}行×${beforeOriginSpan.colSpan}列）内部，请改用其左上角坐标 (${originRow}, ${originColumn})。`,
          `${rulePath}.cell`,
          {
            conflictCell: toConflictCell(covering),
            originCell: { row: originRow, column: originColumn },
          },
        );
      }

      const originAttrs = getElementAttrs(covering.node);
      const originCellId = typeof originAttrs.uuid === "string" ? originAttrs.uuid : undefined;
      const originBg = readCellBackgroundColor(originAttrs);

      if (beforeOriginSpan.rowSpan === 1 && beforeOriginSpan.colSpan === 1) {
        noOpRuleCount += 1;
        rulePreviews.push({
          index: rule.index,
          action: "split",
          cell: rule.cell,
          ...(originCellId ? { originCellId } : {}),
          beforeOriginSpan,
          afterOriginSpan: beforeOriginSpan,
          splitCellCount: 1,
          originBackground: originBg,
          changed: false,
          noOp: true,
        });
        continue;
      }

      if (tableModel === "hidden") {
        const prevOriginAttrs = structuredClone(originAttrs);
        const nextOriginAttrs = structuredClone(prevOriginAttrs);
        nextOriginAttrs.rowSpan = 1;
        nextOriginAttrs.colSpan = 1;
        delete nextOriginAttrs.hidden;
        delete nextOriginAttrs.vMerge;

        applyAndRecordTableOp(workingTable, blockIndex, operations, {
          t: 9,
          p: [blockIndex, covering.rowIndex, covering.cellIndex],
          pr: { data: nextOriginAttrs },
          ppr: { data: prevOriginAttrs, type: "table-cell" },
          v: 1,
          rt: "body",
        });

        for (let r = covering.rowIndex; r < covering.endRow; r += 1) {
          for (let c = covering.startColumn; c < covering.endColumn; c += 1) {
            if (r === covering.rowIndex && c === covering.startColumn) continue;
            const coveredNode = resolveElementInTable(workingTable, [r, c]);
            if (!coveredNode) continue;
            const prevCoveredAttrs = structuredClone(getElementAttrs(coveredNode));
            const nextCoveredAttrs = structuredClone(prevCoveredAttrs);
            nextCoveredAttrs.rowSpan = 1;
            nextCoveredAttrs.colSpan = 1;
            delete nextCoveredAttrs.hidden;
            delete nextCoveredAttrs.vMerge;

            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 9,
              p: [blockIndex, r, c],
              pr: { data: nextCoveredAttrs },
              ppr: { data: prevCoveredAttrs, type: "table-cell" },
              v: 1,
              rt: "body",
            });

            if (getElementChildren(coveredNode).length === 0) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 1,
                p: [blockIndex, r, c, 0],
                n: buildEmptyParagraph(generateUuid),
                v: 1,
                rt: "body",
              });
            }
          }
        }
      } else {
        // 历史 vMerge:"continue" 模型：先在改写前采集各行物理槽位，再恢复跨度、移除 vMerge 并补齐横向缺失 tc
        const legacySlotsByRow = readLegacyRowSlots(workingTable, grid.columnCount);
        const buildEmptySplitCell = (): JsonMlElement => [
          "tc",
          {
            uuid: generateUuid(),
            colSpan: 1,
            rowSpan: 1,
          },
          buildEmptyParagraph(generateUuid),
        ];

        const prevOriginAttrs = structuredClone(originAttrs);
        const nextOriginAttrs = structuredClone(prevOriginAttrs);
        nextOriginAttrs.rowSpan = 1;
        nextOriginAttrs.colSpan = 1;
        delete nextOriginAttrs.hidden;
        delete nextOriginAttrs.vMerge;

        applyAndRecordTableOp(workingTable, blockIndex, operations, {
          t: 9,
          p: [blockIndex, covering.rowIndex, covering.cellIndex],
          pr: { data: nextOriginAttrs },
          ppr: { data: prevOriginAttrs, type: "table-cell" },
          v: 1,
          rt: "body",
        });

        for (let offset = 1; offset < beforeOriginSpan.colSpan; offset += 1) {
          applyAndRecordTableOp(workingTable, blockIndex, operations, {
            t: 1,
            p: [blockIndex, covering.rowIndex, covering.cellIndex + offset],
            n: buildEmptySplitCell(),
            v: 1,
            rt: "body",
          });
        }

        for (let r = covering.rowIndex + 1; r < covering.endRow; r += 1) {
          const rowSlots = legacySlotsByRow[r] ?? [];
          const anchorSlot = rowSlots.find(
            (slot) => slot.isVMergeContinue && slot.startColumn === covering.startColumn,
          );
          if (anchorSlot) {
            const prevAnchorAttrs = structuredClone(getElementAttrs(anchorSlot.node));
            const nextAnchorAttrs = structuredClone(prevAnchorAttrs);
            nextAnchorAttrs.rowSpan = 1;
            nextAnchorAttrs.colSpan = 1;
            delete nextAnchorAttrs.vMerge;
            delete nextAnchorAttrs.hidden;

            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 9,
              p: [blockIndex, r, anchorSlot.cellIndex],
              pr: { data: nextAnchorAttrs },
              ppr: { data: prevAnchorAttrs, type: "table-cell" },
              v: 1,
              rt: "body",
            });

            if (getElementChildren(anchorSlot.node).length === 0) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 1,
                p: [blockIndex, r, anchorSlot.cellIndex, 0],
                n: buildEmptyParagraph(generateUuid),
                v: 1,
                rt: "body",
              });
            }

            for (let offset = 1; offset < beforeOriginSpan.colSpan; offset += 1) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 1,
                p: [blockIndex, r, anchorSlot.cellIndex + offset],
                n: buildEmptySplitCell(),
                v: 1,
                rt: "body",
              });
            }
          } else {
            const nextNonTrailingSlot = rowSlots.find(
              (slot) => !slot.isTrailingBlank && slot.startColumn > covering.endColumn - 1,
            );
            const firstTrailingSlot = rowSlots.find((slot) => slot.isTrailingBlank);
            const targetRawSlot = nextNonTrailingSlot ?? firstTrailingSlot;
            const baseInsertIndex = targetRawSlot ? targetRawSlot.cellIndex : rowSlots.length;

            for (let offset = 0; offset < beforeOriginSpan.colSpan; offset += 1) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 1,
                p: [blockIndex, r, baseInsertIndex + offset],
                n: buildEmptySplitCell(),
                v: 1,
                rt: "body",
              });
            }
          }
        }
      }

      appliedRuleCount += 1;
      rulePreviews.push({
        index: rule.index,
        action: "split",
        cell: rule.cell,
        ...(originCellId ? { originCellId } : {}),
        beforeOriginSpan,
        afterOriginSpan: { rowSpan: 1, colSpan: 1 },
        splitCellCount: beforeOriginSpan.rowSpan * beforeOriginSpan.colSpan,
        originBackground: originBg,
        changed: true,
        noOp: false,
      });
      continue;
    }

    assertMergeBounds(rule.range, grid, rulePath);
    const { startRow, endRow, startColumn, endColumn } = rule.range;
    const physicalCells = listPhysicalTableCells(grid);

    const contained: PositionedCell[] = [];
    const conflicts: TableMergeConflictCell[] = [];

    for (const cell of physicalCells) {
      const top = cell.rowIndex + 1;
      const bottom = cell.endRow;
      const left = cell.startColumn + 1;
      const right = cell.endColumn;

      const intersects =
        top <= endRow && bottom >= startRow && left <= endColumn && right >= startColumn;
      if (!intersects) continue;

      const fullyContained =
        top >= startRow && bottom <= endRow && left >= startColumn && right <= endColumn;
      if (!fullyContained) {
        conflicts.push(toConflictCell(cell));
        continue;
      }
      contained.push(cell);
    }

    if (conflicts.length > 0) {
      invalidRule(
        `合并选区 (${startRow},${startColumn})–(${endRow},${endColumn}) 部分横穿既有合并单元格，为避免静默扩散已阻断。冲突合并格：${formatConflictCellList(conflicts)}。请调整选区以完整包含冲突合并格。`,
        `${rulePath}.range`,
        { conflictCells: conflicts },
      );
    }

    contained.sort(
      (left, right) =>
        left.rowIndex - right.rowIndex || left.startColumn - right.startColumn,
    );

    const origin = contained[0];
    if (!origin || origin.rowIndex !== startRow - 1 || origin.startColumn !== startColumn - 1) {
      invalidRule(
        `合并选区 (${startRow},${startColumn})–(${endRow},${endColumn}) 未能对齐可见网格左上角单元格。`,
        `${rulePath}.range`,
      );
    }

    const targetRowSpan = endRow - startRow + 1;
    const targetColSpan = endColumn - startColumn + 1;
    const originAttrs = getElementAttrs(origin.node);
    const originCellId = typeof originAttrs.uuid === "string" ? originAttrs.uuid : undefined;
    const originBg = readCellBackgroundColor(originAttrs);
    const beforeOriginSpan = {
      rowSpan: origin.endRow - origin.rowIndex,
      colSpan: origin.endColumn - origin.startColumn,
    };

    // 目标选区恰好等于单个既有合并单元格 -> 本条规则 no-op
    if (contained.length === 1) {
      noOpRuleCount += 1;
      rulePreviews.push({
        index: rule.index,
        action: "merge",
        range: rule.range,
        contentPolicy: rule.contentPolicy,
        ...(originCellId ? { originCellId } : {}),
        beforeOriginSpan,
        afterOriginSpan: beforeOriginSpan,
        mergedCellCount: 1,
        absorbedMergedCellCount: 0,
        originBackground: originBg,
        changed: false,
        noOp: true,
        droppedCells: [],
      });
      continue;
    }

    const coveredCells = contained.slice(1);
    const coveredInfos = coveredCells.map((cell) => {
      const attrs = getElementAttrs(cell.node);
      const cellId = typeof attrs.uuid === "string" ? attrs.uuid : undefined;
      const opaqueItems = detectProtectedOpaqueInCell(cell.node, parts);
      const isEmpty = isCellEffectivelyEmpty(cell.node, metadataOptions);
      const textPreview = formatCellTextPreview(cell.node, metadataOptions);
      const background = readCellBackgroundColor(attrs);
      return {
        cell,
        row: cell.rowIndex + 1,
        column: cell.startColumn + 1,
        rowSpan: cell.endRow - cell.rowIndex,
        colSpan: cell.endColumn - cell.startColumn,
        cellId,
        opaqueItems,
        isEmpty,
        textPreview,
        background,
      };
    });

    const nonEmptyCovered = coveredInfos.filter((info) => !info.isEmpty);
    if (nonEmptyCovered.length > 0 && rule.contentPolicy === "fail") {
      const nonEmptyCells: TableMergeNonEmptyCell[] = nonEmptyCovered.map((info) => ({
        row: info.row,
        column: info.column,
        rowSpan: info.rowSpan,
        colSpan: info.colSpan,
        ...(info.cellId ? { cellId: info.cellId } : {}),
        textPreview: info.textPreview,
        hasOpaqueContent: info.opaqueItems.length > 0,
        ...(info.opaqueItems.length > 0
          ? { opaqueTypes: info.opaqueItems.map((o) => o.type) }
          : {}),
      }));
      const summaryText = nonEmptyCells.map(formatCellLabelWithPreview).join("、");
      invalidRule(
        `被合入的非左上角单元格包含非空内容，默认策略 contentPolicy="fail" 已阻断。非空单元格：${summaryText}。请显式指定 contentPolicy="concat"（无损拼接）或 contentPolicy="keep-top-left"（仅保留左上角）。`,
        `${rulePath}.contentPolicy`,
        {
          nonEmptyCells,
          range: rule.range,
        },
      );
    }

    // 检查被合入格是否含与左上角不同的自定义底色
    const differingBgCells = coveredInfos.filter(
      (info) => info.background !== null && info.background !== originBg,
    );
    if (differingBgCells.length > 0) {
      const detailText = differingBgCells
        .map((info) => `(${info.row}, ${info.column}) ${info.background}`)
        .join("、");
      warnings.push(
        `规则 #${rule.index + 1}（(${startRow},${startColumn})–(${endRow},${endColumn})）合并后底色以左上角 (${startRow}, ${startColumn})（${originBg ?? "无底色"}）为准，以下被合入格的自定义底色将被遮盖：${detailText}。`,
      );
    }

    const ruleDroppedCells: TableMergeDroppedCellPreview[] =
      rule.contentPolicy === "keep-top-left"
        ? nonEmptyCovered.map((info) => ({
            row: info.row,
            column: info.column,
            rowSpan: info.rowSpan,
            colSpan: info.colSpan,
            ...(info.cellId ? { cellId: info.cellId } : {}),
            textPreview: info.textPreview,
            hasOpaqueContent: info.opaqueItems.length > 0,
            ...(info.opaqueItems.length > 0
              ? {
                  opaqueTypes: info.opaqueItems.map((o) => o.type),
                  opaqueReasons: info.opaqueItems.map((o) => o.reason),
                }
              : {}),
          }))
        : [];
    allDroppedCells.push(...ruleDroppedCells);

    const absorbedMergedCellCount = contained.filter(
      (cell) => cell.endRow - cell.rowIndex > 1 || cell.endColumn - cell.startColumn > 1,
    ).length;

    const originWasEmpty = isCellEffectivelyEmpty(origin.node, metadataOptions);
    const initialOriginChildCount = getElementChildren(origin.node).length;
    let originChildCount = initialOriginChildCount;
    let movedAnyBlock = false;

    // 历史模型需在改写起点格跨度前采集各行物理 tc 槽位映射，避免跨度更新后列偏移失真
    const legacySlotsByRow =
      tableModel === "legacy" ? readLegacyRowSlots(workingTable, grid.columnCount) : undefined;

    const prevOriginAttrs = structuredClone(originAttrs);
    const nextOriginAttrs = structuredClone(prevOriginAttrs);
    nextOriginAttrs.rowSpan = targetRowSpan;
    nextOriginAttrs.colSpan = targetColSpan;
    delete nextOriginAttrs.hidden;
    delete nextOriginAttrs.vMerge;

    applyAndRecordTableOp(workingTable, blockIndex, operations, {
      t: 9,
      p: [blockIndex, origin.rowIndex, origin.cellIndex],
      pr: { data: nextOriginAttrs },
      ppr: { data: prevOriginAttrs, type: "table-cell" },
      v: 1,
      rt: "body",
    });

    if (tableModel === "hidden") {
      for (const info of coveredInfos) {
        const coveredPath = [blockIndex, info.cell.rowIndex, info.cell.cellIndex];
        const prevCoveredAttrs = structuredClone(getElementAttrs(info.cell.node));
        const nextCoveredAttrs = structuredClone(prevCoveredAttrs);
        nextCoveredAttrs.rowSpan = 1;
        nextCoveredAttrs.colSpan = 1;
        nextCoveredAttrs.hidden = true;

        applyAndRecordTableOp(workingTable, blockIndex, operations, {
          t: 9,
          p: coveredPath,
          pr: { data: nextCoveredAttrs },
          ppr: { data: prevCoveredAttrs, type: "table-cell" },
          v: 1,
          rt: "body",
        });

        const childCount = getElementChildren(info.cell.node).length;
        if (!info.isEmpty) {
          if (rule.contentPolicy === "concat") {
            for (let k = 0; k < childCount; k += 1) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 4,
                p: [...coveredPath, 0],
                np: [blockIndex, origin.rowIndex, origin.cellIndex, originChildCount],
                v: 1,
                rt: "body",
              });
              originChildCount += 1;
              movedAnyBlock = true;
            }
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 1,
              p: [...coveredPath, 0],
              n: buildEmptyParagraph(generateUuid),
              v: 1,
              rt: "body",
            });
          } else if (rule.contentPolicy === "keep-top-left") {
            for (let k = 0; k < childCount; k += 1) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 6,
                p: [...coveredPath, 0],
                v: 1,
                rt: "body",
              });
            }
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 1,
              p: [...coveredPath, 0],
              n: buildEmptyParagraph(generateUuid),
              v: 1,
              rt: "body",
            });
          }
        } else if (childCount === 0) {
          applyAndRecordTableOp(workingTable, blockIndex, operations, {
            t: 1,
            p: [...coveredPath, 0],
            n: buildEmptyParagraph(generateUuid),
            v: 1,
            rt: "body",
          });
        }
      }

      if (
        rule.contentPolicy === "concat" &&
        originWasEmpty &&
        movedAnyBlock &&
        initialOriginChildCount > 0
      ) {
        applyAndRecordTableOp(workingTable, blockIndex, operations, {
          t: 6,
          p: [blockIndex, origin.rowIndex, origin.cellIndex, 0],
          v: 1,
          rt: "body",
        });
      }
    } else {
      // 历史 vMerge:"continue" 模型：先处理内容移入/清空，再在各行删除多余 tc 并更新 vMerge:"continue"
      for (const info of coveredInfos) {
        const coveredPath = [blockIndex, info.cell.rowIndex, info.cell.cellIndex];
        const keptAsVMergeAnchor =
          info.cell.rowIndex > origin.rowIndex &&
          info.cell.startColumn === origin.startColumn;
        const childCount = getElementChildren(info.cell.node).length;

        if (!info.isEmpty) {
          if (rule.contentPolicy === "concat") {
            for (let k = 0; k < childCount; k += 1) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 4,
                p: [...coveredPath, 0],
                np: [blockIndex, origin.rowIndex, origin.cellIndex, originChildCount],
                v: 1,
                rt: "body",
              });
              originChildCount += 1;
              movedAnyBlock = true;
            }
            if (keptAsVMergeAnchor) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 1,
                p: [...coveredPath, 0],
                n: buildEmptyParagraph(generateUuid),
                v: 1,
                rt: "body",
              });
            }
          } else if (rule.contentPolicy === "keep-top-left" && keptAsVMergeAnchor) {
            for (let k = 0; k < childCount; k += 1) {
              applyAndRecordTableOp(workingTable, blockIndex, operations, {
                t: 6,
                p: [...coveredPath, 0],
                v: 1,
                rt: "body",
              });
            }
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 1,
              p: [...coveredPath, 0],
              n: buildEmptyParagraph(generateUuid),
              v: 1,
              rt: "body",
            });
          }
        } else if (keptAsVMergeAnchor && childCount === 0) {
          applyAndRecordTableOp(workingTable, blockIndex, operations, {
            t: 1,
            p: [...coveredPath, 0],
            n: buildEmptyParagraph(generateUuid),
            v: 1,
            rt: "body",
          });
        }
      }

      if (
        rule.contentPolicy === "concat" &&
        originWasEmpty &&
        movedAnyBlock &&
        initialOriginChildCount > 0
      ) {
        applyAndRecordTableOp(workingTable, blockIndex, operations, {
          t: 6,
          p: [blockIndex, origin.rowIndex, origin.cellIndex, 0],
          v: 1,
          rt: "body",
        });
      }

      const r0 = startRow - 1;
      const r1 = endRow - 1;
      const c0 = startColumn - 1;
      const c1 = endColumn - 1;

      for (let r = r0; r <= r1; r += 1) {
        const rowSlots = legacySlotsByRow?.[r] ?? [];
        const coveredSlots = rowSlots.filter(
          (slot) => !slot.isTrailingBlank && slot.startColumn >= c0 && slot.startColumn <= c1,
        );

        if (r === r0) {
          const toDelete = coveredSlots
            .filter((slot) => slot.startColumn > c0)
            .sort((a, b) => b.cellIndex - a.cellIndex);
          for (const slot of toDelete) {
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 6,
              p: [blockIndex, r, slot.cellIndex],
              v: 1,
              rt: "body",
            });
          }
        } else {
          const anchorSlot = coveredSlots.find((slot) => slot.startColumn === c0);
          const toDelete = coveredSlots
            .filter((slot) => slot !== anchorSlot)
            .sort((a, b) => b.cellIndex - a.cellIndex);
          for (const slot of toDelete) {
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 6,
              p: [blockIndex, r, slot.cellIndex],
              v: 1,
              rt: "body",
            });
          }

          if (anchorSlot) {
            const prevAnchorAttrs = structuredClone(getElementAttrs(anchorSlot.node));
            const nextAnchorAttrs = structuredClone(prevAnchorAttrs);
            nextAnchorAttrs.colSpan = targetColSpan;
            nextAnchorAttrs.rowSpan = 1;
            nextAnchorAttrs.vMerge = "continue";
            delete nextAnchorAttrs.hidden;
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 9,
              p: [blockIndex, r, anchorSlot.cellIndex],
              pr: { data: nextAnchorAttrs },
              ppr: { data: prevAnchorAttrs, type: "table-cell" },
              v: 1,
              rt: "body",
            });
          } else {
            const deletedBeforeCount = (idx: number) =>
              toDelete.filter((slot) => slot.cellIndex < idx).length;
            const nextNonTrailingSlot = rowSlots.find(
              (slot) => !slot.isTrailingBlank && slot.startColumn > c1,
            );
            const firstTrailingSlot = rowSlots.find((slot) => slot.isTrailingBlank);
            const targetRawSlot = nextNonTrailingSlot ?? firstTrailingSlot;
            const insertIndex = targetRawSlot
              ? targetRawSlot.cellIndex - deletedBeforeCount(targetRawSlot.cellIndex)
              : rowSlots.length - toDelete.length;
            const continuationCell: JsonMlElement = [
              "tc",
              {
                uuid: generateUuid(),
                colSpan: targetColSpan,
                rowSpan: 1,
                vMerge: "continue",
              },
              buildEmptyParagraph(generateUuid),
            ];
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 1,
              p: [blockIndex, r, insertIndex],
              n: continuationCell,
              v: 1,
              rt: "body",
            });
          }
        }
      }
    }

    appliedRuleCount += 1;
    rulePreviews.push({
      index: rule.index,
      action: "merge",
      range: rule.range,
      contentPolicy: rule.contentPolicy,
      ...(originCellId ? { originCellId } : {}),
      beforeOriginSpan,
      afterOriginSpan: { rowSpan: targetRowSpan, colSpan: targetColSpan },
      mergedCellCount: contained.length,
      absorbedMergedCellCount,
      originBackground: originBg,
      changed: true,
      noOp: false,
      droppedCells: ruleDroppedCells,
    });
  }

  // 历史模型在全部合并格均拆回 1×1 时，清理残留 vMerge 与尾部多余零宽空占位 tc，使无样式单段表可自动回归简单表格
  if (tableModel === "legacy" && appliedRuleCount > 0) {
    const finalGrid = readVisibleTableGrid(workingTable);
    if (finalGrid) {
      const hasAnyMergedCell = listPhysicalTableCells(finalGrid).some(
        (cell) => cell.endRow - cell.rowIndex > 1 || cell.endColumn - cell.startColumn > 1,
      );
      if (!hasAnyMergedCell) {
        const finalLegacySlots = readLegacyRowSlots(workingTable, finalGrid.columnCount);
        for (let r = 0; r < finalLegacySlots.length; r += 1) {
          const rowSlots = finalLegacySlots[r] ?? [];
          const trailingSlots = rowSlots
            .filter((slot) => slot.isTrailingBlank)
            .sort((a, b) => b.cellIndex - a.cellIndex);
          for (const slot of trailingSlots) {
            applyAndRecordTableOp(workingTable, blockIndex, operations, {
              t: 6,
              p: [blockIndex, r, slot.cellIndex],
              v: 1,
              rt: "body",
            });
          }
        }
      }
    }
  }

  const isNoOp = operations.length === 0 || isDeepStrictEqual(workingTable, table);

  return {
    rowCount: initialGrid.rows.length,
    columnCount: initialGrid.columnCount,
    model: tableModel,
    ruleCount: spec.rules.length,
    appliedRuleCount,
    noOpRuleCount,
    droppedCellCount: isNoOp ? 0 : allDroppedCells.length,
    droppedCells: isNoOp ? [] : allDroppedCells,
    warnings,
    noOp: isNoOp,
    rules: rulePreviews,
    operations: isNoOp ? [] : operations,
    expectedTable: isNoOp ? structuredClone(table) : workingTable,
  };
}
