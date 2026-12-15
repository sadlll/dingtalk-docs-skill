import type {
  AlidocsPackagePart,
  JsonMlElement,
  TableCellMetadata,
  TableMetadata,
} from "../types.js";
import { getElementAttrs, getElementChildren, isJsonMlElement } from "./jsonml.js";
import { listPhysicalTableCells, readVisibleTableGrid } from "./table-grid.js";

/**
 * 表格读侧颜色解析与结构化元数据提取模块：
 * - 统一识别钉钉原生 `tc.fill` 与兼容字段（`bgcolor`/`bgColor`/`backgroundColor`/`background`/`shading`）
 * - 统一识别 `span[data-type="leaf"].color`（及兼容 `span`/`text` 上的 `color`），并将 `null` / `""` 视为无色
 * - 复用 `readVisibleTableGrid` 为所有普通简单表格与复杂表格（排除 `sr: true` 分栏布局）生成统一结构化 `table` 元数据
 */

const CELL_BACKGROUND_ATTR_RE = /^(?:bgcolor|background(?:color)?|shading|fill)$/i;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const CELL_PREVIEW_LIMIT = 100;
export const SKIPPED_TEXT_COLOR_TAGS: ReadonlySet<string> = new Set([
  "tag",
  "br",
  "img",
  "card",
]);

export interface CellTextColorSummary {
  textColor: string | null;
  textColors: string[];
  hasMixedTextColors: boolean;
  hasCustomTextColor: boolean;
}

export interface ReadTableMetadataOptions {
  parts?: Record<string, AlidocsPackagePart>;
  extractPlainText: (
    children: unknown[],
    parts?: Record<string, AlidocsPackagePart>,
  ) => string;
  redactText?: (text: string) => string;
}

function normalizeColorString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

export function isCellBackgroundAttrKey(key: string): boolean {
  return CELL_BACKGROUND_ATTR_RE.test(key);
}

export function isUncoloredAttrValue(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim().length === 0)
  );
}

export function readCellBackgroundColor(attrs: Record<string, unknown>): string | null {
  const primary = normalizeColorString(attrs.fill);
  if (primary !== null) {
    return primary;
  }
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "fill" || !CELL_BACKGROUND_ATTR_RE.test(key)) {
      continue;
    }
    const fallback = normalizeColorString(value);
    if (fallback !== null) {
      return fallback;
    }
  }
  return null;
}

export function hasCellBackgroundColor(attrs: Record<string, unknown>): boolean {
  return readCellBackgroundColor(attrs) !== null;
}

export function readCellTextColorSummary(cell: JsonMlElement): CellTextColorSummary {
  const customColors: string[] = [];
  const seenColors = new Set<string>();
  let sawDefaultText = false;

  const recordCustomColor = (color: string): void => {
    if (!seenColors.has(color)) {
      seenColors.add(color);
      customColors.push(color);
    }
  };

  const inspect = (nodes: unknown[], inheritedColor: string | null): void => {
    for (const node of nodes) {
      if (typeof node === "string") {
        if (node.length > 0) {
          if (inheritedColor !== null) {
            recordCustomColor(inheritedColor);
          } else {
            sawDefaultText = true;
          }
        }
        continue;
      }
      if (!isJsonMlElement(node)) {
        continue;
      }

      const tag = node[0];
      if (SKIPPED_TEXT_COLOR_TAGS.has(tag)) {
        continue;
      }

      const attrs = getElementAttrs(node);
      const children = getElementChildren(node);

      if (tag === "span" || tag === "text") {
        const ownColor = normalizeColorString(attrs.color);
        const effectiveColor = ownColor ?? inheritedColor;
        const isLeaf =
          (tag === "span" && attrs["data-type"] === "leaf") || tag === "text";

        if (isLeaf) {
          const leafText = children
            .filter((child): child is string => typeof child === "string")
            .join("");
          if (leafText.length > 0) {
            if (effectiveColor !== null) {
              recordCustomColor(effectiveColor);
            } else {
              sawDefaultText = true;
            }
          }
          continue;
        }

        inspect(children, effectiveColor);
        continue;
      }

      inspect(children, inheritedColor);
    }
  };

  inspect([cell], null);

  const hasCustomTextColor = customColors.length > 0;
  const hasMixedTextColors =
    customColors.length > 1 || (customColors.length === 1 && sawDefaultText);
  const textColor =
    customColors.length === 1 && !sawDefaultText ? customColors[0]! : null;

  return {
    textColor,
    textColors: customColors,
    hasMixedTextColors,
    hasCustomTextColor,
  };
}

export function hasCustomTextColorAttr(node: JsonMlElement): boolean {
  return readCellTextColorSummary(node).hasCustomTextColor;
}

function isClearedLeafAttrValue(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === false ||
    (typeof value === "string" && value.trim().length === 0)
  );
}

type CellTextSpanKind = "leaf-span" | "text-wrapper-span" | "text-tag";

