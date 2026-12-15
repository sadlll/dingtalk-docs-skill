import { isPlainObject } from "../../utils/guards.js";
import type { AlidocsPackagePart, JsonMlElement } from "../types.js";
import { tryFindInlineFormulaEnd } from "./formula.js";
import {
  getElementAttrs,
  getElementChildren,
  hasCommentAnchorAttr,
  hasFootnoteRefAttr,
  isJsonMlElement,
  type AdocBuildContext,
  type OpaqueDetection,
} from "./jsonml.js";
import {
  hasCustomTextColorAttr,
  hasDisallowedSimpleTableLeafAttr,
  isCellBackgroundAttrKey,
  isUncoloredAttrValue,
} from "./table-metadata.js";

/**
 * 简单表格（GFM Markdown 表格 ↔ 钉钉原生 table/tr/tc）双向转换与严格白名单模块。
 */

const ALLOWED_TABLE_ATTR_KEYS = new Set([
  "uuid",
  "colsWidth",
  "colWidths",
  "width",
  "align",
  "tableLayout",
  "sr",
]);

const ALLOWED_TR_ATTR_KEYS = new Set(["uuid", "height"]);

const ALLOWED_TC_ATTR_KEYS = new Set([
  "uuid",
  "width",
  "align",
  "vAlign",
  "colSpan",
  "rowSpan",
  "hidden",
]);

const ALLOWED_CELL_P_ATTR_KEYS = new Set([
  "uuid",
  "align",
  "textAlign",
  "dir",
]);

const GFM_TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;
const CELL_BR_RE = /^<br\s*\/?>/i;

export interface TableCellNormalizeHelpers {
  parts?: Record<string, AlidocsPackagePart>;
  detectOpaqueInElement: (
    element: JsonMlElement,
    parts?: Record<string, AlidocsPackagePart>,
  ) => OpaqueDetection | undefined;
  renderInlines: (
    children: unknown[],
    options?: { stripBold?: boolean; parts?: Record<string, AlidocsPackagePart> },
  ) => string;
  extractPlainText: (
    children: unknown[],
    parts?: Record<string, AlidocsPackagePart>,
  ) => string;
}

function isPositiveNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
  );
}

function isAllowedTableAttrs(
  attrs: Record<string, unknown>,
  colCount: number,
): boolean {
  if (attrs.sr === true) {
    return false;
  }
  if (hasCommentAnchorAttr(attrs) || hasFootnoteRefAttr(attrs)) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_TABLE_ATTR_KEYS.has(key)) {
      return false;
    }
    if (key === "sr" && val !== false) {
      return false;
    }
    if (key === "colsWidth" || key === "colWidths") {
      if (!isPositiveNumberArray(val) || val.length !== colCount) {
        return false;
      }
    }
    if (key === "width") {
      const validNum =
        typeof val === "number" && Number.isFinite(val) && val > 0;
      const validStr = typeof val === "string" && val.trim().length > 0;
      if (!validNum && !validStr) {
        return false;
      }
    }
    if (key === "align" || key === "tableLayout") {
      if (typeof val !== "string") {
        return false;
      }
    }
  }
  return true;
}

function isAllowedTrAttrs(attrs: Record<string, unknown>): boolean {
  if (hasCommentAnchorAttr(attrs) || hasFootnoteRefAttr(attrs)) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_TR_ATTR_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function isAllowedTcAttrs(attrs: Record<string, unknown>): boolean {
  if (hasCommentAnchorAttr(attrs) || hasFootnoteRefAttr(attrs)) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (isCellBackgroundAttrKey(key)) {
      if (isUncoloredAttrValue(val)) {
        continue;
      }
      return false;
    }
    if (!ALLOWED_TC_ATTR_KEYS.has(key)) {
      return false;
    }
    if ((key === "colSpan" || key === "rowSpan") && val !== 1) {
      return false;
    }
    if (key === "hidden" && val !== false) {
      return false;
    }
  }
  return true;
}

