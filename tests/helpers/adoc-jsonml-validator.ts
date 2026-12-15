import type { JsonMlElement } from "../../src/adapters/types.js";
import { isPlainObject } from "../../src/utils/guards.js";

/**
 * 确定性钉钉文字文档（adoc）JSONML 写侧 schema 校验器：
 * 编码已通过真实钉钉服务端快照压缩实测验证的结构不变式，防止回归引入服务端静默丢块。
 */

const TEXT_CONTAINER_BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
]);

const NON_TEXT_INLINE_TAGS = new Set(["inlineCode", "a", "br", "tag", "img"]);
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

function isElement(node: unknown): node is JsonMlElement {
  return Array.isArray(node) && typeof node[0] === "string";
}

function getAttrs(el: JsonMlElement): Record<string, unknown> {
  return isPlainObject(el[1]) ? el[1] : {};
}

function getChildren(el: JsonMlElement): unknown[] {
  return isPlainObject(el[1]) ? el.slice(2) : el.slice(1);
}

function isTextSpan(node: unknown): boolean {
  if (!isElement(node) || node[0] !== "span") {
    return false;
  }
  const attrs = getAttrs(node);
  return attrs["data-type"] === "text";
}

function hasValidTextLeafChild(el: JsonMlElement): boolean {
  const children = getChildren(el);
  if (children.length === 0) {
    return false;
  }
  return children.every((child) => {
    if (typeof child === "string") {
      return false;
    }
    if (!isElement(child)) {
      return false;
    }
    if (isTextSpan(child)) {
      const leaves = getChildren(child);
      return (
        leaves.length > 0 &&
        leaves.every(
          (leaf) =>
            isElement(leaf) &&
            leaf[0] === "span" &&
            getAttrs(leaf)["data-type"] === "leaf" &&
            typeof getChildren(leaf)[0] === "string",
        )
      );
    }
    // 链接内允许嵌套规范 inlineCode / tag
    return child[0] === "inlineCode" || child[0] === "tag";
  });
}

export interface ValidateAdocBlocksSchemaOptions {
  /**
   * 仅校验历史读侧夹具时显式放行 `tc.bgcolor`；
   * 写侧单元格底色必须使用钉钉原生渲染键名 `tc.fill`（见 `docs/adoc-jsonml-schema.md` §8.1）。
   */
  allowLegacyTcBgcolor?: boolean;
}

function isBlankPlaceholderCell(cell: JsonMlElement): boolean {
  const children = getChildren(cell);
  if (children.length !== 1) {
    return false;
  }
  const onlyChild = children[0];
  if (!isElement(onlyChild) || onlyChild[0] !== "p") {
    return false;
  }
  const pChildren = getChildren(onlyChild);
  if (pChildren.length !== 1 || !isTextSpan(pChildren[0])) {
    return false;
  }
  const leaves = getChildren(pChildren[0] as JsonMlElement);
  return (
    leaves.length > 0 &&
    leaves.every(
      (leaf) =>
        isElement(leaf) &&
        leaf[0] === "span" &&
        getAttrs(leaf)["data-type"] === "leaf" &&
        getChildren(leaf)[0] === "",
    )
  );
}