interface DisallowedStyleAttrOptions {
  ignoreColor: boolean;
  ignoreAnnotations: boolean;
}

function hasDisallowedStyleAttr(
  attrs: Record<string, unknown>,
  kind: CellTextSpanKind,
  options: DisallowedStyleAttrOptions,
): boolean {
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) {
      continue;
    }
    if (key === "data-type") {
      const expected =
        kind === "leaf-span"
          ? "leaf"
          : kind === "text-wrapper-span"
            ? "text"
            : undefined;
      if (expected !== undefined && val === expected) {
        continue;
      }
      if (!isClearedLeafAttrValue(val)) {
        return true;
      }
      continue;
    }
    if (key === "color") {
      if (options.ignoreColor || isUncoloredAttrValue(val)) {
        continue;
      }
      return true;
    }
    if (options.ignoreAnnotations && (/comment/i.test(key) || key === "refs")) {
      continue;
    }
    if (key === "bold" || key === "italic" || key === "strike") {
      if (typeof val === "boolean" || isClearedLeafAttrValue(val)) {
        continue;
      }
      return true;
    }
    if (!isClearedLeafAttrValue(val)) {
      return true;
    }
  }
  return false;
}

function walkCellTextStyleSpans(
  node: JsonMlElement,
  options: DisallowedStyleAttrOptions,
): boolean {
  const inspect = (nodes: unknown[], inheritedDisallowed: boolean): boolean => {
    for (const current of nodes) {
      if (typeof current === "string") {
        if (current.length > 0 && inheritedDisallowed) {
          return true;
        }
        continue;
      }
      if (!isJsonMlElement(current)) {
        continue;
      }
      const tag = current[0];
      if (SKIPPED_TEXT_COLOR_TAGS.has(tag)) {
        continue;
      }
      const attrs = getElementAttrs(current);
      const children = getElementChildren(current);
      if (tag === "span" || tag === "text") {
        const isTextTag = tag === "text";
        const isLeaf =
          (tag === "span" && attrs["data-type"] === "leaf") || isTextTag;
        const kind: CellTextSpanKind = isTextTag
          ? "text-tag"
          : isLeaf
            ? "leaf-span"
            : "text-wrapper-span";
        const effectiveDisallowed =
          inheritedDisallowed || hasDisallowedStyleAttr(attrs, kind, options);

        if (isLeaf) {
          const leafText = children
            .filter((child): child is string => typeof child === "string")
            .join("");
          if (leafText.length > 0 && effectiveDisallowed) {
            return true;
          }
          continue;
        }

        if (inspect(children, effectiveDisallowed)) {
          return true;
        }
        continue;
      }
      if (inspect(children, inheritedDisallowed)) {
        return true;
      }
    }
    return false;
  };
  return inspect([node], false);
}

export function hasDisallowedSimpleTableLeafAttr(node: JsonMlElement): boolean {
  return walkCellTextStyleSpans(node, {
    ignoreColor: false,
    ignoreAnnotations: false,
  });
}

export function hasCustomNonColorLeafStyleAttr(node: JsonMlElement): boolean {
  return walkCellTextStyleSpans(node, {
    ignoreColor: true,
    ignoreAnnotations: true,
  });
}

export function formatCellTextPreview(
  cell: JsonMlElement,
  options: ReadTableMetadataOptions,
): string {
  const rawPreview = getElementChildren(cell)
    .map((child) => options.extractPlainText([child], options.parts).trim())
    .filter(Boolean)
    .join(" ");
  const redacted = options.redactText ? options.redactText(rawPreview) : rawPreview;
  const normalized = redacted.replace(/\s+/g, " ").trim();
  const characters = Array.from(normalized);
  return characters.length <= CELL_PREVIEW_LIMIT
    ? normalized
    : `${characters.slice(0, CELL_PREVIEW_LIMIT - 3).join("").trimEnd()}...`;
}

export function readTableMetadata(
  table: JsonMlElement,
  options: ReadTableMetadataOptions,
): TableMetadata | undefined {
  if (table[0] !== "table" || getElementAttrs(table).sr === true) {
    return undefined;
  }

  const grid = readVisibleTableGrid(table);
  if (!grid) {
    return undefined;
  }

  const cells: TableCellMetadata[] = listPhysicalTableCells(grid).map((cell) => {
    const tcAttrs = getElementAttrs(cell.node);
    const { textColor, textColors, hasMixedTextColors } =
      readCellTextColorSummary(cell.node);
    return {
      row: cell.rowIndex + 1,
      column: cell.startColumn + 1,
      rowSpan: cell.endRow - cell.rowIndex,
      colSpan: cell.endColumn - cell.startColumn,
      textPreview: formatCellTextPreview(cell.node, options),
      background: readCellBackgroundColor(tcAttrs),
      textColor,
      textColors,
      hasMixedTextColors,
    };
  });

  return {
    rowCount: grid.rows.length,
    columnCount: grid.columnCount,
    cells,
  };
}