function isAllowedCellParagraph(
  element: JsonMlElement,
  helpers: TableCellNormalizeHelpers,
): boolean {
  if (element[0] !== "p") {
    return false;
  }
  const attrs = getElementAttrs(element);
  if (isPlainObject(attrs.list) || attrs.list !== undefined) {
    return false;
  }
  if (attrs.quote === true || attrs.blockquote === true) {
    return false;
  }
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (!ALLOWED_CELL_P_ATTR_KEYS.has(key)) {
      return false;
    }
  }
  if (hasCustomTextColorAttr(element) || hasDisallowedSimpleTableLeafAttr(element)) {
    return false;
  }
  return helpers.detectOpaqueInElement(element, helpers.parts) === undefined;
}

function isUniformlyBoldCell(
  children: unknown[],
  extractPlainText: TableCellNormalizeHelpers["extractPlainText"],
): boolean {
  let sawBoldLeaf = false;

  const inspect = (nodes: unknown[]): boolean => {
    for (const node of nodes) {
      if (typeof node === "string") {
        if (node.trim().length > 0) {
          return false;
        }
        continue;
      }
      if (!isJsonMlElement(node)) {
        continue;
      }
      const tag = node[0];
      const attrs = getElementAttrs(node);
      const subChildren = getElementChildren(node);

      if (
        (tag === "span" && attrs["data-type"] === "leaf") ||
        tag === "text"
      ) {
        const text = extractPlainText(subChildren);
        if (text.trim().length === 0) {
          continue;
        }
        if (attrs.bold !== true) {
          return false;
        }
        sawBoldLeaf = true;
        continue;
      }
      if (tag === "inlineCode" || tag === "br" || tag === "tag") {
        continue;
      }
      if (!inspect(subChildren)) {
        return false;
      }
    }
    return true;
  };

  return inspect(children) && sawBoldLeaf;
}

/**
 * 将表格单元格内的竖线序列做可逆转义（n 个反斜杠 + | -> 2n+1 个反斜杠 + |），
 * 确保 GFM 表格列拆分始终视其为转义竖线，且写回时能 100% 无损还原（含 LaTeX \| 范数）。
 */
export function escapeGfmTablePipes(text: string): string {
  return text.replace(/(\\*)\|/g, "$1$1\\|");
}

export function unescapeGfmTablePipes(text: string): string {
  return text.replace(/(\\*)\|/g, (_match, backslashes: string) => {
    const count = backslashes.length;
    if (count % 2 === 1) {
      return `${"\\".repeat((count - 1) / 2)}|`;
    }
    return `${backslashes}|`;
  });
}

export function formatGfmTableCell(rawMarkdown: string): string {
  return escapeGfmTablePipes(
    rawMarkdown
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n/g, "<br>"),
  ).trim();
}