function readPositiveIntSpan(value: unknown): number | undefined {
  if (value === undefined) {
    return 1;
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function validateTableMergeStructure(
  tableNode: JsonMlElement,
  pathLabel: string,
  violations: string[],
): void {
  const tableAttrs = getAttrs(tableNode);
  if (tableAttrs.sr === true) {
    return;
  }

  const rawRows = getChildren(tableNode).filter(
    (child): child is JsonMlElement => isElement(child) && child[0] === "tr",
  );
  if (rawRows.length === 0) {
    return;
  }

  const rawWidths = tableAttrs.colsWidth ?? tableAttrs.colWidths;
  const declaredColumnCount =
    Array.isArray(rawWidths) &&
    rawWidths.length > 0 &&
    rawWidths.every((w) => typeof w === "number" && Number.isFinite(w) && w > 0)
      ? rawWidths.length
      : undefined;

  let usesHiddenModel = false;
  let usesVMergeModel = false;
  let hasInvalidCellSpanOrFlag = false;

  for (const row of rawRows) {
    for (const child of getChildren(row)) {
      if (!isElement(child) || child[0] !== "tc") {
        continue;
      }
      const tcAttrs = getAttrs(child);
      if (readPositiveIntSpan(tcAttrs.colSpan) === undefined) {
        hasInvalidCellSpanOrFlag = true;
      }
      if (readPositiveIntSpan(tcAttrs.rowSpan) === undefined) {
        hasInvalidCellSpanOrFlag = true;
      }
      if ("hidden" in tcAttrs && tcAttrs.hidden !== undefined) {
        if (typeof tcAttrs.hidden !== "boolean") {
          hasInvalidCellSpanOrFlag = true;
        } else if (tcAttrs.hidden) {
          usesHiddenModel = true;
        }
      }
      if ("vMerge" in tcAttrs && tcAttrs.vMerge !== undefined) {
        if (tcAttrs.vMerge !== "continue") {
          hasInvalidCellSpanOrFlag = true;
        } else {
          usesVMergeModel = true;
        }
      }
    }
  }

  if (usesHiddenModel && usesVMergeModel) {
    violations.push(
      `${pathLabel}.table: cannot mix hidden:true and vMerge:"continue" in the same table`,
    );
    return;
  }

  // 个别单元格存在基础属性非法时已由 tc 规则报错，避免重复级联几何报错
  if (hasInvalidCellSpanOrFlag) {
    return;
  }

  if (usesHiddenModel) {
    const occupied = new Set<string>();
    let expectedColumnCount = declaredColumnCount;

    for (let r = 0; r < rawRows.length; r += 1) {
      const cells = getChildren(rawRows[r]!).filter(
        (child): child is JsonMlElement => isElement(child) && child[0] === "tc",
      );
      const deferredColSpanChecks: Array<{ cellIdx: number; col: number; colSpan: number }> = [];
      let col = 0;

      for (let cellIdx = 0; cellIdx < cells.length; cellIdx += 1) {
        const cell = cells[cellIdx]!;
        const tcAttrs = getAttrs(cell);
        const colSpan = readPositiveIntSpan(tcAttrs.colSpan) ?? 1;
        const rowSpan = readPositiveIntSpan(tcAttrs.rowSpan) ?? 1;
        const isHidden = tcAttrs.hidden === true;

        if (isHidden) {
          if (!occupied.has(`${r},${col}`)) {
            violations.push(
              `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: orphan hidden cell at (${r + 1},${col + 1}) not covered by any merged origin`,
            );
          }
          col += 1;
          continue;
        }

        if (occupied.has(`${r},${col}`)) {
          violations.push(
            `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: overlapping visible cell at (${r + 1},${col + 1}) inside merged region`,
          );
        }
        if (rowSpan > rawRows.length - r) {
          violations.push(
            `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: rowSpan=${rowSpan} exceeds remaining rows`,
          );
        }
        if (expectedColumnCount !== undefined) {
          if (col + colSpan > expectedColumnCount) {
            violations.push(
              `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: colSpan=${colSpan} exceeds declared column count ${expectedColumnCount}`,
            );
          }
        } else {
          deferredColSpanChecks.push({ cellIdx, col, colSpan });
        }

        for (let dr = 0; dr < rowSpan; dr += 1) {
          for (let dc = 0; dc < colSpan; dc += 1) {
            if (dr === 0 && dc === 0) {
              continue;
            }
            const key = `${r + dr},${col + dc}`;
            if (occupied.has(key)) {
              violations.push(
                `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: overlapping merged region at (${r + dr + 1},${col + dc + 1})`,
              );
            }
            occupied.add(key);
          }
        }

        col += 1;
      }

      const establishedColumnCount = expectedColumnCount === undefined;
      expectedColumnCount ??= col;
      if (establishedColumnCount) {
        for (const entry of deferredColSpanChecks) {
          if (entry.col + entry.colSpan > expectedColumnCount) {
            violations.push(
              `${pathLabel}.table.tr[${r}].tc[${entry.cellIdx}]: colSpan=${entry.colSpan} exceeds column count ${expectedColumnCount}`,
            );
          }
        }
        for (const key of [...occupied]) {
          const occupiedCol = Number(key.slice(key.indexOf(",") + 1));
          if (occupiedCol >= expectedColumnCount) {
            occupied.delete(key);
          }
        }
      }
      if (col !== expectedColumnCount) {
        violations.push(
          `${pathLabel}.table.tr[${r}]: expected ${expectedColumnCount} matrix cells in hidden-cell table, got ${col}`,
        );
      }
    }
    return;
  }

  // Legacy / standard mode (no hidden:true; supports vMerge:"continue" and trailing zero-width blank tc)
  interface ActiveVerticalSpan {
    startCol: number;
    endCol: number;
    endRow: number;
  }
  let spanning: ActiveVerticalSpan[] = [];
  let expectedColumnCount = declaredColumnCount;

  for (let r = 0; r < rawRows.length; r += 1) {
    const cells = getChildren(rawRows[r]!).filter(
      (child): child is JsonMlElement => isElement(child) && child[0] === "tc",
    );
    spanning = spanning
      .filter((span) => span.endRow > r)
      .sort((a, b) => a.startCol - b.startCol);

    const nextRowSpans: ActiveVerticalSpan[] = [...spanning];
    let col = 0;
    let spanIdx = 0;

    const advancePastSpans = () => {
      while (spanning[spanIdx]?.startCol === col) {
        col = spanning[spanIdx++]!.endCol;
      }
    };

    for (let cellIdx = 0; cellIdx < cells.length; cellIdx += 1) {
      const cell = cells[cellIdx]!;
      const tcAttrs = getAttrs(cell);
      const colSpan = readPositiveIntSpan(tcAttrs.colSpan) ?? 1;
      const rowSpan = readPositiveIntSpan(tcAttrs.rowSpan) ?? 1;

      if (tcAttrs.vMerge === "continue") {
        const covered = spanning[spanIdx++];
        if (!covered || covered.startCol !== col || covered.endCol - col !== colSpan) {
          violations.push(
            `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: orphan vMerge="continue" cell at (${r + 1},${col + 1})`,
          );
          return;
        }
        col = covered.endCol;
        continue;
      }

      advancePastSpans();

      if (declaredColumnCount !== undefined && col === declaredColumnCount) {
        if (colSpan === 1 && rowSpan === 1 && isBlankPlaceholderCell(cell)) {
          continue;
        }
        violations.push(
          `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: non-blank trailing overflow cell beyond declared column count ${declaredColumnCount}`,
        );
        continue;
      }

      if (rowSpan > rawRows.length - r) {
        violations.push(
          `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: rowSpan=${rowSpan} exceeds remaining rows`,
        );
      }

      const endCol = col + colSpan;
      const nextSpan = spanning[spanIdx];
      if (
        (expectedColumnCount !== undefined && endCol > expectedColumnCount) ||
        (nextSpan && endCol > nextSpan.startCol)
      ) {
        violations.push(
          `${pathLabel}.table.tr[${r}].tc[${cellIdx}]: colSpan=${colSpan} overflows or overlaps column ${endCol}`,
        );
      }

      if (rowSpan > 1) {
        nextRowSpans.push({ startCol: col, endCol, endRow: r + rowSpan });
      }
      col = endCol;
    }

    advancePastSpans();
    expectedColumnCount ??= col;
    if (col !== expectedColumnCount || spanIdx !== spanning.length) {
      violations.push(
        `${pathLabel}.table.tr[${r}]: row grid width ${col} does not match expected ${expectedColumnCount}`,
      );
    }
    spanning = nextRowSpans;
  }
}

function validateNode(
  node: unknown,
  pathLabel: string,
  violations: string[],
  options: ValidateAdocBlocksSchemaOptions,
): void {
  if (!isElement(node)) {
    return;
  }

  const tag = node[0];
  const attrs = getAttrs(node);
  const children = getChildren(node);

  if (tag === "table") {
    validateTableMergeStructure(node, pathLabel, violations);
  }

  if (tag === "tc") {
    if ("data" in attrs && isPlainObject(attrs.data)) {
      violations.push(
        `${pathLabel}.tc: unexpected nested data object (t=9 pr.data must be flattened into tc attrs)`,
      );
    }
    if ("colSpan" in attrs && attrs.colSpan !== undefined && readPositiveIntSpan(attrs.colSpan) === undefined) {
      violations.push(`${pathLabel}.tc: invalid colSpan (expected positive integer)`);
    }
    if ("rowSpan" in attrs && attrs.rowSpan !== undefined && readPositiveIntSpan(attrs.rowSpan) === undefined) {
      violations.push(`${pathLabel}.tc: invalid rowSpan (expected positive integer)`);
    }
    if ("hidden" in attrs && attrs.hidden !== undefined) {
      if (typeof attrs.hidden !== "boolean") {
        violations.push(`${pathLabel}.tc: invalid hidden attribute (expected boolean)`);
      } else if (attrs.hidden) {
        if (
          (attrs.colSpan !== undefined && attrs.colSpan !== 1) ||
          (attrs.rowSpan !== undefined && attrs.rowSpan !== 1)
        ) {
          violations.push(`${pathLabel}.tc: hidden cell must have colSpan=1 and rowSpan=1`);
        }
        if (attrs.vMerge !== undefined) {
          violations.push(`${pathLabel}.tc: hidden cell cannot also define vMerge`);
        }
      }
    }
    if ("vMerge" in attrs && attrs.vMerge !== undefined) {
      if (attrs.vMerge !== "continue") {
        violations.push(`${pathLabel}.tc: invalid vMerge attribute (expected "continue")`);
      } else if (attrs.rowSpan !== undefined && attrs.rowSpan !== 1) {
        violations.push(`${pathLabel}.tc: vMerge="continue" cell must have rowSpan=1`);
      }
    }
    if (
      !options.allowLegacyTcBgcolor &&
      "bgcolor" in attrs &&
      attrs.bgcolor !== undefined
    ) {
      violations.push(
        `${pathLabel}.tc: deprecated non-rendering attribute "bgcolor" (write-side cell fill must use "fill")`,
      );
    }
    if ("fill" in attrs && attrs.fill !== null && attrs.fill !== undefined) {
      if (
        typeof attrs.fill !== "string" ||
        (attrs.fill.length > 0 && !HEX_COLOR_RE.test(attrs.fill))
      ) {
        violations.push(
          `${pathLabel}.tc: invalid fill color (expected #RRGGBB, "", or null)`,
        );
      }
    }
  }

  if (tag === "span" && attrs["data-type"] === "leaf") {
    if ("color" in attrs && attrs.color !== undefined) {
      if (
        typeof attrs.color !== "string" ||
        (attrs.color.length > 0 && !HEX_COLOR_RE.test(attrs.color))
      ) {
        violations.push(
          `${pathLabel}.leaf: invalid color (expected #RRGGBB or "" plain string)`,
        );
      }
    }
  }

  if (tag === "inlineCode") {
    if (typeof attrs.uuid !== "string" || attrs.uuid.trim().length === 0) {
      violations.push(`${pathLabel}.inlineCode: missing uuid`);
    }
    if (!hasValidTextLeafChild(node)) {
      violations.push(
        `${pathLabel}.inlineCode: children must be wrapped in span[data-type="text"] > span[data-type="leaf"] (no raw string children)`,
      );
    }
  }

  if (tag === "a") {
    if (typeof attrs.href !== "string" || attrs.href.trim().length === 0) {
      violations.push(`${pathLabel}.a: missing href`);
    }
    if (typeof attrs.uuid !== "string" || attrs.uuid.trim().length === 0) {
      violations.push(`${pathLabel}.a: missing uuid`);
    }
    if (!hasValidTextLeafChild(node)) {
      violations.push(
        `${pathLabel}.a: children must be wrapped in span[data-type="text"] > span[data-type="leaf"] (no raw string children)`,
      );
    }
  }

  if (tag === "br") {
    if (attrs.type !== "textWrapping") {
      violations.push(`${pathLabel}.br: expected attrs.type="textWrapping"`);
    }
    if (!hasValidTextLeafChild(node)) {
      violations.push(
        `${pathLabel}.br: expected empty span[data-type="text"] > span[data-type="leaf"] child`,
      );
    }
  }

  if (tag === "img") {
    if (typeof attrs.uuid !== "string" || attrs.uuid.trim().length === 0) {
      violations.push(`${pathLabel}.img: missing uuid`);
    }
    if (typeof attrs.name !== "string" || attrs.name.trim().length === 0) {
      violations.push(`${pathLabel}.img: missing name`);
    }
    if (typeof attrs.size !== "number" || !Number.isFinite(attrs.size) || attrs.size <= 0) {
      violations.push(`${pathLabel}.img: invalid size`);
    }
    if (typeof attrs.width !== "number" || !Number.isFinite(attrs.width) || attrs.width <= 0) {
      violations.push(`${pathLabel}.img: invalid width`);
    }
    if (typeof attrs.height !== "number" || !Number.isFinite(attrs.height) || attrs.height <= 0) {
      violations.push(`${pathLabel}.img: invalid height`);
    }
    if (typeof attrs.src !== "string" || attrs.src.trim().length === 0) {
      violations.push(`${pathLabel}.img: missing src`);
    }
    const extraData = isPlainObject(attrs.extraData) ? attrs.extraData : undefined;
    if (!extraData || typeof extraData.resourceId !== "string" || extraData.resourceId.trim().length === 0) {
      violations.push(`${pathLabel}.img: missing extraData.resourceId`);
    }
    const metaData = extraData && isPlainObject(extraData.metaData) ? extraData.metaData : undefined;
    if (
      !metaData ||
      typeof metaData.size !== "number" ||
      typeof metaData.originWidth !== "number" ||
      typeof metaData.originHeight !== "number" ||
      metaData.format !== "png" ||
      typeof metaData.ratio !== "number"
    ) {
      violations.push(`${pathLabel}.img: invalid extraData.metaData`);
    }
    if (!hasValidTextLeafChild(node)) {
      violations.push(
        `${pathLabel}.img: expected empty span[data-type="text"] > span[data-type="leaf"] child`,
      );
    }
  }

  if (tag === "card" && attrs.cardType === "hetu") {
    if (typeof attrs.uuid !== "string" || attrs.uuid.trim().length === 0) {
      violations.push(`${pathLabel}.card: missing uuid`);
    }
    if (
      typeof attrs.height !== "number" ||
      !Number.isFinite(attrs.height) ||
      attrs.height <= 0
    ) {
      violations.push(`${pathLabel}.card: expected positive numeric attrs.height`);
    }
    if (!isPlainObject(attrs.metadata)) {
      violations.push(`${pathLabel}.card: missing attrs.metadata object`);
    } else {
      if (typeof attrs.metadata.id !== "string" || attrs.metadata.id.trim().length === 0) {
        violations.push(`${pathLabel}.card: missing attrs.metadata.id`);
      }
      if (typeof attrs.metadata.type !== "string" || attrs.metadata.type.trim().length === 0) {
        violations.push(`${pathLabel}.card: missing attrs.metadata.type`);
      }
      if (
        attrs.metadata.type === "application/x-alidocs-plugin-roadmap" &&
        typeof attrs.height === "number" && (attrs.height < 369 || attrs.height > 700)
      ) {
        violations.push(`${pathLabel}.card: expected roadmap height within 369..700`);
      }
      if (attrs.metadata.type === "application/x-alidocs-plugin-mind" && attrs.height !== 402) {
        violations.push(`${pathLabel}.card: expected default mindmap height 402`);
      }
    }
    if (!hasValidTextLeafChild(node)) {
      violations.push(
        `${pathLabel}.card: expected empty span[data-type="text"] > span[data-type="leaf"] child`,
      );
    }
  }

  // Slate 内联边界不变式：文本容器内的非文本内联元素前后必须有 span[data-type="text"] 节点包裹，且不可直接相邻
  if (TEXT_CONTAINER_BLOCK_TAGS.has(tag)) {
    const hasNonTextInline = children.some(
      (child) => isElement(child) && NON_TEXT_INLINE_TAGS.has(child[0]),
    );
    if (hasNonTextInline) {
      if (!isTextSpan(children[0])) {
        violations.push(
          `${pathLabel}.${tag}: first child must be span[data-type="text"] when block contains inline elements`,
        );
      }
      if (!isTextSpan(children[children.length - 1])) {
        violations.push(
          `${pathLabel}.${tag}: last child must be span[data-type="text"] when block contains inline elements`,
        );
      }
      for (let i = 0; i < children.length - 1; i += 1) {
        const curr = children[i];
        const next = children[i + 1];
        if (
          isElement(curr) &&
          NON_TEXT_INLINE_TAGS.has(curr[0]) &&
          isElement(next) &&
          NON_TEXT_INLINE_TAGS.has(next[0])
        ) {
          violations.push(
            `${pathLabel}.${tag}[${i}..${i + 1}]: adjacent inline elements (${curr[0]}, ${next[0]}) must be separated by span[data-type="text"]`,
          );
        }
      }
    }
  }

  for (let i = 0; i < children.length; i += 1) {
    validateNode(children[i], `${pathLabel}.${tag}[${i}]`, violations, options);
  }
}

export function validateAdocBlocksSchema(
  blocks: readonly JsonMlElement[],
  options: ValidateAdocBlocksSchemaOptions = {},
): string[] {
  const violations: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const attrs = getAttrs(block);
    if (typeof attrs.uuid !== "string" || attrs.uuid.trim().length === 0) {
      violations.push(`blocks[${i}] (${block[0]}): missing top-level uuid`);
    }
    validateNode(block, `blocks[${i}]`, violations, options);
  }
  return violations;
}

export function validateCreatedFlowchartCard(block: JsonMlElement): string[] {
  const violations = validateAdocBlocksSchema([block]);
  const { cardType, metadata, height } = getAttrs(block);
  if (block[0] !== "card" || cardType !== "hetu" || !isPlainObject(metadata) ||
    metadata.type !== "application/x-alidocs-plugin-flowchart") {
    violations.push("expected a native flowchart card");
  }
  if (height !== 402) {
    violations.push("expected default flowchart height 402");
  }
  return violations;
}