export function tryNormalizeSimpleTable(
  attrs: Record<string, unknown>,
  children: unknown[],
  helpers: TableCellNormalizeHelpers,
): { type: "table"; markdown: string; text: string } | undefined {
  if (children.length === 0) {
    return undefined;
  }

  const parsedRows: JsonMlElement[][] = [];
  let expectedColCount: number | undefined;

  for (const rowNode of children) {
    if (!isJsonMlElement(rowNode) || rowNode[0] !== "tr") {
      return undefined;
    }
    if (!isAllowedTrAttrs(getElementAttrs(rowNode))) {
      return undefined;
    }

    const rowChildren = getElementChildren(rowNode);
    if (rowChildren.length === 0) {
      return undefined;
    }

    const cellParagraphs: JsonMlElement[] = [];
    for (const cellNode of rowChildren) {
      if (!isJsonMlElement(cellNode) || cellNode[0] !== "tc") {
        return undefined;
      }
      if (!isAllowedTcAttrs(getElementAttrs(cellNode))) {
        return undefined;
      }
      const cellChildren = getElementChildren(cellNode);
      if (cellChildren.length !== 1) {
        return undefined;
      }
      const onlyChild = cellChildren[0];
      if (!isJsonMlElement(onlyChild) || !isAllowedCellParagraph(onlyChild, helpers)) {
        return undefined;
      }
      cellParagraphs.push(onlyChild);
    }

    if (expectedColCount === undefined) {
      expectedColCount = cellParagraphs.length;
    } else if (cellParagraphs.length !== expectedColCount) {
      return undefined;
    }

    parsedRows.push(cellParagraphs);
  }

  if (expectedColCount === undefined || expectedColCount === 0) {
    return undefined;
  }
  if (!isAllowedTableAttrs(attrs, expectedColCount)) {
    return undefined;
  }

  const renderedRows: string[][] = [];
  const plainTextRows: string[][] = [];

  for (let rowIdx = 0; rowIdx < parsedRows.length; rowIdx += 1) {
    const row = parsedRows[rowIdx]!;
    const mdCells: string[] = [];
    const textCells: string[] = [];

    for (const cellParagraph of row) {
      const pChildren = getElementChildren(cellParagraph);
      const stripBold =
        rowIdx === 0 && isUniformlyBoldCell(pChildren, helpers.extractPlainText);
      const rawCellMd = helpers.renderInlines(pChildren, {
        ...(stripBold ? { stripBold: true } : {}),
        ...(helpers.parts ? { parts: helpers.parts } : {}),
      });
      mdCells.push(formatGfmTableCell(rawCellMd));
      textCells.push(helpers.extractPlainText(pChildren, helpers.parts));
    }

    renderedRows.push(mdCells);
    plainTextRows.push(textCells);
  }

  const headerLine = `| ${renderedRows[0]!.join(" | ")} |`;
  const separatorLine = `| ${Array.from({ length: expectedColCount }, () => "---").join(" | ")} |`;
  const bodyLines = renderedRows
    .slice(1)
    .map((row) => `| ${row.join(" | ")} |`);

  return {
    type: "table",
    markdown: [headerLine, separatorLine, ...bodyLines].join("\n"),
    text: plainTextRows.map((row) => row.join(" | ")).join("\n"),
  };
}

export function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  let k = index - 1;
  while (k >= 0 && text[k] === "\\") {
    backslashes += 1;
    k -= 1;
  }
  return backslashes % 2 === 1;
}

export function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && !isEscapedAt(line, i)) {
      return true;
    }
  }
  return false;
}

export function splitTableRowCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (
    trimmed.length > 0 &&
    trimmed.endsWith("|") &&
    !isEscapedAt(trimmed, trimmed.length - 1)
  ) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "|" && !isEscapedAt(trimmed, i)) {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i]!;
    }
  }
  cells.push(current.trim());
  return cells;
}

export function parseGfmTableSeparatorRow(line: string): number | undefined {
  if (!hasUnescapedPipe(line)) {
    return undefined;
  }
  const cells = splitTableRowCells(line);
  if (cells.length === 0) {
    return undefined;
  }
  for (const cell of cells) {
    if (!GFM_TABLE_SEP_CELL_RE.test(cell)) {
      return undefined;
    }
  }
  return cells.length;
}

export function isTableStartAt(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) {
    return false;
  }
  const headerLine = lines[index] ?? "";
  const separatorLine = lines[index + 1] ?? "";
  if (!hasUnescapedPipe(headerLine)) {
    return false;
  }
  const sepCols = parseGfmTableSeparatorRow(separatorLine);
  if (sepCols === undefined) {
    return false;
  }
  const headerCells = splitTableRowCells(headerLine);
  return headerCells.length === sepCols;
}

export function preprocessTableCellMarkdown(rawCell: string): string {
  let out = "";
  let i = 0;

  while (i < rawCell.length) {
    const ch = rawCell[i]!;

    // 保留行内代码内的字面 <br>，按 GFM 4.10 将代码内的转义竖线还原
    if (ch === "`") {
      let tickCount = 1;
      while (rawCell[i + tickCount] === "`") {
        tickCount += 1;
      }
      const fence = "`".repeat(tickCount);
      const closeIdx = rawCell.indexOf(fence, i + tickCount);
      if (closeIdx !== -1) {
        const inner = unescapeGfmTablePipes(rawCell.slice(i + tickCount, closeIdx));
        out += `${fence}${inner}${fence}`;
        i = closeIdx + tickCount;
        continue;
      }
      out += fence;
      i += tickCount;
      continue;
    }

    // 保留反斜杠转义交由共享行内解析器处理（如 \|、\*、\\、\$）
    if (ch === "\\" && i + 1 < rawCell.length) {
      out += rawCell.slice(i, i + 2);
      i += 2;
      continue;
    }

    // 行内公式 $...$ 内将 GFM 表格转义竖线（\| -> |，\\\| -> \|）无损还原
    if (ch === "$") {
      const closeIdx = tryFindInlineFormulaEnd(rawCell, i);
      if (closeIdx > i + 1) {
        const inner = unescapeGfmTablePipes(rawCell.slice(i + 1, closeIdx));
        out += `$${inner}$`;
        i = closeIdx + 1;
        continue;
      }
    }

    if (ch === "<") {
      const brMatch = CELL_BR_RE.exec(rawCell.slice(i));
      if (brMatch?.[0]) {
        out += "\n";
        i += brMatch[0].length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function measureVisibleDisplayUnits(preprocessedCell: string): number {
  const simplified = preprocessedCell
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, "$1")
    .replace(/(\*\*\*|\*\*|__|~~|`)/g, "");

  let maxUnits = 0;
  for (const line of simplified.split("\n")) {
    let units = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0) ?? 0;
      units += code > 0xff ? 2 : 1;
    }
    if (units > maxUnits) {
      maxUnits = units;
    }
  }
  return maxUnits;
}

function estimateTableColsWidth(rows: readonly (readonly string[])[]): number[] {
  const colCount = rows[0]?.length ?? 0;
  if (colCount === 0) {
    return [];
  }

  const rawWidths: number[] = [];
  for (let col = 0; col < colCount; col += 1) {
    let maxUnits = 6;
    for (const row of rows) {
      const cell = row[col] ?? "";
      const units = measureVisibleDisplayUnits(cell);
      if (units > maxUnits) {
        maxUnits = units;
      }
    }
    rawWidths.push(Math.max(100, Math.min(480, Math.round(maxUnits * 10 + 48))));
  }

  if (colCount === 1) {
    return [Math.max(180, Math.min(660, rawWidths[0]!))];
  }

  const maxTotalWidth = 720;
  const totalRaw = rawWidths.reduce((sum, w) => sum + w, 0);
  if (totalRaw <= maxTotalWidth) {
    return rawWidths;
  }

  const minColWidth = 80;
  return rawWidths.map((w) =>
    Math.max(minColWidth, Math.round((w / totalRaw) * maxTotalWidth)),
  );
}

export function buildSimpleTableBlock(
  rawRows: readonly (readonly string[])[],
  buildContext: AdocBuildContext,
  parseCellInlines: (
    text: string,
    options: { defaultMarks?: { bold?: true }; buildContext: AdocBuildContext },
  ) => JsonMlElement[],
): JsonMlElement {
  const preprocessedRows = rawRows.map((row) =>
    row.map((cell) => preprocessTableCellMarkdown(cell)),
  );
  const colsWidth = estimateTableColsWidth(preprocessedRows);

  const trNodes: JsonMlElement[] = preprocessedRows.map((row, rowIdx) => {
    const tcNodes: JsonMlElement[] = row.map((cellText) => {
      const inlines = parseCellInlines(cellText, {
        ...(rowIdx === 0 ? { defaultMarks: { bold: true } } : {}),
        buildContext,
      });
      return [
        "tc",
        { uuid: buildContext.generateUuid() },
        ["p", { uuid: buildContext.generateUuid() }, ...inlines],
      ];
    });
    return ["tr", { uuid: buildContext.generateUuid() }, ...tcNodes];
  });

  return ["table", { uuid: buildContext.generateUuid(), colsWidth }, ...trNodes];
}
